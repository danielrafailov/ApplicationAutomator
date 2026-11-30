/**
 * Workday "My Experience": Work Experience, Education, Skills and Websites start empty
 * behind "Add" buttons. Fill them from the resume (extracted once by the AI, facts only)
 * and the profile links. Sections that already have entries (e.g. Workday parsed the
 * resume, or the user added them) are left alone.
 */
import type { Locator, Page } from "playwright";
import { extractResumeHistory, type CandidateContext, type ResumeHistory } from "./llm";
import { log } from "./log";
import { safeClick } from "./workday";
import { collectQuestions, fillQuestion, PROMPT_OPTION, tick } from "./workday-wizard";

const ff = (name: string) => `[data-automation-id="formField-${name}"]`;
let tagSeq = 0;

/** The "Add" / "Add Another" button that belongs to a section heading. */
function addButton(page: Page, heading: string): Locator {
  return page
    .locator(
      `xpath=//*[self::h2 or self::h3 or self::h4 or self::legend][normalize-space()='${heading}']/following::button[@data-automation-id='add-button' or normalize-space()='Add' or normalize-space()='Add Another'][1]`,
    )
    .first();
}

async function hasSection(page: Page, heading: string) {
  return (await page.locator(`xpath=//*[self::h2 or self::h3 or self::h4 or self::legend][normalize-space()='${heading}']`).count()) > 0;
}

/** The entry (one job / one school) that a field belongs to: its nearest ancestor that also holds `sibling`. */
function entryOf(field: Locator, sibling: string): Locator {
  return field.locator(`xpath=ancestor::*[.//*[@data-automation-id='formField-${sibling}']][1]`);
}

/** Fill one question group (any Workday widget) with a value. */
async function fillGroup(page: Page, group: Locator, value: string) {
  if (!value.trim() || !(await group.count())) return;
  const tag = `wdx-${tagSeq++}`;
  await group.evaluate((el, t) => el.setAttribute("data-aa-id", t), tag);
  const [q] = await collectQuestions(page, tag);
  if (!q) return;
  if (q.kind === "checkbox") {
    if (/^(true|yes)$/i.test(value)) await tick(group, group.locator("input[type=checkbox]").first(), q.label);
    return;
  }
  await fillQuestion(page, q, [value]).catch((err) => log.warn(`workday: couldn't fill ${q.label}`, err));
}

/** Click a section's Add button and wait for a new entry (counted by one of its fields). */
async function addEntry(page: Page, heading: string, countSelector: string): Promise<number | null> {
  const before = await page.locator(countSelector).count();
  const btn = addButton(page, heading);
  if (!(await btn.count())) return null;
  await btn.scrollIntoViewIfNeeded().catch(() => {});
  await safeClick(btn);
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if ((await page.locator(countSelector).count()) > before) return before; // index of the new entry
    await page.waitForTimeout(300);
  }
  return null;
}

const ENTRY_DATES = ["startDate", "endDate", "firstYearAttended", "lastYearAttended"];

/** True when a date box in a work / education entry is empty (e.g. after Workday's own resume parsing). */
async function hasEmptyEntryDate(page: Page): Promise<boolean> {
  const sel = ENTRY_DATES.map((n) => `${ff(n)} [data-automation-id^='dateSection'][data-automation-id$='-input']`).join(", ");
  return page
    .locator(sel)
    .evaluateAll((els) => els.some((e) => !!(e as HTMLElement).offsetParent && !/\d/.test((e as HTMLInputElement).value)))
    .catch(() => false);
}

async function dateEmpty(group: Locator): Promise<boolean> {
  if (!(await group.count())) return false;
  const vals = await group
    .locator("[data-automation-id^='dateSection'][data-automation-id$='-input']")
    .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
  return vals.length > 0 && vals.some((v) => !/\d/.test(v));
}

