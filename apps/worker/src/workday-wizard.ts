/**
 * Workday adapter (phase 2): drive the application wizard page by page. On each page it
 * uploads the resume if asked, answers every empty question (profile and saved answers
 * first, then one AI call for the rest), and clicks "Save and Continue". It stops for the
 * user when a required question is still empty or Workday shows an error, and resumes on
 * its own once the user moves to the next page. It never clicks Submit: on the Review
 * page it hands over.
 */
import type { Locator, Page } from "playwright";
import type { Job } from "@autoapply/db";
import { planForm, type CandidateContext, type FormFieldForLlm } from "./llm";
import { log } from "./log";
import { prefill } from "./prefill";
import { fillWorkdayStandardFields, openListbox, safeClick, workdayMissingRequired } from "./workday";
import { fillExperienceSections } from "./workday-experience";

type Resume = { fileName: string; mimeType: string; data: Buffer };
export type WizardResult = { status: "submitted" | "closed" | "timeout"; lastStep: string };

type Question = {
  id: string;
  kind: "select" | "radio" | "checkbox" | "checkbox_group" | "text" | "textarea" | "date" | "combobox";
  label: string;
  required: boolean;
  section: string;
  dateParts: string[]; // for dates: which of month/day/year exist
  /** Workday's id for the question, e.g. "formField-endDate". */
  ffId: string;
  options: string[];
};

const SUBMITTED = /application (has been |was )?submitted|successfully submitted|thank you for (applying|your application|your interest)/i;
const SELECT_ONE = /^\s*select one\s*$/i;

async function workdayErrorPage(page: Page) {
  return page
    .getByText(/something went wrong|please refresh the page and (then )?try again/i)
    .first()
    .isVisible()
    .catch(() => false);
}

/** Current wizard step name, e.g. "My Experience" ("" when not in the wizard). */
async function activeStep(page: Page): Promise<string> {
  const t = await page
    .locator('[data-automation-id="progressBarActiveStep"]')
    .first()
    .innerText({ timeout: 500 })
    .catch(() => "");
  return t.replace(/current step \d+ of \d+/i, "").replace(/\s+/g, " ").trim();
}

async function submitted(page: Page) {
  if (await page.locator('[data-automation-id="progressBar"]').first().isVisible().catch(() => false)) return false;
  const body = (await page.locator("body").innerText().catch(() => "")).slice(0, 5000);
  return SUBMITTED.test(body);
}

export async function setBanner(page: Page, text: string, outlineIds: string[] = []) {
  await page
    .evaluate(
      ({ text, ids }) => {
        let bar = document.getElementById("autoapply-banner");
        if (!bar) {
          bar = document.createElement("div");
          bar.id = "autoapply-banner";
          bar.setAttribute(
            "style",
            "pointer-events:none;position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#2753e3;color:#fff;font:600 14px/1.4 system-ui,sans-serif;padding:10px 16px;box-shadow:0 2px 8px rgba(0,0,0,.25)",
          );
          document.body.appendChild(bar);
        }
        bar.textContent = text;
        for (const el of document.querySelectorAll("[data-aa-outlined]")) {
          (el as HTMLElement).style.outline = "";
          el.removeAttribute("data-aa-outlined");
        }
        let first: Element | null = null;
        for (const id of ids) {
          const el = document.querySelector(`[data-aa-id="${id}"]`) as HTMLElement | null;
          if (!el) continue;
          el.style.outline = "3px solid #f59e0b";
          el.style.outlineOffset = "4px";
          el.style.borderRadius = "6px";
          el.setAttribute("data-aa-outlined", "1");
          first ??= el;
        }
        first?.scrollIntoView({ block: "center" });
      },
      { text, ids: outlineIds },
    )
    .catch(() => {});
}

