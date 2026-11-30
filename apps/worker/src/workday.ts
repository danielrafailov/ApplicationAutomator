/**
 * Workday adapter (phase 1): get from a job posting to the first page of the application,
 * creating the per-company Workday account or signing in to it with the user's saved
 * login. Workday uses the same `data-automation-id` attributes on every company's site,
 * which is what makes one adapter work everywhere.
 *
 * Anything unexpected (captcha, email verification, wrong password, unknown page) stops
 * and returns "needs_user" so the user can take over in the same tab.
 */
import type { Locator, Page } from "playwright";
import type { Answer, Profile } from "@autoapply/db";
import { REGIONS } from "./applier";
import { log } from "./log";

export type WorkdayLogin = { email: string; password: string };
/** Looks up the verification email (Gmail). Returns a Workday link and/or code, or null. */
export type Verifier = (since: Date) => Promise<{ link: string | null; code: string | null } | null>;

/**
 * Wait for Workday's verification email and open its link in a separate tab (same
 * browser, so the verification counts). Returns a message for the user when it can't.
 */
async function verifyByEmail(page: Page, verifier: Verifier, since: Date, step: (s: string) => void): Promise<"verified" | string> {
  step("Waiting for Workday's verification email");
  log.info(`gmail: checking for Workday's verification email (sent after ${since.toISOString()})`);
  await showBanner(page, "AutoApply is checking your Gmail for Workday's verification email (up to 3 minutes)…");
  const deadline = Date.now() + 3 * 60_000;
  let found: Awaited<ReturnType<Verifier>> = null;
  while (Date.now() < deadline && !page.isClosed()) {
    try {
      found = await verifier(since);
    } catch (err) {
      log.warn("gmail: couldn't check for the verification email", err);
      return "AutoApply couldn't read your Gmail (check the app password on the Profile tab). Verify from your inbox, then sign in here.";
    }
    if (found?.link || found?.code) break;
    await page.waitForTimeout(10_000);
  }
  log.info(`gmail: ${found?.link ? "found the verification link" : found?.code ? "found a verification code" : "no verification email found"}`);
  if (!found?.link) {
    if (found?.code) return `Workday sent the verification code ${found.code}. Enter it here, then sign in.`;
    return "Workday's verification email didn't arrive within 3 minutes. Click the link in it when it comes, then sign in here.";
  }
  step("Verifying your email");
  await showBanner(page, "AutoApply found Workday's verification email and is opening the link…");
  log.info(`workday: opening verification link from Gmail (${new URL(found.link).host})`);
  const tab = await page.context().newPage();
  try {
    await tab.goto(found.link, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await tab.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    await tab.waitForTimeout(2000);
  } finally {
    await tab.close().catch(() => {});
  }
  await page.bringToFront().catch(() => {});
  return "verified";
}
/** The same blue bar the wizard uses, so you can see what AutoApply is doing. */
async function showBanner(page: Page, text: string) {
  await page
    .evaluate((text) => {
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
    }, text)
    .catch(() => {});
}
export type WorkdayResult =
  | { stage: "application"; createdAccount: boolean }
  | { stage: "needs_user"; reason: string; accountCreated?: boolean };

export type WorkdayPostingText = { title: string; location: string; description: string };

/** The job page's title, location and description, as shown to anyone viewing it. */
async function readPostingText(page: Page): Promise<WorkdayPostingText | null> {
  const title = page.locator(id("jobPostingHeader")).first();
  if (!(await title.waitFor({ state: "visible", timeout: 8000 }).then(() => true, () => false))) return null;
  const text = (sel: string) => page.locator(id(sel)).first().innerText({ timeout: 2000 }).then((s) => s.trim(), () => "");
  const [t, loc, desc] = await Promise.all([text("jobPostingHeader"), text("locations"), text("jobPostingDescription")]);
  if (!t) return null;
  return { title: t, location: loc.replace(/^locations?\s*/i, "").replace(/\s*\n\s*/g, " / "), description: desc };
}

export const isWorkdayUrl =(url: string) => /\.myworkdayjobs\.com\//i.test(url) || /\.myworkdaysite\.com\//i.test(url);
export const workdayHost = (url: string) => new URL(url).hostname.toLowerCase();

const id = (x: string) => `[data-automation-id="${x}"]`;
const NO_GMAIL = "(To have AutoApply do this for you, add a Gmail app password on the Profile tab.)";
const VERIFY_TEXT = /verify your (email|account)|verification (email|link|code)|check your (email|inbox)|we sent you an email|activate your account/i;
const EXISTS_TEXT = /already (exists|in use|registered|been used)|account with this email/i;
const BAD_LOGIN_TEXT = /(wrong|incorrect|invalid) (email|password|username|credentials|sign ?in)|password (is )?incorrect|account (is )?locked/i;

async function visible(page: Page, selector: string, timeout = 0) {
  const loc = page.locator(selector).first();
  if (!timeout) return loc.isVisible().catch(() => false); // instant check
  try {
    await loc.waitFor({ state: "visible", timeout });
    return true;
  } catch {
    return false;
  }
}

/**
 * Click without Playwright's retry loop. When something covers the target (Workday's
 * overlays on buttons and search boxes), Playwright keeps scrolling it to different
 * positions and retrying for 30s. Try a short normal click, then Workday's click_filter
 * overlay, then a forced click, then a plain DOM click.
 */
export async function safeClick(loc: Locator) {
  try {
    await loc.click({ timeout: 2000 });
    return;
  } catch {
    /* covered or moving */
  }
  const overlay = loc.locator("xpath=..").locator('[data-automation-id="click_filter"]');
  if (await overlay.count().catch(() => 0)) {
    try {
      await overlay.first().click({ timeout: 2000 });
      return;
    } catch {
      /* fall through */
    }
  }
  try {
    await loc.click({ force: true, timeout: 2000 });
  } catch {
    await loc.dispatchEvent("click").catch(() => {});
  }
}

/** Options of an open Workday dropdown (selected chips excluded). */
export const LISTBOX_OPTION =
  ":is([role='listbox'] [role='option'], [data-automation-id='promptOption'], [data-automation-id='menuItem']):not([data-automation-id*='selectedItem']):not([aria-label*='press delete to clear' i])";

/**
 * Open a Workday dropdown button and return its visible options. A click sometimes
 * doesn't open it (overlays, re-renders), so fall back to the keyboard.
 */
export async function openListbox(page: Page, btn: Locator): Promise<Locator> {
  const opts = page.locator(LISTBOX_OPTION).filter({ visible: true });
  await btn.scrollIntoViewIfNeeded().catch(() => {});
  await safeClick(btn);
  for (const key of ["", "Enter", "ArrowDown", " "]) {
    if (key) {
      await btn.focus().catch(() => {});
      await page.keyboard.press(key).catch(() => {});
    }
    if (await opts.first().waitFor({ state: "visible", timeout: key ? 1500 : 2000 }).then(() => true, () => false)) return opts;
  }
  throw new Error("dropdown didn't open");
}

async function errorsOnPage(page: Page): Promise<string> {
  const texts = await page
    .locator(`${id("errorMessage")}:visible, [role='alert']:visible, ${id("errorBanner")}:visible`)
    .allInnerTexts()
    .catch(() => [] as string[]);
  return texts.join(" | ").trim();
}

async function hasCaptcha(page: Page) {
  return (
    (await page
      .locator("iframe[src*='recaptcha'], iframe[src*='hcaptcha'], iframe[src*='challenges.cloudflare']")
      .filter({ visible: true })
      .count()) > 0
  );
}

/**
 * We're inside the application wizard (past the account step). Workday's markup varies
 * between versions (BiblioCommons' site has no "progressBar"), so accept any of several
 * signals, as long as no account form is showing.
 */
async function inApplication(page: Page) {
  if (await visible(page, id("createAccountSubmitButton"))) return false;
  if (await visible(page, id("signInSubmitButton"))) return false;
  if (await visible(page, id("email"))) return false; // some account form still open
  // The application pages never ask for a password; the account pages always do.
  if ((await page.locator("input[type=password]").filter({ visible: true }).count()) > 0) return false;
  if (await page.getByRole("heading", { name: /^(create account|sign in)$/i }).first().isVisible().catch(() => false)) return false;
  // The progress bar appears ~1s before the account form renders, with step 1 active.
  const active = (await page.locator(id("progressBarActiveStep")).first().innerText({ timeout: 300 }).catch(() => "")).toLowerCase();
  if (/create account|sign in/.test(active)) return false;
  const signals = [
    id("bottom-navigation-next-button"),
    id("pageFooterNextButton"),
    "[data-automation-id^='legalNameSection']",
    "[data-automation-id^='addressSection']",
    id("file-upload-input-ref"),
  ];
  for (const s of signals) if (await visible(page, s)) return true;
  if (await page.getByRole("button", { name: /^(save and continue|next)$/i }).first().isVisible().catch(() => false)) return true;
  return page
    .getByRole("heading", { name: /my information|my experience|application questions|voluntary disclosures|self identify/i })
    .first()
    .isVisible()
    .catch(() => false);
}

/** Accept the cookie banner some Workday sites show (it covers the page). */
async function acceptCookies(page: Page) {
  const btn = page.locator(id("legalNoticeAcceptButton")).filter({ visible: true }).first();
  if (await btn.count().catch(() => 0)) {
    await safeClick(btn);
    await page.waitForTimeout(400);
  }
}

/** Wait until the page settles into one of the states we know. */
async function waitForState(page: Page, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await acceptCookies(page);
    // Some sites first ask how to sign in (Apple / Google / email): always email.
    const emailChoice = page.locator(id("SignInWithEmailButton")).filter({ visible: true }).first();
    if (await emailChoice.count().catch(() => 0)) {
      await safeClick(emailChoice);
      await page.waitForTimeout(1000);
      continue;
    }
    if (await inApplication(page)) {
      // Must still hold a moment later (pages render in stages).
      await page.waitForTimeout(1500);
      if (await inApplication(page)) return "application" as const;
      continue;
    }
    if (await visible(page, id("createAccountSubmitButton"))) return "create" as const;
    if (await visible(page, id("signInSubmitButton"))) return "signin" as const;
    if (await hasCaptcha(page)) return "captcha" as const;
    const body = (await page.locator("body").innerText().catch(() => "")).slice(0, 4000);
    if (VERIFY_TEXT.test(body)) return "verify" as const;
    await page.waitForTimeout(700);
  }
  return "unknown" as const;
}