/** The value of the first visible text box in a field group. */
async function visibleValue(group: Locator): Promise<string> {
  return group
    .locator("input[type=text], input:not([type])")
    .evaluateAll((els) => (els.find((e) => (e as HTMLElement).offsetParent) as HTMLInputElement | undefined)?.value ?? "")
    .catch(() => "");
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** The resume item whose name best matches what's in the entry (one contains the other, or most shared words). */
function bestMatch<T>(items: T[], key: (t: T) => string, got: string): T | null {
  const g = norm(got);
  if (!g) return null;
  let best: T | null = null;
  let score = 0;
  for (const it of items) {
    const k = norm(key(it));
    if (!k) continue;
    if (k === g || k.includes(g) || g.includes(k)) return it;
    const gw = new Set(g.split(" ").filter((w) => w.length > 2));
    const shared = k.split(" ").filter((w) => gw.has(w)).length / Math.max(1, gw.size);
    if (shared > score) [best, score] = [it, shared];
  }
  return score >= 0.5 ? best : null;
}

async function fillMissingEducationYears(page: Page, education: ResumeHistory["education"], schoolSel: string) {
  const schools = page.locator(schoolSel).filter({ visible: true });
  const n = await schools.count();
  for (let i = 0; i < n; i++) {
    const g = schools.nth(i);
    const entry = entryOf(g, "degree");
    const at = (name: string) => entry.locator(ff(name)).filter({ visible: true }).first();
    const name =
      (await visibleValue(g)) ||
      ((await g.locator("[data-automation-id*='selectedItem'], button[aria-haspopup='listbox']").first().innerText().catch(() => "")) ?? "");
    const ed = bestMatch(education, (e) => e.school, name) ?? (!name && education.length === n ? education[i]! : null);
    if (!ed) {
      log.info(`workday: no resume school matches entry "${name}"; leaving its years`);
      continue;
    }
    log.info(`workday: education "${ed.school}" years from resume: "${ed.startYear}" to "${ed.endYear}"`);
    if (ed.startYear && (await dateEmpty(at("firstYearAttended")))) await fillGroup(page, at("firstYearAttended"), ed.startYear);
    if (ed.endYear && (await dateEmpty(at("lastYearAttended")))) await fillGroup(page, at("lastYearAttended"), ed.endYear);
  }
}

async function fillJobs(page: Page, jobs: ResumeHistory["jobs"]) {
  if (!jobs.length || !(await hasSection(page, "Work Experience"))) return;
  // Workday only takes experience that has started: skip incoming / future roles.
  const now = new Date();
  const nowYm = now.getFullYear() * 12 + now.getMonth() + 1;
  const ym = (mmYyyy: string) => {
    const m = mmYyyy.match(/^(\d{1,2})\/(\d{4})$/);
    return m ? Number(m[2]) * 12 + Number(m[1]) : null;
  };
  jobs = jobs
    .filter((j) => {
      const start = ym(j.start);
      return !(start != null && start > nowYm) && !/\bincoming\b/i.test(j.title);
    })
    .slice(0, 5);
  const left = [...jobs];
  const take = (j: (typeof jobs)[number]) => left.splice(left.indexOf(j), 1);

  // Entries already on the page (Workday makes some from the uploaded resume, sometimes
  // blank or with only the text and no dates / "currently work here"): complete them.
  // Visible ones only: Workday keeps hidden copies of entries from earlier visits.
  const titles = page.locator(ff("jobTitle")).filter({ visible: true });
  const n = await titles.count();
  for (let i = 0; i < n && left.length; i++) {
    const entry = entryOf(titles.nth(i), "companyName");
    const company = await visibleValue(entry.locator(ff("companyName")).first());
    const title = await visibleValue(titles.nth(i));
    const job = !company && !title ? left[0]! : (bestMatch(left, (j) => j.company, company) ?? bestMatch(left, (j) => j.title, title));
    if (!job) {
      log.info(`workday: work entry "${title}" at "${company}" isn't on the resume; leaving it`);
      continue;
    }
    take(job);
    await fillJobEntry(page, entry, job);
  }
  // Then add the resume's other jobs.
  for (const job of left) {
    const i = await addEntry(page, "Work Experience", ff("jobTitle"));
    if (i == null) return;
    // Each field is looked up inside this entry only: positions across the page shift
    // (a current job has no End Date box), which put dates into the wrong entry.
    await fillJobEntry(page, entryOf(page.locator(ff("jobTitle")).nth(i), "companyName"), job);
  }
}

/** Fill whatever is empty in one work entry from a resume job. */
async function fillJobEntry(page: Page, entry: Locator, job: ResumeHistory["jobs"][number]) {
  const at = (name: string) => entry.locator(ff(name)).filter({ visible: true }).first();
  const empty = async (name: string) => {
    const g = at(name);
    if (!(await g.count())) return false;
    const v = await g
      .locator("input[type=text], input:not([type]), textarea")
      .evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value).join(""))
      .catch(() => "");
    return !v.trim();
  };
  log.info(`workday: job "${job.title}" at ${job.company}: ${job.start || "?"} to ${job.current ? "present" : job.end || "?"}`);
  if (await empty("jobTitle")) await fillGroup(page, at("jobTitle"), job.title);
  if (await empty("companyName")) await fillGroup(page, at("companyName"), job.company);
  if (job.location && (await empty("location"))) await fillGroup(page, at("location"), job.location);
  if (job.current) await fillGroup(page, at("currentlyWorkHere"), "true"); // no-op when already ticked
  if (job.start && (await dateEmpty(at("startDate")))) await fillGroup(page, at("startDate"), job.start);
  if (job.end && !job.current && (await dateEmpty(at("endDate")))) await fillGroup(page, at("endDate"), job.end);
  if (job.description && (await empty("roleDescription"))) await fillGroup(page, at("roleDescription"), job.description.slice(0, 2000));
}