/** Empty questions on the current page, tagged with data-aa-id. */
export async function collectQuestions(page: Page, onlyId: string | null = null): Promise<Question[]> {
  const qs: Question[] = await page.evaluate((onlyId: string | null) => {
    const out: Question[] = [];
    let k = 0;
    const isVis = function (el: Element) {
      return !!(el as HTMLElement).offsetParent;
    };
    const all = onlyId ? [...document.querySelectorAll(`[data-aa-id="${onlyId}"]`)] : [...document.querySelectorAll("[data-automation-id^='formField-']")];
    for (const g of all) {
      if (!isVis(g)) continue;
      if (!onlyId && g.parentElement?.closest("[data-automation-id^='formField-']")) continue;
      const listbox = g.querySelector("button[aria-haspopup='listbox']");
      // The question is the first line of text in the group. (On custom questions the
      // <label> belongs to the dropdown button and holds its current value, not the question.)
      const skip = new Set(["*", "required", "select one", "mm/dd/yyyy", "mm/yyyy", "yyyy", (listbox?.textContent ?? "").trim().toLowerCase()]);
      const lines = ((g as HTMLElement).innerText ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !skip.has(l.toLowerCase()));
      const labelEl = g.querySelector("legend, label");
      const rawLabel = lines[0] ?? (labelEl?.textContent ?? "").trim();
      const required = /\*/.test(rawLabel) || /\*/.test(lines[1] ?? "") || !!g.querySelector("[aria-required='true'], [required]");
      const label = rawLabel.replace(/\*/g, "").replace(/\s*Required$/i, "").trim();
      const radios = [...g.querySelectorAll("input[type=radio]")];
      const boxes = [...g.querySelectorAll("input[type=checkbox]")];
      const dateInputs = [...g.querySelectorAll("[data-automation-id^='dateSection'][data-automation-id$='-input']")];
      const textarea = g.querySelector("textarea");
      const multi = g.querySelector("[data-automation-id*='multiselect'], [data-automation-id='promptIcon'], [data-automation-id*='multiSelect']");
      const textInput = [...g.querySelectorAll("input[type=text], input:not([type])")].find(isVis) as HTMLInputElement | undefined;
      const labelFor = function (el: Element) {
        const id = el.getAttribute("id");
        return ((id && document.querySelector(`label[for="${CSS.escape(id)}"]`)?.textContent) || el.getAttribute("aria-label") || "").trim();
      };
      let kind: Question["kind"] | null = null;
      let options: string[] = [];
      let answered = false;
      if (listbox) {
        kind = "select";
        answered = !/^\s*select one\s*$/i.test(listbox.textContent ?? "");
      } else if (radios.length) {
        kind = "radio";
        options = radios.map(labelFor);
        answered = radios.some((r) => (r as HTMLInputElement).checked);
      } else if (boxes.length === 1) {
        kind = "checkbox";
        options = [labelFor(boxes[0]!) || label];
        answered = (boxes[0] as HTMLInputElement).checked;
      } else if (boxes.length > 1) {
        kind = "checkbox_group";
        options = boxes.map(labelFor);
        answered = boxes.some((b) => (b as HTMLInputElement).checked);
      } else if (dateInputs.length) {
        kind = "date";
        answered = dateInputs.every((d) => /\d/.test((d as HTMLInputElement).value ?? ""));
      } else if (multi) {
        kind = "combobox";
        answered = !!g.querySelector("[data-automation-id*='selectedItem'], [aria-label*='press delete to clear' i]");
      } else if (textarea) {
        kind = "textarea";
        answered = textarea.value.trim() !== "";
      } else if (textInput) {
        kind = "text";
        answered = textInput.value.trim() !== "";
      }
      if (!kind || (answered && !onlyId)) continue;
      const panel = g.closest("[data-automation-id^='workExperience-'], [data-automation-id^='education-'], [data-automation-id^='language-'], [data-automation-id^='certification-']");
      const section = panel
        ? `${panel.getAttribute("data-automation-id")}: ${[...panel.querySelectorAll("input")]
            .map((i) => (i as HTMLInputElement).value)
            .filter(Boolean)
            .join(", ")
            .slice(0, 200)}`
        : "";
      const id = onlyId ?? `wdq-${k++}`;
      g.setAttribute("data-aa-id", id);
      out.push({
        id,
        kind,
        label,
        required,
        section,
        ffId: g.getAttribute("data-automation-id") ?? "",
        dateParts: dateInputs.map((d) => (d.getAttribute("data-automation-id") ?? "").replace(/^dateSection|-input$/g, "").toLowerCase()),
        options,
      });
    }
    return out;
  }, onlyId);
  // Dropdown options are only in the page while the list is open.
  for (const q of qs) {
    if (q.kind === "select") {
      const btn = group(page, q).locator("button[aria-haspopup='listbox']").first();
      q.options = await readListbox(page, btn);
    } else if (q.kind === "combobox") {
      q.options = await readPromptOptions(page, group(page, q));
    }
  }
  return qs;
}

const group = (page: Page, q: Question) => page.locator(`[data-aa-id="${q.id}"]`);