/**
 * Click a Workday button. Workday covers its buttons with an invisible
 * `data-automation-id="click_filter"` overlay that receives the click, so click that
 * when present.
 */
async function clickWd(page: Page, automationId: string) {
  const btn = page.locator(id(automationId)).filter({ visible: true }).first();
  const overlay = btn.locator("xpath=..").locator(id("click_filter"));
  if (await overlay.count()) await overlay.first().click();
  else await btn.click();
}

/**
 * After clicking a form's submit button, wait for Workday to respond: the form goes away,
 * an error appears, or a captcha shows. Without this, the still-visible form is mistaken
 * for "nothing happened".
 */
async function waitForSubmit(page: Page, buttonId: string, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  await page.waitForTimeout(800);
  while (Date.now() < deadline) {
    if (!(await visible(page, id(buttonId)))) return;
    if (await errorsOnPage(page)) return;
    if (await hasCaptcha(page)) return;
    await page.waitForTimeout(500);
  }
}

async function fillText(page: Page, automationId: string, value: string) {
  const el = page.locator(`input${id(automationId)}`).filter({ visible: true }).first();
  await el.click();
  await el.fill("");
  await el.pressSequentially(value, { delay: 25 }); // Workday validates on key events
}

async function signIn(page: Page, login: WorkdayLogin): Promise<"ok" | "bad_login" | "verify" | "captcha" | "unknown"> {
  await fillText(page, "email", login.email);
  await fillText(page, "password", login.password);
  await clickWd(page, "signInSubmitButton");
  await waitForSubmit(page, "signInSubmitButton");
  const state = await waitForState(page);
  if (state === "application") return "ok";
  if (state === "verify") return "verify";
  if (state === "captcha") return "captcha";
  const err = await errorsOnPage(page);
  const body = (await page.locator("body").innerText().catch(() => "")).slice(0, 4000);
  if (VERIFY_TEXT.test(err) || (state === "signin" && VERIFY_TEXT.test(body))) return "verify";
  if (BAD_LOGIN_TEXT.test(err) || state === "signin") return "bad_login";
  return "unknown";
}