async function fillEducation(page: Page, education: ResumeHistory["education"], c: CandidateContext) {
  if (!education.length || !(await hasSection(page, "Education"))) return;
  const schoolSel = `${ff("schoolName")}, ${ff("school")}`;
  if (await page.locator(schoolSel).count()) return fillMissingEducationYears(page, education, schoolSel);
  for (const ed of education.slice(0, 3)) {
    const i = await addEntry(page, "Education", schoolSel);
    if (i == null) return;
    const schoolGroup = page.locator(schoolSel).nth(i);
    await fillGroup(page, schoolGroup, ed.school);
    const entry = entryOf(schoolGroup, "degree");
    const nth = (name: string) => entry.locator(ff(name)).first();
    // For the profile's school, use the profile's plain names ("Bachelor's", "Computer
    // Science"): they match Workday's lists, unlike "HBSc" or long program names.
    const p = c.profile;
    const isProfileSchool = !!p.school && ed.school.toLowerCase().includes(p.school.toLowerCase().replace(/^the /, ""));
    const degree = isProfileSchool && p.degree ? p.degree : ed.degree;
    const field = isProfileSchool && p.major ? p.major : ed.fieldOfStudy;
    if (degree) await fillGroup(page, nth("degree"), degree);
    if (field) await fillGroup(page, nth("fieldOfStudy"), field);
    // GPA only when the candidate entered one on the Profile tab (never from the resume).
    if (isProfileSchool && p.gpa) await fillGroup(page, nth("gradeAverage"), p.gpa);
    log.info(`workday: education "${ed.school}" years from resume: "${ed.startYear}" to "${ed.endYear}"`);
    if (ed.startYear) await fillGroup(page, nth("firstYearAttended"), ed.startYear);
    if (ed.endYear) await fillGroup(page, nth("lastYearAttended"), ed.endYear);
  }
}

async function fillSkills(page: Page, skills: string[]) {
  const box = page.locator(ff("skills")).first();
  if (!skills.length || !(await box.count())) return;
  if (await box.locator("[data-automation-id*='selectedItem'], [aria-label*='press delete to clear' i]").count()) return;
  const input = box.locator("input").filter({ visible: true }).first();
  for (const skill of skills.slice(0, 10)) {
    try {
      await input.fill(skill);
      await input.press("Enter");
      const opts = page.locator(PROMPT_OPTION).filter({ visible: true });
      await opts.first().waitFor({ state: "visible", timeout: 2500 });
      await page.waitForTimeout(300); // let the results finish loading
      const texts = (await opts.allInnerTexts()).map((t) => t.trim().toLowerCase());
      // Only add a skill Workday knows by (nearly) the same name.
      const want = skill.trim().toLowerCase();
      const i = texts.findIndex((t) => t === want);
      const j = i >= 0 ? i : texts.findIndex((t) => t.startsWith(`${want} `) || t.startsWith(`${want} (`));
      if (j >= 0) await safeClick(opts.nth(j));
      else await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      await input.fill("").catch(() => {});
    } catch {
      await page.keyboard.press("Escape").catch(() => {});
    }
  }
  await page.keyboard.press("Escape").catch(() => {});
}

/** Option patterns per proficiency, best first. */
const LEVEL_PATTERNS: Record<string, RegExp[]> = {
  Native: [/native|bilingual|mother tongue/i, /fluent/i, /expert|excellent|superior|full professional/i, /advanced|proficient/i],
  Fluent: [/fluent/i, /full professional|expert|excellent|superior/i, /advanced|proficient/i],
  Advanced: [/advanced/i, /proficient|professional working|good/i],
  Intermediate: [/intermediate|limited working|moderate|conversational|average|fair/i],
  Basic: [/basic|beginner|elementary|novice|limited/i],
};