async function readListbox(page: Page, btn: Locator): Promise<string[]> {
  try {
    const opts = await openListbox(page, btn);
    const texts = (await opts.allInnerTexts()).map((t) => t.trim()).filter((t) => t && !SELECT_ONE.test(t));
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(200);
    return texts.slice(0, 250);
  } catch {
    await page.keyboard.press("Escape").catch(() => {});
    return [];
  }
}

/** Choices in an open Workday list. Selected chips ("Canada (+1)") are also role=option: exclude them. */
export const PROMPT_OPTION =
  ":is([data-automation-id='promptOption'], [data-automation-id='promptLeafNode'], [role='option']):not([data-automation-id*='selectedItem']):not([data-automation-id*='selectedItem'] *):not([aria-label*='press delete to clear' i])";

/** Open a Workday search-list box (no typing) and read its first level of choices. */
async function readPromptOptions(page: Page, g: Locator): Promise<string[]> {
  try {
    await safeClick(g.locator("input").filter({ visible: true }).first());
    const opts = page.locator(PROMPT_OPTION).filter({ visible: true });
    await opts.first().waitFor({ state: "visible", timeout: 2500 });
    const texts = (await opts.allInnerTexts()).map((t) => t.trim()).filter(Boolean);
    await page.keyboard.press("Escape").catch(() => {});
    return [...new Set(texts)].slice(0, 100);
  } catch {
    await page.keyboard.press("Escape").catch(() => {});
    return []; // a type-to-search box with no list: the value is typed instead
  }
}

/** Type into a Workday search box, then pick the closest result (if any is close). */
async function typeAndPick(page: Page, input: Locator, v: string) {
  await input.fill(v);
  await input.press("Enter");
  const opts = page.locator(PROMPT_OPTION).filter({ visible: true });
  await opts.first().waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  const texts = (await opts.allInnerTexts().catch(() => [] as string[])).map((t) => t.trim());
  const i = strictMatch(texts, v);
  if (i >= 0) await safeClick(opts.nth(i));
  else log.info(`workday: no close match for "${v}" (${texts.slice(0, 8).join(" / ")})`);
  await page.keyboard.press("Escape").catch(() => {});
}

/**
 * Strict match for Workday search lists: same text, one starting with the other, or the
 * option containing every word of the answer. (Loose word overlap picked "Actuarial
 * Science" for "Computer Science".) -1 if nothing is that close.
 */
function strictMatch(options: string[], want: string): number {
  const w = want.trim().toLowerCase();
  if (!w) return -1;
  const opts = options.map((o) => o.trim().toLowerCase());
  let i = opts.indexOf(w);
  if (i >= 0) return i;
  i = opts.findIndex((o) => o.startsWith(w) || (o.length >= 4 && w.startsWith(o)));
  if (i >= 0) return i;
  const ww = [...words(want)].filter((x) => x.length > 2);
  return ww.length ? opts.findIndex((o) => ww.every((x) => words(o).has(x))) : -1;
}

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
function closest(options: string[], want: string): number {
  const w = want.trim().toLowerCase();
  let i = options.findIndex((o) => o.trim().toLowerCase() === w);
  if (i >= 0) return i;
  i = options.findIndex((o) => o.trim().toLowerCase().startsWith(w) || w.startsWith(o.trim().toLowerCase()));
  if (i >= 0) return i;
  const ww = words(want);
  let best = -1;
  let score = 0;
  options.forEach((o, j) => {
    let s = 0;
    for (const x of words(o)) if (ww.has(x)) s++;
    if (s > score) {
      score = s;
      best = j;
    }
  });
  return best;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "09/2024", "2024-09", "9/1/2024", "Sep 2024", "September 2024", "2024" -> parts (2-digit month/day). */
export function parseDateValue(v: string): Record<string, string> {
  const out: Record<string, string> = { month: "", day: "", year: "" };
  const name = v.toLowerCase().match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\b/);
  const year = v.match(/\b(19|20)\d{2}\b/)?.[0] ?? "";
  out.year = year;
  if (name) {
    out.month = String(MONTHS.indexOf(name[1]!) + 1).padStart(2, "0");
    const day = v.replace(year, "").match(/\b(\d{1,2})\b/)?.[1];
    if (day) out.day = day.padStart(2, "0");
    return out;
  }
  const nums = (v.match(/\d+/g) ?? []).filter((n) => n !== year);
  if (/^\s*(19|20)\d{2}/.test(v)) [out.month = "", out.day = ""] = nums; // YYYY-MM(-DD)
  else if (nums.length === 1) out.month = nums[0]!; // MM/YYYY
  else [out.month = "", out.day = ""] = nums; // MM/DD/YYYY
  for (const k of ["month", "day"]) if (out[k]) out[k] = Number(out[k]) ? out[k]!.padStart(2, "0") : "";
  if (Number(out.month) > 12) out.month = "";
  return out;
}