/**
 * From the job posting to the first application page.
 * @param knownAccount true if AutoApply already created / used an account on this site.
 */
export async function openWorkdayApplication(
  page: Page,
  url: string,
  login: WorkdayLogin,
  knownAccount: boolean,
  step: (s: string) => void = () => {},
  retried = false,
  verifier?: Verifier,
  onPosting?: (p: WorkdayPostingText) => Promise<void>,
): Promise<WorkdayResult> {
  const startedAt = new Date();
  step("Opening the Workday posting");
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  await acceptCookies(page);
  if (onPosting) {
    const posting = await readPostingText(page);
    if (posting) await onPosting(posting).catch((err) => log.error("saving posting details failed", err));
  }

  // Job page -> "Apply" (or "Continue Application" when you're signed in and started
  // before) -> "Apply Manually" (only offered on a fresh start).
  const startBtn = page
    .locator(`${id("adventureButton")}, ${id("continueButton")}`)
    .or(page.getByRole("button", { name: /^(apply|continue application|continue applying)$/i }))
    .or(page.getByRole("link", { name: /^(apply|continue application|continue applying)$/i }))
    .filter({ visible: true })
    .first();
  if (await startBtn.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false)) {
    log.info(`workday start button: "${(await startBtn.innerText().catch(() => "")).trim()}"`);
    await startBtn.click();
    if (await visible(page, id("applyManually"), 8000)) await page.locator(id("applyManually")).first().click();
  }

  let state = await waitForState(page);
  let createdAccount = false;

  if (state === "signin" && !knownAccount) {
    // First time on this site and it opened on Sign In: go to Create Account.
    const link = page.locator(id("createAccountLink")).filter({ visible: true }).first();
    if (await link.count()) {
      await safeClick(link);
      state = await waitForState(page, 10_000);
    }
  }

  if (state === "create" && knownAccount) {
    // We've used this site before: go to sign-in instead of creating another account.
    await clickWd(page, "signInLink").catch(() => {});
    state = await waitForState(page, 10_000);
  }

  if (state === "create") {
    step("Creating your Workday account");
    await fillText(page, "email", login.email);
    await fillText(page, "password", login.password);
    await fillText(page, "verifyPassword", login.password);
    // Some companies require ticking an "I agree" box on account creation (the user opted in to this).
    for (const cb of await page.locator(`input[type=checkbox]${id("createAccountCheckbox")}, form input[type=checkbox]`).filter({ visible: true }).all()) {
      if (!(await cb.isChecked().catch(() => true))) await cb.check({ force: true }).catch(() => {});
    }
    // NOTE: never touch the hidden "beecatcher" field: it's a honeypot that flags bots.
    await clickWd(page, "createAccountSubmitButton");
    await waitForSubmit(page, "createAccountSubmitButton");
    const after = await waitForState(page);
    const err = await errorsOnPage(page);
    log.info(`workday create-account -> ${after}${err ? ` (${err.slice(0, 120)})` : ""}`);
    if (after === "captcha") return { stage: "needs_user", reason: "Workday showed a captcha while creating the account." };
    if (after === "verify" && verifier) {
      const v = await verifyByEmail(page, verifier, startedAt, step);
      // Verified: start over as a known account (signs in). No second verification round.
      if (v === "verified") return openWorkdayApplication(page, url, login, true, step, true);
      return { stage: "needs_user", accountCreated: true, reason: v };
    }
    if (after === "verify") {
      return {
        stage: "needs_user",
        accountCreated: true,
        reason: `Workday sent a verification email. Click the link in your inbox, then sign in here with your Workday password. ${NO_GMAIL}`,
      };
    }
    if (EXISTS_TEXT.test(err)) {
      // An account already exists for this email: sign in instead.
      await clickWd(page, "signInLink").catch(() => {});
      state = await waitForState(page, 10_000);
    } else if (after === "application") {
      return { stage: "application", createdAccount: true };
    } else if (after === "signin") {
      createdAccount = true; // Workday shows the sign-in page right after creating the account
      state = "signin";
    } else {
      return { stage: "needs_user", reason: err ? `Workday said: ${err}` : "Workday didn't confirm the new account. Please check the tab." };
    }
  }

  if (state === "signin") {
    step("Signing in to Workday");
    const r = await signIn(page, login);
    if (r === "ok") return { stage: "application", createdAccount };
    if (r === "verify" && verifier) {
      // Created earlier (maybe in a previous run) and never verified: the email may be a few days old.
      const v = await verifyByEmail(page, verifier, new Date(Date.now() - 3 * 24 * 3600_000), step);
      if (v === "verified") return openWorkdayApplication(page, url, login, true, step, true);
      return { stage: "needs_user", accountCreated: createdAccount, reason: v };
    }
    if (r === "verify") return { stage: "needs_user", accountCreated: createdAccount, reason: `Workday wants you to verify your email before signing in. Click the link in your inbox, then sign in here. ${NO_GMAIL}` };
    if (r === "captcha") return { stage: "needs_user", reason: "Workday showed a captcha at sign-in. Solve it and sign in here." };
    if (r === "bad_login" && !createdAccount && !retried) {
      // Maybe there's no account here yet (a stale record said there was): start over and
      // create it. If one really exists, creating says so and we end up back at sign-in.
      log.info("workday: sign-in failed, trying Create Account instead");
      return openWorkdayApplication(page, url, login, false, step, true, verifier);
    }
    if (r === "bad_login") {
      return {
        stage: "needs_user",
        reason:
          "Workday didn't accept your saved password on this company's site. You may have created this account before with a different password. Sign in here, or use “Forgot your password?”.",
      };
    }
    return { stage: "needs_user", reason: `Sign-in didn't complete. ${await errorsOnPage(page)}`.trim() };
  }

  if (state === "application") return { stage: "application", createdAccount };
  if (state === "captcha") return { stage: "needs_user", reason: "Workday showed a captcha." };
  if (state === "verify") return { stage: "needs_user", reason: "Workday wants you to verify your email first." };
  return { stage: "needs_user", reason: "This Workday site works differently from what AutoApply expects. Please continue in the tab." };
}