/** Languages: one entry per language on the Profile tab (English if none are listed). */
async function fillLanguages(page: Page, c: CandidateContext) {
  if (!(await hasSection(page, "Languages"))) return;
  if (await page.locator(ff("language")).count()) return;
  const langs = c.profile.languages?.length ? c.profile.languages : [{ language: "English", level: "Fluent" as const }];
  for (const lang of langs.slice(0, 6)) {
    const i = await addEntry(page, "Languages", ff("language"));
    if (i == null) return;
    const langField = page.locator(ff("language")).nth(i);
    await fillGroup(page, langField, lang.language);
    // This language's entry: the largest container around it that holds no other language
    // and no section "Add" button (those sit outside the entries).
    const etag = `wde-${tagSeq++}`;
    await langField.evaluate((el, t) => {
      let box: Element = el;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (p.querySelectorAll("[data-automation-id='formField-language']").length !== 1) break;
        if (p.querySelector("[data-automation-id='add-button']")) break;
        box = p;
      }
      box.setAttribute("data-aa-entry", t);
    }, etag);
    const entry = page.locator(`[data-aa-entry="${etag}"]`);
    const patterns = LEVEL_PATTERNS[lang.level] ?? LEVEL_PATTERNS.Fluent!;
    for (const g of await entry.locator("[data-automation-id^='formField-']").all()) {
      if ((await g.getAttribute("data-automation-id")) === "formField-language") continue;
      const tag = `wdx-${tagSeq++}`;
      await g.evaluate((el, t) => el.setAttribute("data-aa-id", t), tag);
      const [q] = await collectQuestions(page, tag);
      if (!q) continue;
      if (q.kind === "checkbox" && /fluent|native/i.test(`${q.label} ${q.options.join(" ")}`)) {
        if (lang.level === "Native" || lang.level === "Fluent") await tick(g, g.locator("input[type=checkbox]").first(), q.label);
      } else if (q.kind === "select" || q.kind === "radio") {
        const best = patterns.map((re) => q.options.find((o) => re.test(o))).find(Boolean);
        if (best) await fillQuestion(page, q, [best]).catch(() => {});
        else log.info(`workday: no "${lang.level}" choice for ${lang.language} in "${q.label}" (${q.options.join(" / ")})`);
      }
    }
  }
}

/** Websites: one entry per profile link (GitHub, portfolio). LinkedIn has its own field. */
async function fillWebsites(page: Page, c: CandidateContext) {
  if (!(await hasSection(page, "Websites"))) return;
  const wanted = [c.profile.githubUrl, c.profile.portfolioUrl].map((u) => u.trim()).filter(Boolean);
  const norm = (u: string) => u.toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/\/+$/, "");
  for (const url of wanted) {
    const inputs = page.locator(`${ff("url")} input`);
    const values = await inputs.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
    if (values.some((v) => norm(v) === norm(url))) continue;
    let idx = values.findIndex((v) => !v.trim());
    if (idx < 0) {
      const i = await addEntry(page, "Websites", ff("url"));
      if (i == null) return;
      idx = i;
    }
    const el = inputs.nth(idx);
    await el.fill(url);
    await el.press("Tab").catch(() => {});
  }
}

export async function fillExperienceSections(page: Page, candidate: CandidateContext) {
  const needsHistory =
    ((await hasSection(page, "Work Experience")) && !(await page.locator(ff("jobTitle")).count())) ||
    ((await hasSection(page, "Education")) && !(await page.locator(`${ff("schoolName")}, ${ff("school")}`).count())) ||
    (await page.locator(ff("skills")).count()) > 0 ||
    (await hasEmptyEntryDate(page));
  if (needsHistory) {
    let history: ResumeHistory | null = null;
    try {
      history = await extractResumeHistory(candidate);
    } catch (err) {
      log.warn("workday: couldn't read work history from the resume", err);
    }
    if (history) {
      await fillJobs(page, history.jobs).catch((err) => log.warn("workday: work experience failed", err));
      await fillEducation(page, history.education, candidate).catch((err) => log.warn("workday: education failed", err));
      await fillSkills(page, history.skills).catch((err) => log.warn("workday: skills failed", err));
    }
  }
  await fillLanguages(page, candidate).catch((err) => log.warn("workday: languages failed", err));
  await fillWebsites(page, candidate).catch((err) => log.warn("workday: websites failed", err));
}