const dateBox = (g: Locator, part: string) =>
  g.locator(`[data-automation-id="dateSection${part[0]!.toUpperCase()}${part.slice(1)}-input"]`).first();

async function readDate(g: Locator, parts: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const p of parts) out[p] = (await dateBox(g, p).inputValue().catch(() => "")).replace(/\D/g, "");
  return out;
}

const sameDate = (got: Record<string, string>, want: Record<string, string>, parts: string[]) =>
  parts.every((p) => !want[p] || Number(got[p] || NaN) === Number(want[p]));

/** Use Workday's calendar popup for a MM/YYYY field: arrows to the year, then the month button. */
async function pickFromCalendar(page: Page, g: Locator, parts: string[], want: Record<string, string>): Promise<boolean> {
  if (parts.join() !== "month,year") return false;
  const icon = g.locator("[data-automation-id='dateIcon']").first();
  if (!(await icon.count())) return false;
  try {
    await safeClick(icon);
    const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const month = MON[Number(want.month) - 1]!;
    // The popup: the visible element holding all twelve month buttons.
    const popup = page
      .locator("[role='dialog'], [data-automation-id*='datePicker' i], [data-automation-id*='calendar' i], [data-automation-id*='monthPicker' i]")
      .filter({ visible: true })
      .filter({ hasText: "Jan" })
      .filter({ hasText: "Dec" })
      .last();
    await popup.waitFor({ state: "visible", timeout: 3000 });
    const target = Number(want.year);
    for (let i = 0; i < 60; i++) {
      const shown = Number(((await popup.innerText()).match(/\b(19|20)\d{2}\b/) ?? [])[0]);
      if (!shown || shown === target) break;
      const dir = shown > target ? /prev|back|left|earlier/i : /next|forward|right|later/i;
      let arrow = popup.locator("button, [role='button']").filter({ has: page.locator(`[aria-label]`) }).first();
      const labelled = popup.locator(`button[aria-label], [role='button'][aria-label]`);
      const n = await labelled.count();
      let found = false;
      for (let k = 0; k < n; k++) {
        if (dir.test((await labelled.nth(k).getAttribute("aria-label")) ?? "")) {
          arrow = labelled.nth(k);
          found = true;
          break;
        }
      }
      if (!found) {
        // No labels: the header's first button goes back, its last goes forward.
        const btns = popup.locator("button, [role='button']").filter({ hasNotText: /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)$/ });
        arrow = shown > target ? btns.first() : btns.last();
      }
      await safeClick(arrow);
      await page.waitForTimeout(200);
    }
    const shown = Number(((await popup.innerText()).match(/\b(19|20)\d{2}\b/) ?? [])[0]);
    if (shown !== target) {
      await page.keyboard.press("Escape").catch(() => {});
      return false;
    }
    await safeClick(popup.getByText(month, { exact: true }).first());
    await page.waitForTimeout(300);
    return true;
  } catch (err) {
    log.info(`workday: calendar popup didn't work: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
    await page.keyboard.press("Escape").catch(() => {});
    return false;
  }
}

/**
 * Type a date into Workday's month / day / year boxes and check it. Never uses Backspace:
 * in an empty box it jumps to the previous box and erases that one. Typing over a
 * selection replaces it instead. If the result is wrong, try once more by typing every
 * digit from the first box (Workday moves along by itself); if still wrong, clear it so
 * the question is outlined for the user rather than left with a wrong date.
 */
async function fillDate(page: Page, g: Locator, parts: string[], want: Record<string, string>, label: string) {
  const wanted = parts.map((p) => want[p]).join("/");
  if (parts.some((p) => !/^\d+$/.test(want[p] ?? "") || /^0+$/.test(want[p]!))) return;
  // Way 1: each box on its own.
  for (const p of parts) {
    const el = dateBox(g, p);
    await safeClick(el);
    await el.press("ControlOrMeta+a").catch(() => {});
    await el.pressSequentially(want[p]!, { delay: 70 });
    await page.waitForTimeout(150);
  }
  await page.keyboard.press("Tab").catch(() => {});
  let got = await readDate(g, parts);
  if (sameDate(got, want, parts)) return;
  log.info(`workday date "${label}": wanted ${wanted}, got ${parts.map((p) => got[p]).join("/")}; retrying`);
  // Way 2: all digits from the first box.
  const first = dateBox(g, parts[0]!);
  await safeClick(first);
  await first.press("ControlOrMeta+a").catch(() => {});
  await first.pressSequentially(parts.map((p) => want[p]).join(""), { delay: 90 });
  await page.keyboard.press("Tab").catch(() => {});
  got = await readDate(g, parts);
  if (sameDate(got, want, parts)) return;
  // Way 3: the calendar popup (month/year fields): step to the year, click the month.
  if (await pickFromCalendar(page, g, parts, want)) {
    got = await readDate(g, parts);
    if (sameDate(got, want, parts)) return;
  }
  log.warn(`workday date "${label}": wanted ${wanted}, still got ${parts.map((p) => got[p]).join("/")}; leaving it for the user`);
  await g.evaluate((el) => el.setAttribute("data-aa-bad", "1")).catch(() => {}); // always outlined
  for (const p of parts) {
    const el = dateBox(g, p);
    await safeClick(el);
    await el.press("ControlOrMeta+a").catch(() => {});
    await el.press("Delete").catch(() => {});
  }
}

/**
 * Tick a Workday checkbox / radio. They're styled, so click the visible label first (what
 * the page reacts to), then the input, and check that it took.
 */
export async function tick(g: Locator, input: Locator, what: string) {
  // Workday updates the box a moment after the click; checking too soon and clicking again
  // would untick it. So: one way at a time, then wait and look.
  const checked = async () => {
    await g.page().waitForTimeout(500);
    return input.isChecked().catch(() => false);
  };
  if (await input.isChecked().catch(() => false)) return;
  const id = await input.getAttribute("id").catch(() => null);
  const label = id ? g.locator(`label[for="${id}"]`).first() : null;
  if (label && (await label.count())) {
    await safeClick(label);
    if (await checked()) return;
  }
  await safeClick(input);
  if (await checked()) return;
  await input.check({ force: true, timeout: 2000 }).catch(() => {});
  if (await checked()) return;
  log.warn(`workday: couldn't tick "${what}"`);
}

export async function fillQuestion(page: Page, q: Question, values: string[]) {
  const g = group(page, q);
  let v = values[0]?.trim() ?? "";
  if (!v && q.kind !== "checkbox_group") return;
  switch (q.kind) {
    case "select": {
      const btn = g.locator("button[aria-haspopup='listbox']").first();
      const opts = await openListbox(page, btn);
      const texts = (await opts.allInnerTexts()).map((t) => t.trim());
      const i = closest(texts, v);
      if (i >= 0) await safeClick(opts.nth(i));
      else await page.keyboard.press("Escape");
      break;
    }
    case "radio": {
      const i = closest(q.options, v);
      if (i < 0) break;
      await tick(g, g.locator("input[type=radio]").nth(i), `${q.options[i]} (${q.label})`);
      break;
    }
    case "checkbox": {
      if (/^(yes|true|checked|agree|i agree|1)$/i.test(v) || v === q.options[0]) await tick(g, g.locator("input[type=checkbox]").first(), q.label);
      break;
    }
    case "checkbox_group": {
      for (const val of values) {
        const i = closest(q.options, val);
        if (i >= 0) await tick(g, g.locator("input[type=checkbox]").nth(i), q.options[i]!);
      }
      break;
    }
    case "date": {
      const want = parseDateValue(v);
      if (!want.day && q.dateParts.includes("day")) want.day = "01";
      const missing = q.dateParts.filter((p) => !want[p]);
      if (missing.length) {
        log.warn(`workday date "${q.label}": couldn't read ${missing.join("/")} from "${v}"; leaving it for the user`);
        break;
      }
      await fillDate(page, g, q.dateParts, want, q.label);
      break;
    }
    case "combobox": {
      const input = g.locator("input").filter({ visible: true }).first();
      const opts = page.locator(PROMPT_OPTION).filter({ visible: true });
      const hasPill = async () =>
        (await g.locator("[data-automation-id*='selectedItem'], [aria-label*='press delete to clear' i]").count().catch(() => 0)) > 0;
      if (q.options.length) {
        // A list to choose from, sometimes two levels deep ("Job Board" > "LinkedIn").
        await safeClick(input);
        await opts.first().waitFor({ state: "visible", timeout: 3000 });
        let texts = (await opts.allInnerTexts()).map((t) => t.trim());
        let i = strictMatch(texts, v);
        if (i < 0) {
          // Not among the first choices (e.g. Field of Study lists categories): search for it.
          await page.keyboard.press("Escape").catch(() => {});
          await typeAndPick(page, input, v);
          break;
        }
        await safeClick(opts.nth(i));
        await page.waitForTimeout(700);
        if (!(await hasPill())) {
          texts = (await opts.allInnerTexts().catch(() => [] as string[])).map((t) => t.trim());
          const want = values[1] ?? v;
          i = closest(texts, want);
          for (const re of [/^other\b/i, /internet|online|website|job board|job site/i]) if (i < 0) i = texts.findIndex((t) => re.test(t));
          if (i >= 0) await safeClick(opts.nth(i));
          else log.info(`workday: "${q.label}" has a second list (${texts.slice(0, 10).join(" / ")}), none matched "${want}"`);
        }
        await page.keyboard.press("Escape").catch(() => {});
        break;
      }
      // Type-to-search box.
      await typeAndPick(page, input, v);
      break;
    }
    case "text":
    case "textarea": {
      // Pay questions want a number ("$62,400 ... ($30/hour)" became 6240030 in a digits-only box).
      if (q.kind === "text" && /salary|compensation|wage|\bpay\b|\brate\b/i.test(q.label) && !/currenc/i.test(q.label)) {
        const n = v.replace(/,/g, "").match(/\d+(\.\d+)?/);
        if (n) v = n[0];
      }
      const el = g.locator(q.kind === "textarea" ? "textarea" : "input[type=text], input:not([type])").filter({ visible: true }).first();
      await el.fill(v);
      await el.press("Tab").catch(() => {});
      break;
    }
  }
  await page.waitForTimeout(250);
}

const UPLOADED_FILE = /\.(pdf|docx?|txt|rtf|odt)\b/i;

/** Upload the resume when the page has an empty file upload. */
async function uploadResume(page: Page, resume: Resume) {
  const input = page.locator("input[type=file]").first();
  await input.waitFor({ state: "attached", timeout: 5000 }).catch(() => {});
  if (!(await input.count())) return;
  // The upload box's question shows the file name once something is attached.
  const box = page.locator("[data-automation-id^='formField-']").filter({ has: page.locator("input[type=file]") }).first();
  if (UPLOADED_FILE.test(await box.innerText().catch(() => ""))) return;
  // Some sites list the attached file outside that box, with a delete button. Uploading
  // again makes Workday rebuild the experience entries from scratch, so don't.
  const attached = page.locator("[data-automation-id='delete-file'], [data-automation-id^='file-upload-item']").filter({ visible: true });
  if (await attached.count()) return;
  log.info(`workday: uploading resume ${resume.fileName}`);
  await input.setInputFiles({ name: resume.fileName, mimeType: resume.mimeType, buffer: resume.data });
  // Wait for Workday to finish uploading (the file name appears); it may also parse the
  // resume into the experience/education sections.
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline && !UPLOADED_FILE.test(await box.innerText().catch(() => ""))) await page.waitForTimeout(700);
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
  await page.waitForTimeout(2000);
}

