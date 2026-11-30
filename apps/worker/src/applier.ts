import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright";
import type { FilledField, Job, ReviewedPlan } from "@autoapply/db";
import { planForm, type CandidateContext, type FormFieldForLlm, type FormPlan } from "./llm";
import { log } from "./log";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { prefill } from "./prefill";
import { coverLetterPdf } from "./cover-letter-pdf";

const HEADLESS = process.env.HEADLESS !== "false";
export const SUBMIT_ENABLED = process.env.SUBMIT_APPLICATIONS === "true";

export type ApplyOutcome = {
  status: "applied" | "dry_run" | "needs_attention" | "captcha" | "failed" | "closed";
  /** Interactive mode: required fields still empty when the user closed the window. */
  stillMissing?: string[];
  detail: string | null;
  filledFields: FilledField[];
  /** General questions the AI answered from inference; saved to the profile for reuse. */
  learnedAnswers: { question: string; answer: string }[];
  /** Exactly what was entered, so a later Submit can replay it without asking the AI again. */
  reviewedPlan: ReviewedPlan | null;
  coverLetter: string | null;
  screenshot: Buffer | null;
};

export type RawField = {
  id: string;
  kind: "text" | "textarea" | "select" | "radio" | "checkbox" | "checkbox_group" | "file" | "combobox";
  label: string;
  required: boolean;
  inputType?: string;
  maxLength?: number;
  /** id / name / autocomplete attributes, lowercased (for matching standard fields). */
  attrs?: string;
  /** Format hints from the page: placeholder text, regex pattern, helper text. */
  placeholder?: string;
  pattern?: string;
  hint?: string;
  /** for select/radio/checkbox groups: option label -> element id (input or button) */
  options?: { label: string; id: string }[];
};

let browserPromise: Promise<Browser> | null = null;
function getBrowser() {
  browserPromise ??= chromium.launch({ headless: HEADLESS });
  return browserPromise;
}
export async function closeBrowser() {
  if (browserPromise) await (await browserPromise).close().catch(() => {});
  browserPromise = null;
  if (headedPromise) await (await headedPromise).close().catch(() => {});
  headedPromise = null;
}

/**
 * One visible "AutoApply" browser window, shared by every handoff: each prefilled form
 * or captcha opens as a new tab in it. It uses its own persistent profile, so anything
 * you sign in to there stays signed in. (Playwright can't attach to your everyday
 * Chrome while it's running.)
 */
let headedPromise: Promise<BrowserContext> | null = null;
const HEADED_PROFILE = process.env.AUTOAPPLY_BROWSER_PROFILE || join(homedir(), ".autoapply", "browser-profile");
/** A new tab in the shared, visible AutoApply window. */
export async function newHeadedPage(): Promise<Page> {
  return (await getHeadedContext()).newPage();
}

/** Turn off Chrome's "Save password?" bubble in the AutoApply window (it covers the form). */
function disableChromePasswordPrompt(profileDir: string) {
  const file = join(profileDir, "Default", "Preferences");
  try {
    mkdirSync(join(profileDir, "Default"), { recursive: true });
    let prefs: Record<string, any> = {};
    try {
      prefs = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      /* first launch */
    }
    prefs.credentials_enable_service = false;
    prefs.profile = { ...(prefs.profile ?? {}), password_manager_enabled: false };
    writeFileSync(file, JSON.stringify(prefs));
  } catch (err) {
    log.warn("couldn't turn off Chrome's password prompt", err);
  }
}

function getHeadedContext(): Promise<BrowserContext> {
  headedPromise ??= (async () => {
    disableChromePasswordPrompt(HEADED_PROFILE);
    const ctx = await chromium.launchPersistentContext(HEADED_PROFILE, { headless: false, viewport: null, locale: "en-US" });
    await ctx.addInitScript({ content: "globalThis.__name = globalThis.__name || ((f) => f);" });
    ctx.on("close", () => {
      headedPromise = null; // user closed the window: reopen next time
    });
    // A persistent context opens with a blank tab; keep it so closing the last form tab doesn't close the window.
    return ctx;
  })().catch((err) => {
    headedPromise = null;
    throw err;
  });
  return headedPromise;
}

/**
 * Runs inside the page. Tags every fillable control with data-aa-id and returns
 * descriptors with human-readable labels. Works on the generic HTML forms that
 * Greenhouse, Lever and Ashby render.
 */