/**
 * Record the structure of each Workday application page the user goes through (field
 * labels, automation ids, input types and the options shown), never the values typed.
 * Saved locally to ~/.autoapply/workday-pages/<host>/ so the page-by-page autofill can be
 * built against real pages. Stops when `stop()` returns true.
 */
export async function recordWorkdayPages(page: Page, host: string, stop: () => boolean) {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { homedir } = await import("node:os");
  const path = await import("node:path");
  const dir = path.join(homedir(), ".autoapply", "workday-pages", host);
  await mkdir(dir, { recursive: true });
  const seen = new Map<string, string>();
  while (!stop() && !page.isClosed()) {
    try {
      const snap = await page.evaluate(() => {
        // eslint-disable-next-line no-var
        var vis = function (el: Element) {
          const r = (el as HTMLElement).getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const heading =
          document.querySelector("[data-automation-id='progressBarActiveStep']")?.textContent?.trim() ||
          [...document.querySelectorAll("h2, h3")].find(vis)?.textContent?.trim() ||
          document.title;
        // eslint-disable-next-line no-var
        var labelFor = function (el: Element) {
          const idAttr = el.getAttribute("id");
          const lab = idAttr ? document.querySelector(`label[for="${CSS.escape(idAttr)}"]`) : null;
          const fs = el.closest("fieldset")?.querySelector("legend");
          return (
            lab?.textContent?.trim() ||
            el.getAttribute("aria-label") ||
            fs?.textContent?.trim() ||
            el.closest("[data-automation-id^='formField']")?.querySelector("label, legend")?.textContent?.trim() ||
            ""
          ).slice(0, 300);
        };
        const fields = [...document.querySelectorAll("input, textarea, select, button[aria-haspopup], [role='combobox'], [role='spinbutton']")]
          .filter((el) => vis(el) || (el as HTMLInputElement).type === "file")
          .filter((el) => (el as HTMLInputElement).type !== "password")
          .map((el) => ({
            tag: el.tagName.toLowerCase(),
            type: el.getAttribute("type"),
            role: el.getAttribute("role"),
            automationId: el.getAttribute("data-automation-id"),
            formField: el.closest("[data-automation-id^='formField']")?.getAttribute("data-automation-id") ?? null,
            name: el.getAttribute("name"),
            label: labelFor(el),
            required: el.getAttribute("aria-required") === "true" || (el as HTMLInputElement).required,
            haspopup: el.getAttribute("aria-haspopup"),
            // Button-dropdowns show the current choice as their text; record only whether one is chosen.
            buttonText: el.tagName === "BUTTON" ? ((el.textContent ?? "").trim() === "Select One" ? "Select One" : "(chosen)") : undefined,
          }));
        const options = [...document.querySelectorAll("[role='listbox'] [role='option'], [data-automation-id='promptOption']")]
          .filter(vis)
          .slice(0, 80)
          .map((o) => (o.textContent ?? "").trim().slice(0, 120));
        const buttons = [...document.querySelectorAll("button[data-automation-id]")]
          .filter(vis)
          .map((b) => ({ automationId: b.getAttribute("data-automation-id"), text: (b.textContent ?? "").trim().slice(0, 60) }));
        return { heading, url: location.pathname, fields, openOptions: options, buttons };
      });
      const key = snap.heading || snap.url;
      const json = JSON.stringify(snap, null, 2);
      if (seen.get(key) !== json) {
        seen.set(key, json);
        const file = `${String([...seen.keys()].indexOf(key) + 1).padStart(2, "0")}-${key.replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}.json`;
        await writeFile(path.join(dir, file), json);
      }
    } catch {
      /* page navigating */
    }
    await page.waitForTimeout(3000).catch(() => {});
  }
}

/**
 * Workday's own dropdowns are buttons (`aria-haspopup="listbox"`) that open a list of
 * options, which the generic filler can't operate. Fill the standard ones from the
 * profile, fix the phone number when Workday asks for the country code separately, and
 * return the formField ids that are now filled (so they aren't outlined as missing).
 */
export async function fillWorkdayStandardFields(page: Page, profile: Profile, answers: Answer[]): Promise<string[]> {
  const filled: string[] = [];
  const savedAnswer = (re: RegExp) => answers.find((a) => re.test(a.question) && a.answer.trim())?.answer.trim();
  const region = profile.region ? (REGIONS[profile.region.toLowerCase()] ?? profile.region) : "";
  const exact = (s: string) => new RegExp(`^\\s*${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");

  // name attribute of the button -> option patterns to try in order
  const wanted: Record<string, RegExp[]> = {
    countryRegion: region ? [exact(region)] : [],
    phoneType: [/^mobile$/i, /mobile|cell/i],
    source: [
      ...(savedAnswer(/how did you (hear|find|learn)/i) ? [exact(savedAnswer(/how did you (hear|find|learn)/i)!)] : []),
      /job board|job site|job posting (site|board)|online job/i,
      /^internet$|online|website/i,
    ],
  };

  for (const [name, patterns] of Object.entries(wanted)) {
    if (!patterns.length) continue;
    const btn = page.locator(`[data-automation-id="formField-${name}"] button[aria-haspopup="listbox"]`).filter({ visible: true }).first();
    if (!(await btn.count())) continue;
    if (!/^\s*select one\s*$/i.test(await btn.innerText().catch(() => ""))) {
      filled.push(`formField-${name}`); // already chosen
      continue;
    }
    if (await pickFromListbox(page, btn, patterns)) filled.push(`formField-${name}`);
  }

  // Phone: with a separate "Country Phone Code", the number must not include the +1.
  const code = page.locator(id("formField-countryPhoneCode"));
  if (await code.count()) {
    if (await code.locator(`${id("selectedItem")}, [data-automation-id*="selected"]`).count().catch(() => 0)) filled.push("formField-countryPhoneCode");
    const digits = (profile.phone ?? "").replace(/\D/g, "");
    const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
    const phone = page.locator(`${id("formField-phoneNumber")} input`).first();
    if (national && (await phone.count()) && (await phone.inputValue().catch(() => "")).replace(/\D/g, "") !== national) {
      await phone.fill(national).catch(() => {});
      await phone.blur().catch(() => {});
    }
  }
  // Undo the phone number landing in "Phone Extension" (older prefill did that).
  const ext = page.locator(`${id("formField-extension")} input`).first();
  if ((await ext.count()) && (await ext.inputValue().catch(() => "")).replace(/\D/g, "").length >= 7) await ext.fill("").catch(() => {});
  return filled;
}

/** Open a Workday listbox button and click the first option matching one of the patterns. */
async function pickFromListbox(page: Page, btn: import("playwright").Locator, patterns: RegExp[]): Promise<boolean> {
  try {
    const opts = await openListbox(page, btn);
    const texts = (await opts.allInnerTexts()).map((t) => t.trim());
    for (const re of patterns) {
      const i = texts.findIndex((t) => re.test(t));
      if (i < 0) continue;
      await safeClick(opts.nth(i));
      await page.waitForTimeout(400);
      const now = await btn.innerText().catch(() => "");
      if (!/^\s*select one\s*$/i.test(now)) return true;
    }
    log.info(`workday dropdown: no option matched (${texts.slice(0, 12).join(" / ")})`);
    await page.keyboard.press("Escape").catch(() => {});
  } catch (err) {
    log.warn("workday dropdown failed", err);
    await page.keyboard.press("Escape").catch(() => {});
  }
  return false;
}

/**
 * Required Workday questions that are still empty, marked with data-aa-id so the handoff
 * banner can outline them. A question counts as answered if any visible text box has a
 * value, its dropdown button shows a choice, it has a selected pill, or a radio/checkbox
 * in it is checked.
 */
export async function workdayMissingRequired(page: Page): Promise<string[]> {
  await page.waitForTimeout(500);
  return page.evaluate(() => {
    const out: string[] = [];
    const groups = document.querySelectorAll("[data-automation-id^='formField-']");
    let k = 0;
    for (const g of groups) {
      if (!(g as HTMLElement).offsetParent) continue; // hidden
      if (g.parentElement?.closest("[data-automation-id^='formField-']")) continue; // nested
      const label = g.querySelector("label, legend")?.textContent ?? "";
      const required = /\*/.test(label) || !!g.querySelector("[aria-required='true'], [required]");
      if (!required && !g.hasAttribute("data-aa-bad")) continue; // a date AutoApply got wrong is outlined even if optional
      const textFilled = [...g.querySelectorAll("input[type=text], input:not([type]), input[type=email], input[type=tel], input[type=number], textarea")].some(
        (i) => (i as HTMLElement).offsetParent && (i as HTMLInputElement).value.trim() !== "",
      );
      const buttonChosen = [...g.querySelectorAll("button[aria-haspopup='listbox']")].some((b) => !/^\s*select one\s*$/i.test(b.textContent ?? ""));
      const pill = !!g.querySelector("[data-automation-id*='selectedItem'], [data-automation-id*='Pill'], [data-automation-id*='pill'], [aria-label*='press delete to clear' i], [aria-label*='selected' i]");
      const checked = !!g.querySelector("input[type=radio]:checked, input[type=checkbox]:checked, [aria-checked='true']");
      const file =
        !!g.querySelector("[data-automation-id*='file-upload-item'], [data-automation-id='fileName']") ||
        (!!g.querySelector("input[type=file]") && /\.(pdf|docx?|txt|rtf|odt)\b/i.test(g.textContent ?? ""));
      const bad = g.hasAttribute("data-aa-bad") || !!g.querySelector("[data-aa-bad]");
      if (!bad && (textFilled || buttonChosen || pill || checked || file)) continue;
      const aa = `wd-req-${k++}`;
      g.setAttribute("data-aa-id", aa);
      out.push(aa);
    }
    return out;
  });
}