/** Answer everything empty on the current page. */
type OnLearned = (learned: { question: string; answer: string }[]) => Promise<unknown>;
let onLearned: OnLearned | null = null;

async function fillPage(page: Page, candidate: CandidateContext, job: Job, resume: Resume | null, step = "") {
  await fillWorkdayStandardFields(page, candidate.profile, candidate.answers);
  if (resume) await uploadResume(page, resume);
  await fillExperienceSections(page, candidate);
  const qs = await collectQuestions(page);
  if (!qs.length) return;
  const answers = new Map<string, string[]>();
  for (const q of qs) {
    const pf = prefill({ kind: q.kind, label: q.label, options: q.options.map((label) => ({ label })) }, candidate);
    if (pf) answers.set(q.id, pf.values);
  }
  // The AI only answers required questions; optional ones are filled only from the profile.
  // Dates inside work / education entries come only from the resume: the AI must not guess
  // them (it filled a current job's end date with this month).
  const ENTRY_DATE = /^formField-(startDate|endDate|firstYearAttended|lastYearAttended)$/;
  // The AI answers required questions everywhere, and optional ones too on the employer's
  // own questions page (elsewhere, optional boxes are things like Phone Extension).
  const employerQuestions = /application questions|questionnaire|additional (questions|information)|screening/i.test(step);
  const rest = qs.filter(
    (q) =>
      !answers.has(q.id) &&
      (q.required || employerQuestions) &&
      !(q.kind === "date" && (q.section || ENTRY_DATE.test(q.ffId))),
  );
  if (rest.length) {
    const fields: FormFieldForLlm[] = rest.map((q) => ({
      id: q.id,
      kind: q.kind === "date" ? "text" : q.kind,
      label: q.label,
      required: q.required,
      ...(q.options.length ? { options: q.options } : {}),
      ...(q.kind === "combobox" && q.options.length
        ? { hint: "A Workday list. Some choices open a second list: give the choice from these options first, then (as a second value) the more specific answer you'd pick inside it, e.g. [\"Job Board\", \"LinkedIn\"]." }
        : {}),
      ...(q.kind === "date" ? { hint: `A date. Answer as ${q.dateParts.includes("day") ? "MM/DD/YYYY" : "MM/YYYY"}.` } : {}),
      ...(q.section ? { hint: `In the section ${q.section}. Only fill it if the resume clearly gives this value for that entry.` } : {}),
    }));
    try {
      const plan = await planForm({ candidate, job, fields, wantCoverLetter: false });
      for (const f of plan.fields) if (f.values.length) answers.set(f.id, f.values);
      // Keep general answers for next time (they show on the Profile tab for review).
      const learned = plan.fields
        .filter((f) => f.reusable && f.values.length && f.basis !== "unknown")
        .map((f) => ({ question: rest.find((q) => q.id === f.id)?.label ?? "", answer: f.values.join(", ") }))
        .filter((l) => l.question.length >= 8);
      if (learned.length && onLearned) await onLearned(learned).catch((err) => log.warn("workday: couldn't save answers", err));
      if (plan.blockers.length) log.info(`workday page blockers: ${plan.blockers.join(" | ")}`);
    } catch (err) {
      log.warn("workday: AI answers failed", err);
    }
  }
  for (const q of qs) {
    const v = answers.get(q.id);
    if (!v?.length) continue;
    await fillQuestion(page, q, v).catch((err) => log.warn(`workday: couldn't fill "${q.label}"`, err));
  }
}