export function collectFieldsInPage(): RawField[] {
  const clean = (s: string | null | undefined) =>
    (s ?? "").replace(/\s+/g, " ").replace(/[*✱]/g, "").trim().slice(0, 500);
  let counter = 0;
  const tag = (el: Element) => {
    let id = el.getAttribute("data-aa-id");
    if (!id) {
      id = `f${counter++}`;
      el.setAttribute("data-aa-id", id);
    }
    return id;
  };
  const isVisible = (el: Element) => {
    const r = (el as HTMLElement).getBoundingClientRect();
    const style = getComputedStyle(el as HTMLElement);
    return r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const labelOf = (el: Element): string => {
    const id = el.getAttribute("id");
    if (id) {
      const l = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (l && clean(l.textContent)) return clean(l.textContent);
    }
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const t = labelledBy
        .split(/\s+/)
        .map((x) => document.getElementById(x)?.textContent ?? "")
        .join(" ");
      if (clean(t)) return clean(t);
    }
    const aria = el.getAttribute("aria-label");
    if (aria) return clean(aria);
    const wrap = el.closest("label");
    if (wrap) {
      // Exclude the control's own text (e.g. a <select>'s options) from the label.
      const copy = wrap.cloneNode(true) as Element;
      copy.querySelectorAll("select, textarea, option").forEach((n) => n.remove());
      if (clean(copy.textContent)) return clean(copy.textContent);
    }
    let p: Element | null = el.parentElement;
    for (let i = 0; i < 5 && p; i++, p = p.parentElement) {
      const l = p.querySelector("label, legend, .application-label, .field-label, [class*='label']");
      if (l && !l.contains(el) && clean(l.textContent)) return clean(l.textContent);
    }
    return clean(el.getAttribute("placeholder") || el.getAttribute("name") || "");
  };
  const groupQuestion = (el: Element, groupEls: Element[]): string => {
    // Climb to the largest ancestor that contains only this group's controls;
    // its text minus the option labels is the question.
    const members = new Set(groupEls);
    let best: HTMLElement | null = null;
    for (let c = el.parentElement; c && c !== document.body; c = c.parentElement) {
      const ctrls = Array.from(c.querySelectorAll("input:not([type=hidden]), select, textarea"));
      if (ctrls.some((x) => !members.has(x))) break;
      best = c;
    }
    if (best) {
      let text = best.innerText || "";
      for (const g of groupEls) {
        const t = labelOf(g);
        if (t) text = text.replace(t, " ");
      }
      if (clean(text)) return clean(text);
    }
    const fs = el.closest("fieldset");
    const legend = fs?.querySelector("legend");
    if (legend && clean(legend.textContent)) return clean(legend.textContent);
    const group = el.closest("[role='radiogroup'], [role='group']");
    if (group) {
      const lb = group.getAttribute("aria-labelledby");
      if (lb) {
        const t = clean(document.getElementById(lb)?.textContent);
        if (t) return t;
      }
      const aria = group.getAttribute("aria-label");
      if (aria) return clean(aria);
    }
    // nearest preceding label-ish text in an ancestor
    let p: Element | null = el.parentElement;
    for (let i = 0; i < 6 && p; i++, p = p.parentElement) {
      const l = p.querySelector(":scope > label, :scope > legend, :scope > div > label, .application-label, [class*='question']");
      if (l && !l.contains(el) && clean(l.textContent)) return clean(l.textContent);
    }
    return clean(el.getAttribute("name") || "");
  };
  const isRequired = (el: Element, label: string) =>
    (el as HTMLInputElement).required ||
    el.getAttribute("aria-required") === "true" ||
    /required/i.test(
      ((el.id || (el as HTMLInputElement).name) &&
        document.querySelector(`label[for="${CSS.escape(el.id || (el as HTMLInputElement).name)}"]`)?.className) ||
        "",
    ) ||
    /\*\s*$/.test(
      (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent) || "",
    ) ||
    /\(required\)/i.test(label);

  const fields: RawField[] = [];
  const seenGroups = new Set<string>();
  // Pick the application form: prefer forms with a file upload, then the most controls.
  const forms = Array.from(document.forms).map((f) => ({
    f: f as Element,
    files: f.querySelectorAll("input[type=file]").length,
    n: f.querySelectorAll("input, textarea, select").length,
  }));
  forms.sort((a, b) => b.files - a.files || b.n - a.n);
  const form: Element =
    forms[0] && (forms[0].files > 0 || forms[0].n >= 4) ? forms[0].f : document.body;

  const controls = Array.from(form.querySelectorAll("input, textarea, select"));
  for (const el of controls) {
    const input = el as HTMLInputElement;
    const type = (input.type || "").toLowerCase();
    if (["hidden", "submit", "button", "reset", "image", "search"].includes(type)) continue;
    if (input.disabled) continue;
    if (type === "file") {
      const hint = [el.id, input.name].filter(Boolean).join(" ");
      const label = clean(`${labelOf(el)}${hint ? ` (${hint})` : ""}`);
      fields.push({ id: tag(el), kind: "file", label, required: isRequired(el, label) });
      continue;
    }
    if (type !== "radio" && type !== "checkbox") {
      if (!isVisible(el)) continue;
      // React-select & co. add an invisible, unfocusable input just to enforce "required".
      const st = getComputedStyle(el as HTMLElement);
      if ((input.tabIndex === -1 && el.getAttribute("role") !== "combobox") || st.opacity === "0") continue;
    }

    if (type === "radio" || type === "checkbox") {
      const name = input.name;
      const groupEls = name
        ? Array.from(form.querySelectorAll(`input[type="${type}"][name="${CSS.escape(name)}"]`))
        : [el];
      if (type === "checkbox" && groupEls.length === 1) {
        const label = labelOf(el);
        const buttons = Array.from(el.parentElement?.querySelectorAll("button[aria-pressed], button[data-option]") ?? []);
        if (buttons.length >= 2) {
          fields.push({
            id: tag(el),
            kind: "radio",
            label,
            required: isRequired(el, label),
            options: buttons.map((b) => ({ label: clean(b.textContent) || b.getAttribute("data-option") || "", id: tag(b) })),
          });
          continue;
        }
        fields.push({ id: tag(el), kind: "checkbox", label, required: isRequired(el, label) });
        continue;
      }
      const key = `${type}:${name}`;
      if (seenGroups.has(key)) continue;
      seenGroups.add(key);
      const question = groupQuestion(el, groupEls);
      fields.push({
        id: tag(el),
        kind: type === "radio" ? "radio" : "checkbox_group",
        label: question,
        required: groupEls.some((g) => isRequired(g, question)),
        options: groupEls.map((g) => ({ label: labelOf(g) || (g as HTMLInputElement).value, id: tag(g) })),
      });
      continue;
    }

    const label = labelOf(el);
    if (el.tagName === "SELECT") {
      const sel = el as HTMLSelectElement;
      fields.push({
        id: tag(el),
        kind: "select",
        label,
        required: isRequired(el, label),
        options: Array.from(sel.options)
          .filter((o) => o.value !== "" && clean(o.textContent))
          .map((o) => ({ label: clean(o.textContent), id: o.value })),
      });
    } else if (el.getAttribute("role") === "combobox") {
      fields.push({ id: tag(el), kind: "combobox", label, required: isRequired(el, label) });
    } else {
      fields.push({
        id: tag(el),
        kind: el.tagName === "TEXTAREA" ? "textarea" : "text",
        label,
        required: isRequired(el, label),
        inputType: type || undefined,
        attrs: [el.id, input.name, el.getAttribute("autocomplete")].filter(Boolean).join(" ").toLowerCase() || undefined,
        maxLength: input.maxLength > 0 ? input.maxLength : undefined,
        placeholder: clean(input.getAttribute("placeholder")) || undefined,
        pattern: input.getAttribute("pattern") || undefined,
        hint:
          clean(
            (input.getAttribute("aria-describedby") || "")
              .split(/\s+/)
              .map((x) => (x ? document.getElementById(x)?.textContent ?? "" : ""))
              .join(" "),
          ) || undefined,
      });
    }
  }
  return fields;
}