/** Wait for a freshly opened wizard page to finish loading its questions. */
async function settle(page: Page) {
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
  await page
    .locator('[data-automation-id="pageFooterNextButton"], [data-automation-id="bottom-navigation-next-button"]')
    .filter({ visible: true })
    .first()
    .waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => {});
  await page.waitForTimeout(1500);
}

async function clickNext(page: Page): Promise<boolean> {
  for (const idName of ["pageFooterNextButton", "bottom-navigation-next-button"]) {
    const btn = page.locator(`[data-automation-id="${idName}"]`).filter({ visible: true }).first();
    if (!(await btn.count())) continue;
    if (/submit/i.test(await btn.innerText().catch(() => ""))) return false; // never submit
    await safeClick(btn);
    return true;
  }
  return false;
}

/** Wait until the user moves to another step, submits, or closes the tab. */
async function waitForChange(page: Page, from: string, deadline: number): Promise<"changed" | "submitted" | "closed" | "timeout"> {
  while (Date.now() < deadline) {
    if (page.isClosed()) return "closed";
    if (await submitted(page)) return "submitted";
    const now = await activeStep(page);
    if (now && now !== from) return "changed";
    await page.waitForTimeout(1500).catch(() => {});
  }
  return "timeout";
}

/**
 * Drive the wizard from the current page to Review, then wait for the user to submit.
 * `onStep` reports progress for the dashboard.
 */
export async function driveWorkdayWizard(
  page: Page,
  args: {
    candidate: CandidateContext;
    job: Job;
    resume: Resume | null;
    timeoutMs: number;
    onStep: (s: string) => void;
    /** Save AI answers that other applications can reuse. */
    onLearned?: OnLearned;
  },
): Promise<WizardResult> {
  onLearned = args.onLearned ?? null;
  const deadline = Date.now() + args.timeoutMs;
  page.setDefaultTimeout(8000); // no action may hang for long
  const automated = new Set<string>(); // each step is automated once; revisits are the user's
  let step = "";
  let reloads = 0;
  while (Date.now() < deadline) {
    if (page.isClosed()) return { status: "closed", lastStep: step };
    if (await submitted(page)) return { status: "submitted", lastStep: step };
    // Workday's own error page ("Something went wrong. Please refresh the page..."):
    // refresh like it says, twice at most, then leave it to the user.
    if (await workdayErrorPage(page)) {
      if (reloads < 2) {
        reloads++;
        log.info(`workday error page, refreshing (${reloads}/2)`);
        args.onStep("Workday showed an error, refreshing");
        await page.waitForTimeout(3000 * reloads);
        await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
        await settle(page);
        automated.delete(await activeStep(page)); // fill this page again after the refresh
        continue;
      }
      await setBanner(page, "Workday keeps showing an error. Refresh the page (or close this tab and try again later). AutoApply takes over again once the form is back.");
      args.onStep("Your turn: Workday showed an error");
      while (Date.now() < deadline && !page.isClosed() && (await workdayErrorPage(page))) await page.waitForTimeout(2000).catch(() => {});
      reloads = 0;
      continue;
    }
    step = await activeStep(page);
    // Not in the wizard yet, or on the account step (the user is signing in / verifying).
    if (!step || /create account|sign in/i.test(step)) {
      await page.waitForTimeout(1500).catch(() => {});
      continue;
    }

    if (/^review$/i.test(step)) {
      args.onStep("Ready for you to review and submit");
      await setBanner(page, "AutoApply filled in every page. Check your application here, then click Submit. AutoApply notices when it's submitted.");
      const r = await waitForChange(page, step, deadline);
      if (r === "changed") continue;
      return { status: r === "submitted" ? "submitted" : r, lastStep: step };
    }

    if (!automated.has(step)) {
      automated.add(step);
      await settle(page);
      args.onStep(`Filling “${step}”`);
      await setBanner(page, `AutoApply is filling in “${step}”…`);
      await fillPage(page, args.candidate, args.job, args.resume, step).catch((err) => log.warn(`workday: filling ${step} failed`, err));
      const missing = await workdayMissingRequired(page);
      if (!missing.length) {
        args.onStep(`Saving “${step}”`);
        if (await clickNext(page)) {
          const r = await waitForChange(page, step, Math.min(deadline, Date.now() + 15_000));
          if (r === "changed") continue;
          if (r === "submitted" || r === "closed") return { status: r, lastStep: step };
          // Still here: Workday rejected something.
          const errs = await workdayMissingRequired(page);
          await setBanner(
            page,
            `Workday didn't accept “${step}” yet. Fix what it flagged${errs.length ? " (outlined)" : ""}, then click Save and Continue. AutoApply takes over again on the next page.`,
            errs,
          );
          args.onStep(`Your turn: fix “${step}”`);
          const w = await waitForChange(page, step, deadline);
          if (w === "changed") continue;
          return { status: w === "submitted" ? "submitted" : w, lastStep: step };
        }
      }
      await setBanner(
        page,
        `AutoApply filled “${step}” but ${missing.length} required question${missing.length === 1 ? " needs" : "s need"} you (outlined). Answer ${missing.length === 1 ? "it" : "them"}, then click Save and Continue. AutoApply takes over again on the next page.`,
        missing,
      );
      args.onStep(`Your turn: ${missing.length} question${missing.length === 1 ? "" : "s"} on “${step}”`);
    } else {
      // Back on a page AutoApply already did (the user went back, or discarded changes):
      // fill anything that's empty again, but leave moving on to the user.
      await settle(page);
      await setBanner(page, `AutoApply is checking “${step}” for empty answers…`);
      await fillPage(page, args.candidate, args.job, args.resume, step).catch((err) => log.warn(`workday: refilling ${step} failed`, err));
      const missing = await workdayMissingRequired(page);
      await setBanner(
        page,
        `You're back on “${step}”${missing.length ? ` (${missing.length} required question${missing.length === 1 ? "" : "s"} outlined)` : ""}. Click Save and Continue when you're done. AutoApply takes over again on the next page.`,
        missing,
      );
    }
    const w = await waitForChange(page, step, deadline);
    if (w === "changed") continue;
    return { status: w === "submitted" ? "submitted" : w, lastStep: step };
  }
  return { status: "timeout", lastStep: step };
}