async function revealForm(page: Page) {
  // Some boards hide the form behind an "Apply" button.
  const hasFile = await page.locator("input[type=file]").count();
  if (hasFile) return;
  const btn = page.getByRole("button", { name: /apply( for this job| now)?$/i }).or(page.getByRole("link", { name: /^apply/i }));
  if (await btn.first().isVisible().catch(() => false)) {
    await btn.first().click().catch(() => {});
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
  }
}

/** Open custom dropdowns (React-select etc.) to read their options. */
export async function readComboboxOptions(page: Page, field: RawField): Promise<string[]> {
  const el = page.locator(`[data-aa-id="${field.id}"]`);
  try {
    await el.click({ timeout: 3000 });
    await page.waitForTimeout(400);
    const opts = await page.locator("[role='option']:visible").allInnerTexts();
    await page.keyboard.press("Escape");
    return [...new Set(opts.map((o) => o.trim()).filter(Boolean))].slice(0, 200);
  } catch {
    return [];
  }
}

/**
 * Check a checkbox/radio. Many boards (e.g. Ashby) hide the real input behind a styled
 * element, so fall back to clicking its label, then to a DOM-level click.
 */
async function checkInput(page: Page, id: string) {
  const loc = page.locator(`[data-aa-id="${id}"]`);
  if ((await loc.evaluate((el) => el.tagName)) !== "INPUT") {
    // Button-style choice (e.g. Yes/No toggles): just click it.
    await loc.click({ timeout: 3000 }).catch(() => loc.evaluate((el) => (el as HTMLElement).click()));
    return;
  }
  try {
    await loc.check({ force: true, timeout: 2000 });
    return;
  } catch {
    // fall through
  }
  const viaLabel = await loc.evaluate((el) => {
    const input = el as HTMLInputElement;
    if (input.checked) return true;
    const label = (input.id && document.querySelector(`label[for="${CSS.escape(input.id)}"]`)) || input.closest("label");
    if (label) (label as HTMLElement).click();
    if (!input.checked) input.click();
    return input.checked;
  });
  if (!viaLabel) throw new Error("checkbox could not be checked");
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export const REGIONS: Record<string, string> = {
  // Canada
  on: "ontario", qc: "quebec", bc: "british columbia", ab: "alberta", mb: "manitoba", sk: "saskatchewan",
  ns: "nova scotia", nb: "new brunswick", nl: "newfoundland and labrador", pe: "prince edward island",
  // United States
  al: "alabama", ak: "alaska", az: "arizona", ar: "arkansas", ca: "california", co: "colorado", ct: "connecticut",
  de: "delaware", fl: "florida", ga: "georgia", hi: "hawaii", id: "idaho", il: "illinois", in: "indiana", ia: "iowa",
  ks: "kansas", ky: "kentucky", la: "louisiana", me: "maine", md: "maryland", ma: "massachusetts", mi: "michigan",
  mn: "minnesota", ms: "mississippi", mo: "missouri", mt: "montana", ne: "nebraska", nv: "nevada", nh: "new hampshire",
  nj: "new jersey", nm: "new mexico", ny: "new york", nc: "north carolina", nd: "north dakota", oh: "ohio",
  ok: "oklahoma", or: "oregon", pa: "pennsylvania", ri: "rhode island", sc: "south carolina", sd: "south dakota",
  tn: "tennessee", tx: "texas", ut: "utah", vt: "vermont", va: "virginia", wa: "washington", wv: "west virginia",
  wi: "wisconsin", wy: "wyoming", dc: "district of columbia", us: "united states", usa: "united states",
  uk: "united kingdom",
};
/** Words of a place/answer, with region abbreviations expanded ("ON" -> "ontario"). */
function tokens(s: string): Set<string> {
  const out = new Set<string>();
  for (const part of s.toLowerCase().split(/[,/()|-]+/)) {
    const p = part.trim();
    if (!p) continue;
    const full = REGIONS[p] ?? p;
    for (const w of full.split(/\s+/)) if (w) out.add(w);
  }
  return out;
}
/** Index of the option sharing the most words with `wanted` (earlier options win ties). */
function bestTokenMatch(options: string[], wanted: string): number {
  const want = tokens(wanted);
  let best = 0;
  let bestScore = -1;
  options.forEach((o, i) => {
    const t = tokens(o);
    let score = 0;
    for (const w of want) if (t.has(w)) score++;
    if (norm(o) === norm(wanted)) score += 100;
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  });
  return best;
}

/** Phone formats to try, starting with what the AI chose. */
function phoneVariants(value: string): string[] {
  const d = value.replace(/\D/g, "");
  const national = d.length === 11 && d.startsWith("1") ? d.slice(1) : d;
  const out = [value];
  if (national.length === 10) {
    const [a, b, c] = [national.slice(0, 3), national.slice(3, 6), national.slice(6)];
    out.push(national, `1${national}`, `+1${national}`, `(${a}) ${b}-${c}`, `${a}-${b}-${c}`, `1-${a}-${b}-${c}`, `+1 ${a} ${b} ${c}`);
  } else {
    out.push(d, `+${d}`);
  }
  return [...new Set(out)];
}

/** True if the browser and the page both accept the field's current value. */
async function fieldAccepts(loc: Locator): Promise<boolean> {
  await loc.blur().catch(() => {});
  await loc.page().waitForTimeout(150);
  return loc.evaluate((el) => {
    const input = el as HTMLInputElement;
    if (!input.value) return false;
    if (!input.checkValidity()) return false;
    if (input.getAttribute("aria-invalid") === "true") return false;
    const box = input.closest("[class*='field'], [class*='Field'], .form-group, li, fieldset") ?? input.parentElement;
    const err = box?.querySelector("[class*='error' i]:not(:empty), [role='alert']:not(:empty)");
    return !(err && (err as HTMLElement).offsetParent !== null);
  });
}
function bestOption<T extends { label: string }>(options: T[], wanted: string): T | undefined {
  const w = norm(wanted);
  return (
    options.find((o) => norm(o.label) === w) ??
    options.find((o) => norm(o.label).startsWith(w) || w.startsWith(norm(o.label))) ??
    options.find((o) => norm(o.label).includes(w))
  );
}

async function fillField(page: Page, field: RawField, values: string[]): Promise<string | null> {
  const loc: Locator = page.locator(`[data-aa-id="${field.id}"]`);
  const value = values[0] ?? "";
  switch (field.kind) {
    case "text":
    case "textarea": {
      const isPhone = field.inputType === "tel" || /\b(phone|mobile|cell)\b/i.test(field.label);
      if (isPhone) {
        for (const v of phoneVariants(value)) {
          if (field.maxLength && v.length > field.maxLength) continue;
          await loc.fill(v);
          if (await fieldAccepts(loc)) return v;
        }
        await loc.fill(value);
        return value;
      }
      const v = field.maxLength ? value.slice(0, field.maxLength) : value;
      await loc.fill(v);
      return v;
    }
    case "select": {
      const opt = bestOption(field.options ?? [], value);
      if (!opt) return null;
      await loc.selectOption(opt.id);
      return opt.label;
    }
    case "radio": {
      const opt = bestOption(field.options ?? [], value);
      if (!opt) return null;
      await checkInput(page, opt.id);
      return opt.label;
    }
    case "checkbox_group": {
      const chosen: string[] = [];
      for (const v of values) {
        const opt = bestOption(field.options ?? [], v);
        if (!opt) continue;
        await checkInput(page, opt.id);
        chosen.push(opt.label);
      }
      return chosen.length ? chosen.join("; ") : null;
    }
    case "checkbox": {
      if (/^(yes|true|checked|agree|i agree|1)$/i.test(value)) {
        await checkInput(page, field.id);
        return "Checked";
      }
      return null;
    }
    case "combobox": {
      // Autocomplete: type, wait for suggestions, pick the closest. If the full text gets
      // no suggestions, retry with just the first part ("Thornhill, ON, Canada" -> "Thornhill").
      const queries = [...new Set([value, value.split(",")[0]!.trim()])].filter(Boolean);
      const options = page.locator("[role='option']:visible");
      for (const q of queries) {
        await loc.click();
        await loc.fill("");
        await loc.pressSequentially(q, { delay: 35 });
        try {
          await options.first().waitFor({ state: "visible", timeout: 3500 });
        } catch {
          continue;
        }
        const texts = (await options.allInnerTexts()).map((t) => t.trim());
        const i = bestTokenMatch(texts, value);
        await options.nth(i).click();
        await page.waitForTimeout(300);
        return texts[i] ?? value;
      }
      // No suggestions at all: treat it as a free-text box.
      await loc.fill(value);
      await page.keyboard.press("Tab");
      return value;
    }
    case "file":
      return null;
  }
}

/** Fill several fields in order (errors are logged, not thrown). Used by adapters. */
export async function fillFieldsDirect(page: Page, items: { f: RawField; values: string[] }[]) {
  for (const { f, values } of items) {
    try {
      await fillField(page, f, values);
    } catch (err) {
      log.warn(`fill failed for "${f.label}"`, String(err).slice(0, 200));
    }
  }
}

/** What the page shows for each field (null = empty). */
export async function readActualForFields(page: Page, fields: RawField[]): Promise<(string | null)[]> {
  const out: (string | null)[] = [];
  for (const f of fields) out.push(await readActual(page, f).catch(() => null));
  return out;
}

/** What the page actually shows for a field after filling, or null if nothing stuck. */
async function readActual(page: Page, f: RawField): Promise<string | null> {
  const ids = f.options?.map((o) => o.id) ?? [];
  return page.evaluate(
    ({ id, kind, optionIds, optionLabels }) => {
      const byId = (x: string) => document.querySelector(`[data-aa-id="${x}"]`) as HTMLElement | null;
      const isOn = (el: HTMLElement | null) =>
        !!el &&
        ((el as HTMLInputElement).checked === true ||
          el.getAttribute("aria-pressed") === "true" ||
          el.getAttribute("aria-checked") === "true" ||
          el.getAttribute("aria-selected") === "true");
      const el = byId(id);
      switch (kind) {
        case "text":
        case "textarea":
          return (el as HTMLInputElement | null)?.value?.trim() || null;
        case "combobox": {
          const v = (el as HTMLInputElement | null)?.value?.trim();
          if (v) return v;
          // react-select style: the chosen value is rendered in a sibling element a few
          // levels up from the (empty) search input.
          let node: Element | null = el;
          for (let i = 0; i < 5 && node; i++, node = node.parentElement) {
            const shown = node.querySelector("[class*='singleValue'], [class*='single-value'], [class*='multi-value__label']");
            if (shown?.textContent?.trim()) return shown.textContent.trim();
          }
          return null;
        }
        case "select": {
          const s = el as HTMLSelectElement | null;
          return s && s.value ? s.selectedOptions[0]?.textContent?.trim() || s.value : null;
        }
        case "radio":
        case "checkbox_group": {
          const on = optionIds.map((x, i) => (isOn(byId(x)) ? optionLabels[i] : null)).filter(Boolean);
          return on.length ? on.join("; ") : null;
        }
        case "checkbox":
          return isOn(el) ? "Checked" : null;
        default:
          return null;
      }
    },
    { id: f.id, kind: f.kind, optionIds: ids, optionLabels: f.options?.map((o) => o.label) ?? [] },
  );
}

const planKey = (label: string, kind: string) => `${kind}|${label.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`;

/** Map previously reviewed answers onto the form as it is now. */
function replayPlan(fields: RawField[], reviewed: ReviewedPlan): { plan: FormPlan; missing: string[] } {
  const byKey = new Map(reviewed.fields.map((r) => [planKey(r.label, r.kind), r.values]));
  const missing: string[] = [];
  const planFields: FormPlan["fields"] = [];
  for (const f of fields) {
    const values = byKey.get(planKey(f.label, f.kind));
    if (!values && f.required) missing.push(f.label.slice(0, 150));
    planFields.push({ id: f.id, values: values ?? [], basis: "saved_answer", reusable: false });
  }
  return { plan: { fields: planFields, coverLetter: reviewed.coverLetter, blockers: [] }, missing };
}

/** A captcha checkbox/widget visible on the form before submitting. */
async function detectCaptcha(page: Page) {
  return (
    (await page
      .locator("iframe[src*='hcaptcha'], iframe[src*='recaptcha/api2/anchor'], iframe[src*='challenges.cloudflare'], .h-captcha, .g-recaptcha:not([data-size='invisible'])")
      .filter({ visible: true })
      .count()) > 0
  );
}

/** A captcha challenge popped up (e.g. reCAPTCHA image grid after clicking submit). */
async function detectChallenge(page: Page) {
  return (
    (await page
      .locator("iframe[src*='recaptcha/api2/bframe'], iframe[src*='recaptcha/enterprise/bframe'], iframe[src*='hcaptcha'][src*='challenge'], iframe[src*='challenges.cloudflare']")
      .filter({ visible: true })
      .count()) > 0
  );
}

const SUCCESS_TEXT = /thank you|application (was |has been )?(received|submitted)|we('ve| have) received|successfully submitted/i;

function submitButton(page: Page) {
  return page
    .locator("button[type=submit], input[type=submit]")
    .or(page.getByRole("button", { name: /submit( application)?/i }))
    .filter({ visible: true })
    .last();
}

async function submit(page: Page): Promise<{ confirmed: boolean; captcha?: boolean; detail: string }> {
  const button = submitButton(page);
  if (!(await button.count())) return { confirmed: false, detail: "Couldn't find the submit button." };
  const before = page.url();
  await button.click();
  const success = page.getByText(SUCCESS_TEXT);
  // Wait for either a confirmation or a captcha challenge, whichever comes first.
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (await success.first().isVisible().catch(() => false)) return { confirmed: true, detail: "" };
    if (await detectChallenge(page)) {
      return {
        confirmed: false,
        captcha: true,
        detail: "The site asked for a captcha, so nothing was submitted yet. Click “Finish in browser” to solve it. Everything else is already filled in.",
      };
    }
    await page.waitForTimeout(500);
  }
  {
    const errors = await page.locator("[class*='error']:visible, [role='alert']:visible").allInnerTexts().catch(() => []);
    if (errors.length) return { confirmed: false, detail: `The form reported: ${errors.slice(0, 3).join(" | ")}` };
    return {
      confirmed: false,
      detail:
        page.url() !== before
          ? "Submitted, but no confirmation message was detected. Check the screenshot, and your email for a confirmation."
          : "Clicked submit but couldn't confirm the application went through. Please check manually.",
    };
  }
}

export async function applyToJob(args: {
  job: Job;
  candidate: CandidateContext;
  resume: { fileName: string; mimeType: string; data: Buffer };
  wantCoverLetter: boolean;
  /** Click submit at the end (otherwise stop at "ready to submit"). */
  submit: boolean;
  /** Answers the user already reviewed: replay them instead of asking the AI again. */
  replay?: ReviewedPlan | null;
  /** Called with 0-100 and a short step name as the form filler works. */
  onProgress?: (pct: number, step: string) => void;
  /** Use a visible browser window (for the captcha handoff). */
  headed?: boolean;
  /** Handoff: called after filling instead of submitting; resolves when the user is done. */
  interactive?: (page: Page, ctx: InteractiveContext) => Promise<InteractiveResult>;
}): Promise<ApplyOutcome> {
  const { job, candidate, resume, wantCoverLetter } = args;
  const progress = (pct: number, step: string) => {
    try {
      args.onProgress?.(pct, step);
    } catch {
      /* progress is best-effort */
    }
  };
  // Headed (handoff): a new tab in the shared AutoApply window. Otherwise: a private headless context.
  const ownsContext = !args.headed;
  const context = args.headed
    ? await getHeadedContext()
    : await (await getBrowser()).newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US" });
  // tsx/esbuild "keepNames" wraps functions in __name(); define it so page.evaluate'd code runs.
  if (ownsContext) await context.addInitScript({ content: "globalThis.__name = globalThis.__name || ((f) => f);" });
  const page = await context.newPage();
  const filled: FilledField[] = [];
  const learned: { question: string; answer: string }[] = [];
  const reviewed: ReviewedPlan["fields"] = [];
  let coverLetter: string | null = null;
  const shot = () => page.screenshot({ fullPage: true }).catch(() => null);

  try {
    progress(5, "Opening the application page");
    await page.goto(job.applyUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    await revealForm(page);

    progress(15, "Reading the form");
    const raw = await page.evaluate(collectFieldsInPage);
    if (!raw.length) {
      return { status: "needs_attention", detail: "No application form found on the page.", filledFields: [], learnedAnswers: [], reviewedPlan: null, coverLetter: null, screenshot: await shot() };
    }

    for (const f of raw) {
      if (f.kind === "combobox") {
        const opts = await readComboboxOptions(page, f);
        if (opts.length) f.options = opts.map((label) => ({ label, id: label }));
      }
    }

    // Files are handled directly; everything else goes to the model.
    const fileFields = raw.filter((f) => f.kind === "file");
    const resumeField =
      fileFields.find((f) => /resume|cv|curriculum/i.test(f.label)) ?? fileFields.find((f) => !/cover/i.test(f.label));
    const coverField = fileFields.find((f) => f !== resumeField && /cover/i.test(f.label));
    if (resumeField) {
      await page.locator(`[data-aa-id="${resumeField.id}"]`).setInputFiles({
        name: resume.fileName,
        mimeType: resume.mimeType,
        buffer: resume.data,
      });
      filled.push({ label: resumeField.label || "Resume", value: resume.fileName });
      await page.waitForTimeout(1500); // some boards parse the resume and autofill fields
    }

    const llmFields: FormFieldForLlm[] = raw
      .filter((f) => f.kind !== "file")
      .map((f) => ({
        id: f.id,
        kind: f.kind,
        label: f.label,
        required: f.required,
        ...(f.options ? { options: f.options.map((o) => o.label) } : {}),
        ...(f.maxLength ? { maxLength: f.maxLength } : {}),
        ...(f.placeholder ? { placeholder: f.placeholder } : {}),
        ...(f.pattern ? { pattern: f.pattern } : {}),
        ...(f.hint ? { hint: f.hint } : {}),
      }));
    if (coverField) llmFields.push({ id: "__cover_letter_file", kind: "file", label: "Cover letter (upload)", required: coverField.required });

    progress(30, args.replay ? "Using your reviewed answers" : "Writing answers");
    let plan: FormPlan;
    let prefilledCount = 0;
    let usedAi = false;
    if (args.replay) {
      const replayed = replayPlan(raw.filter((f) => f.kind !== "file"), args.replay);
      // One-click Submit must not guess; in an interactive window the user fills the gaps.
      if (replayed.missing.length && !args.interactive) {
        return {
          status: "needs_attention",
          detail: `The employer changed this form after you reviewed it, so nothing was submitted. New required questions:\n• ${replayed.missing.join("\n• ")}\n\nClick “Retry application” to fill it again for review.`,
          filledFields: [],
          learnedAnswers: [],
          reviewedPlan: args.replay,
          coverLetter: args.replay.coverLetter,
          screenshot: await shot(),
        };
      }
      plan = replayed.plan;
    } else {
      // Standard fields and exact saved-answer matches are filled without AI.
      const pre = new Map<string, { values: string[]; basis: "profile" | "saved_answer" }>();
      for (const f of raw) {
        const v = prefill(f, candidate);
        if (v) pre.set(f.id, v);
      }
      const remaining = llmFields.filter((f) => !pre.has(f.id));
      const needCover = Boolean(coverField) && (wantCoverLetter || Boolean(coverField?.required));
      prefilledCount = pre.size;
      log.info(`prefilled ${pre.size} of ${llmFields.length} fields without AI; ${remaining.length} go to the AI`);
      const aiPlan: FormPlan =
        remaining.length || needCover
          ? await planForm({ candidate, job, fields: remaining, wantCoverLetter: needCover })
          : { fields: [], coverLetter: null, blockers: [] };
      usedAi = remaining.length > 0 || needCover;
      plan = {
        ...aiPlan,
        fields: [
          ...aiPlan.fields.filter((p) => !pre.has(p.id)),
          ...[...pre].map(([id, v]) => ({ id, values: v.values, basis: v.basis, reusable: false })),
        ],
      };
    }
    coverLetter = plan.coverLetter;
    const blockers = [...plan.blockers];
    const blankRequired: string[] = [];
    const needIds = new Set<string>();
    const planById = new Map(plan.fields.map((p) => [p.id, p]));
    const attempted: { f: RawField; values: string[]; plan: (typeof plan.fields)[number] | undefined }[] = [];
    const fillable = raw.filter((f) => f.kind !== "file");
    let filledCount = 0;

    for (const f of raw) {
      if (f.kind === "file") continue;
      const p = planById.get(f.id);
      const values = (p?.values ?? []).filter((v) => v.trim() !== "");
      if (!values.length) {
        if (f.required) {
          blankRequired.push(`Required field left blank: "${f.label.slice(0, 120)}"`);
          needIds.add(f.id);
        }
        continue;
      }
      progress(60 + Math.round((25 * ++filledCount) / Math.max(1, fillable.length)), "Filling in the form");
      try {
        await fillField(page, f, values);
      } catch (err) {
        log.warn(`fill failed for "${f.label}"`, String(err).slice(0, 300));
      }
      attempted.push({ f, values, plan: p });
    }

    progress(88, "Checking what was entered");
    // Verify against the page itself, so the summary only shows what actually stuck.
    const couldNotSet: string[] = [];
    // (needIds: fields that still need the user, highlighted in interactive mode)
    for (const { f, values, plan: p } of attempted) {
      const actual = await readActual(page, f).catch(() => null);
      const wantedNo = f.kind === "checkbox" && !/^(yes|true|checked|agree|i agree|1)$/i.test(values[0] ?? "");
      reviewed.push({
        label: f.label,
        kind: f.kind,
        values: actual ? (f.kind === "checkbox_group" ? actual.split("; ") : [actual]) : values,
      });
      if (!actual) {
        if (wantedNo) continue; // leaving a checkbox unchecked is the answer
        couldNotSet.push(`${f.required ? "Required" : "Optional"}: "${f.label.slice(0, 120)}" (wanted "${values.join(", ").slice(0, 80)}")`);
        needIds.add(f.id);
        continue;
      }
      filled.push({ label: f.label, value: actual });
      // Keep general questions the AI had to work out, so it can reuse them next time.
      if (p?.reusable && ["inferred", "written", "github", "resume"].includes(p.basis) && f.label.length >= 8) {
        learned.push({ question: f.label.slice(0, 500), answer: actual.slice(0, 5000) });
      }
    }
    const requiredMissing = couldNotSet.filter((x) => x.startsWith("Required"));
    if (requiredMissing.length) blockers.push(...requiredMissing.map((x) => `Couldn't set ${x.replace(/^Required: /, "")}`));
    const optionalNote = couldNotSet.length > requiredMissing.length
      ? `\n\nOptional fields that couldn't be set:\n• ${couldNotSet.filter((x) => x.startsWith("Optional")).map((x) => x.replace(/^Optional: /, "")).join("\n• ")}`
      : "";

    // The model usually explains each blank required field itself; only add generic
    // notes if it left more required fields blank than it explained.
    if (blankRequired.length > plan.blockers.length) blockers.push(...blankRequired);

    if (coverField && coverLetter) {
      const p = candidate.profile;
      const fileName = `${[p.firstName, p.lastName].filter(Boolean).join(" ") || "Cover"} - Cover Letter.pdf`;
      await page.locator(`[data-aa-id="${coverField.id}"]`).setInputFiles({
        name: fileName,
        mimeType: "application/pdf",
        buffer: await coverLetterPdf(coverLetter, p),
      });
      filled.push({ label: coverField.label || "Cover letter", value: `${fileName} (generated)` });
    } else if (coverField?.required) {
      blockers.push("A cover letter upload is required.");
    }
    if (!resumeField && fileFields.length === 0) {
      log.info("form has no file upload; continuing without resume upload");
    }

    const preSubmitShot = await shot();

    if (args.interactive) {
      // Handoff: the user takes over in a visible window (captcha, or fields only they can answer).
      progress(95, "Open in a browser window");
      const fillableFields = raw.filter((f) => f.kind !== "file");
      const snapshot = async () => {
        const fields: ReviewedPlan["fields"] = [];
        const missing: string[] = [];
        for (const f of fillableFields) {
          const actual = await readActual(page, f).catch(() => null);
          if (actual) fields.push({ label: f.label, kind: f.kind, values: f.kind === "checkbox_group" ? actual.split("; ") : [actual] });
          else if (f.required && f.kind !== "checkbox") missing.push(f.label.slice(0, 150));
        }
        return { fields, missing };
      };
      const r = await args.interactive(page, { needIds: [...needIds], fields: fillableFields, snapshot });
      const snap = r.snapshot;
      return {
        status: r.status,
        detail: r.detail,
        filledFields: snap ? snap.fields.map((x) => ({ label: x.label, value: x.values.join("; ") })) : filled,
        learnedAnswers: learned,
        reviewedPlan: { fields: snap?.fields ?? reviewed, coverLetter },
        stillMissing: snap?.missing,
        coverLetter,
        screenshot: (page.isClosed() ? null : await shot()) ?? preSubmitShot,
      };
    }

    if (blockers.length) {
      return {
        status: "needs_attention",
        detail: `Some questions need you:\n• ${blockers.join("\n• ")}${optionalNote}`,
        filledFields: filled,
        learnedAnswers: learned,
        reviewedPlan: { fields: reviewed, coverLetter },
        coverLetter,
        screenshot: preSubmitShot,
      };
    }
    if (!args.submit) {
      return {
        status: "dry_run",
        detail: `Filled and ready to submit. Check the screenshot and the answers below, then click “Submit application”.${
          prefilledCount ? `\n\n${prefilledCount} answer${prefilledCount === 1 ? "" : "s"} came straight from your profile (no AI)${usedAi ? "" : ". No AI call was needed at all"}.` : ""
        }${optionalNote}`,
        filledFields: filled,
        learnedAnswers: learned,
        reviewedPlan: { fields: reviewed, coverLetter },
        coverLetter,
        screenshot: preSubmitShot,
      };
    }
    if (await detectCaptcha(page)) {
      return {
        status: "captcha",
        detail: "This form has a captcha. Click “Finish in browser” to solve it. Everything else is already filled in.",
        filledFields: filled,
        learnedAnswers: learned,
        reviewedPlan: { fields: reviewed, coverLetter },
        coverLetter,
        screenshot: preSubmitShot,
      };
    }

    progress(95, "Submitting");
    const result = await submit(page);
    return {
      status: result.confirmed ? "applied" : result.captcha ? "captcha" : "needs_attention",
      detail: result.confirmed ? null : result.detail,
      filledFields: filled,
        learnedAnswers: learned,
        reviewedPlan: { fields: reviewed, coverLetter },
      coverLetter,
      screenshot: (await shot()) ?? preSubmitShot,
    };
  } catch (err) {
    log.error(`apply failed for ${job.applyUrl}`, err);
    return {
      status: "failed",
      detail: `Unexpected error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1000),
      filledFields: filled,
        learnedAnswers: learned,
        reviewedPlan: { fields: reviewed, coverLetter },
      coverLetter,
      screenshot: await shot(),
    };
  } finally {
    if (ownsContext) await context.close().catch(() => {});
    else if (!page.isClosed()) {
      // Leave a confirmation page visible for a moment, then close just this tab.
      await page.waitForTimeout(3000).catch(() => {});
      await page.close().catch(() => {});
    }
  }
}

export type InteractiveContext = {
  /** Fields AutoApply couldn't fill (highlighted for the user). */
  needIds: string[];
  fields: RawField[];
  /** Reads what the page currently shows for every field. */
  snapshot: () => Promise<{ fields: ReviewedPlan["fields"]; missing: string[] }>;
};
export type InteractiveResult = {
  status: "applied" | "captcha" | "closed";
  detail: string | null;
  snapshot?: { fields: ReviewedPlan["fields"]; missing: string[] };
};

/**
 * The user takes over in a visible window that already has everything AutoApply knows
 * filled in. Fields still needing them are outlined. We watch for the confirmation page
 * (-> applied) and keep a snapshot of their edits in case they close the window instead.
 *
 * mode "captcha": click submit to bring up the captcha (the form is otherwise complete).
 * mode "review": don't submit; the user completes the form and submits it themselves.
 */
export async function waitForUser(
  page: Page,
  ctx: InteractiveContext,
  mode: "captcha" | "review",
  timeoutMs = 18 * 60_000, // stays inside the handoff queue's 20-minute job expiry
  bannerText?: string,
): Promise<InteractiveResult> {
  await page.bringToFront().catch(() => {});
  const banner =
    bannerText ??
    (mode === "captcha"
      ? "AutoApply: everything is filled in. Solve the captcha. If the form doesn't submit by itself afterwards, click Submit. AutoApply detects the confirmation automatically."
      : ctx.needIds.length
        ? `AutoApply filled in what it could. ${ctx.needIds.length} field${ctx.needIds.length === 1 ? " needs" : "s need"} you (outlined in yellow). Check everything, then click Submit. If you close this window instead, your answers are saved.`
        : "AutoApply filled in the whole form. Check everything, then click Submit. If you close this window instead, your answers are saved.");
  await page
    .evaluate(
      ({ text, ids }) => {
        const bar = document.createElement("div");
        bar.textContent = text;
        bar.setAttribute(
          "style",
          "pointer-events:none;position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#2753e3;color:#fff;font:600 14px/1.4 system-ui,sans-serif;padding:10px 16px;box-shadow:0 2px 8px rgba(0,0,0,.25)",
        );
        document.body.appendChild(bar);
        let first: Element | null = null;
        for (const id of ids) {
          const el = document.querySelector(`[data-aa-id="${id}"]`);
          if (!el) continue;
          const box =
            el.closest("fieldset, .application-question, [class*='fieldEntry'], [class*='field-wrapper'], li") ??
            el.parentElement ??
            el;
          (box as HTMLElement).style.outline = "3px solid #f59e0b";
          (box as HTMLElement).style.outlineOffset = "4px";
          (box as HTMLElement).style.borderRadius = "6px";
          first ??= box;
        }
        first?.scrollIntoView({ block: "center" });
      },
      { text: banner, ids: ctx.needIds },
    )
    .catch(() => {});
  if (mode === "captcha") await submitButton(page).click({ timeout: 5000 }).catch(() => {});

  const success = page.getByText(SUCCESS_TEXT);
  const deadline = Date.now() + timeoutMs;
  let last: InteractiveResult["snapshot"];
  let lastSnap = 0;
  while (Date.now() < deadline) {
    if (page.isClosed()) {
      return { status: "closed", detail: "The browser window was closed before the application was submitted.", snapshot: last };
    }
    if (await success.first().isVisible().catch(() => false)) return { status: "applied", detail: null, snapshot: last };
    if (Date.now() - lastSnap > 4000) {
      lastSnap = Date.now();
      last = (await ctx.snapshot().catch(() => null)) ?? last;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { status: "closed", detail: `The window was left open for ${Math.round(timeoutMs / 60_000)} minutes without submitting.`, snapshot: last };
}
