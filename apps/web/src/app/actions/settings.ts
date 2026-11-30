"use server";

import { revalidatePath } from "next/cache";
import {
  and,
  answersSchema,
  automationSchema,
  siteCredentials,
  eq,
  getDb,
  preferences,
  preferencesSchema,
  profileSchema,
  profiles,
  type Answer,
  type Automation,
  type Preferences,
  type Profile,
  targetCompanySchema,
  type AtsSource,
} from "@autoapply/db";
import { BoardNotFoundError, fetchBoard } from "@autoapply/db/ats";
import { decryptSecret, encryptSecret, workdayPasswordProblems } from "@autoapply/db/crypto";
import { testGmailLogin } from "@autoapply/db/gmail";
import { requireUser } from "@/lib/auth";
import { enqueueDiscovery } from "@/lib/queue";
import { extractResumeText, RESUME_MAX_BYTES, RESUME_TYPES } from "@/lib/resume";

export type ActionResult = { ok: true; message?: string } | { ok: false; error: string };

function firstIssue(err: { issues: { path: PropertyKey[]; message: string }[] }) {
  const issue = err.issues[0];
  return issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "Invalid input";
}

export async function saveProfile(input: { profile: Profile; answers: Answer[] }): Promise<ActionResult> {
  const user = await requireUser();
  const profile = profileSchema.safeParse(input.profile);
  if (!profile.success) return { ok: false, error: firstIssue(profile.error) };
  const answers = answersSchema.safeParse(input.answers.filter((a) => a.question.trim()));
  if (!answers.success) return { ok: false, error: firstIssue(answers.error) };

  await getDb()
    .update(profiles)
    .set({ data: profile.data, answers: answers.data })
    .where(eq(profiles.userId, user.id));
  revalidatePath("/dashboard/profile");
  return { ok: true, message: "Profile saved" };
}

export async function uploadResume(formData: FormData): Promise<ActionResult> {
  const user = await requireUser();
  const file = formData.get("resume");
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: "Choose a file to upload." };
  if (file.size > RESUME_MAX_BYTES) return { ok: false, error: "Resume must be 5 MB or smaller." };
  if (!RESUME_TYPES[file.type]) return { ok: false, error: "Upload a PDF, DOCX or TXT file." };

  const buf = Buffer.from(await file.arrayBuffer());
  let text: string | null = null;
  try {
    text = await extractResumeText(buf, file.type);
  } catch (err) {
    console.error("resume text extraction failed", err);
  }

  await getDb()
    .update(profiles)
    .set({ resumeFileName: file.name, resumeMimeType: file.type, resumeData: buf, resumeText: text })
    .where(eq(profiles.userId, user.id));
  revalidatePath("/dashboard/profile");
  return {
    ok: true,
    message: text
      ? "Resume uploaded"
      : "Resume uploaded. Text couldn't be extracted, so fill in your summary so the AI knows your background.",
  };
}

export async function savePreferences(input: Preferences): Promise<ActionResult> {
  const user = await requireUser();
  const parsed = preferencesSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: firstIssue(parsed.error) };
  await getDb().update(preferences).set({ data: parsed.data }).where(eq(preferences.userId, user.id));
  revalidatePath("/dashboard/preferences");
  return { ok: true, message: "Preferences saved" };
}

export async function saveAutomation(input: Automation): Promise<ActionResult> {
  const user = await requireUser();
  const parsed = automationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: firstIssue(parsed.error) };
  await getDb().update(preferences).set({ automation: parsed.data }).where(eq(preferences.userId, user.id));
  revalidatePath("/dashboard/settings");
  return { ok: true, message: "Automation settings saved" };
}

export async function runDiscoveryNow(): Promise<ActionResult> {
  const user = await requireUser();
  const [prefs] = await getDb()
    .select({ data: preferences.data })
    .from(preferences)
    .where(eq(preferences.userId, user.id));
  if (!prefs?.data.targetCompanies?.length) {
    return { ok: false, error: "Add at least one target company on the Preferences tab first." };
  }
  try {
    await enqueueDiscovery(user.id);
  } catch (err) {
    console.error(err);
    return { ok: false, error: "Couldn't reach the job queue. Is the database running?" };
  }
  return { ok: true, message: "Job search started. New matches will appear on the Applications tab." };
}

/** Verify a company board exists and report how many open jobs it has. */
export async function checkBoard(source: AtsSource, slug: string): Promise<
  { ok: true; jobCount: number; companyName: string } | { ok: false; error: string }
> {
  await requireUser();
  const parsed = targetCompanySchema.safeParse({ source, slug });
  if (!parsed.success) return { ok: false, error: firstIssue(parsed.error) };
  try {
    const jobs = await fetchBoard(parsed.data.source, parsed.data.slug);
    return { ok: true, jobCount: jobs.length, companyName: jobs[0]?.companyName ?? "" };
  } catch (err) {
    if (err instanceof BoardNotFoundError) return { ok: false, error: `No ${source} board found for "${slug}".` };
    return { ok: false, error: "Couldn't reach the job board. Try again in a moment." };
  }
}

/**
 * Workday login used to create / sign in to each company's Workday account.
 * The password is encrypted before it's stored and is never sent back to the browser.
 */
export async function saveWorkdayCredentials(input: {
  enabled: boolean;
  email: string;
  password?: string; // omitted = keep the stored one
  acknowledged: boolean;
}): Promise<ActionResult> {
  const user = await requireUser();
  const email = input.email.trim();
  if (input.enabled && !input.acknowledged) return { ok: false, error: "Please confirm the checkbox to turn this on." };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: "Enter a valid email address." };
  const db = getDb();
  const [existing] = await db
    .select({ secretEnc: siteCredentials.secretEnc })
    .from(siteCredentials)
    .where(and(eq(siteCredentials.userId, user.id), eq(siteCredentials.provider, "workday")));
  let secretEnc = existing?.secretEnc;
  if (input.password) {
    const problems = workdayPasswordProblems(input.password);
    if (problems.length) return { ok: false, error: `Workday passwords need ${problems.join(", ")}.` };
    secretEnc = encryptSecret(input.password);
  }
  if (!secretEnc) return { ok: false, error: "Set a password first." };
  await db
    .insert(siteCredentials)
    .values({ userId: user.id, provider: "workday", enabled: input.enabled, username: email, secretEnc })
    .onConflictDoUpdate({
      target: [siteCredentials.userId, siteCredentials.provider],
      set: { enabled: input.enabled, username: email, secretEnc },
    });
  revalidatePath("/dashboard/profile");
  return { ok: true, message: input.enabled ? "Workday login saved and turned on" : "Workday login saved (turned off)" };
}

export async function deleteWorkdayCredentials(): Promise<ActionResult> {
  const user = await requireUser();
  await getDb()
    .delete(siteCredentials)
    .where(and(eq(siteCredentials.userId, user.id), eq(siteCredentials.provider, "workday")));
  revalidatePath("/dashboard/profile");
  return { ok: true, message: "Workday login deleted" };
}

/**
 * Gmail app password, used only to read Workday's account-verification emails.
 * Tested against Gmail before it's saved; stored encrypted; never sent back to the browser.
 */
export async function saveGmailCredentials(input: {
  enabled: boolean;
  email: string;
  appPassword?: string; // omitted = keep the stored one
  acknowledged: boolean;
}): Promise<ActionResult> {
  const user = await requireUser();
  const email = input.email.trim();
  if (input.enabled && !input.acknowledged) return { ok: false, error: "Please confirm the checkbox to turn this on." };
  if (!/^[^@\s]+@(gmail\.com|googlemail\.com)$/i.test(email)) return { ok: false, error: "Enter your Gmail address (…@gmail.com)." };
  const db = getDb();
  const [existing] = await db
    .select({ secretEnc: siteCredentials.secretEnc })
    .from(siteCredentials)
    .where(and(eq(siteCredentials.userId, user.id), eq(siteCredentials.provider, "gmail")));
  const pass = input.appPassword?.replace(/\s+/g, "");
  if (pass && !/^[a-z]{16}$/i.test(pass)) return { ok: false, error: "A Gmail app password is 16 letters (spaces are fine)." };
  const plain = pass || (existing?.secretEnc ? decryptSecret(existing.secretEnc) : null);
  if (!plain) return { ok: false, error: "Paste your app password first." };
  if (input.enabled) {
    const problem = await testGmailLogin({ email, appPassword: plain });
    if (problem) return { ok: false, error: problem };
  }
  const secretEnc = pass ? encryptSecret(pass) : existing!.secretEnc;
  await db
    .insert(siteCredentials)
    .values({ userId: user.id, provider: "gmail", enabled: input.enabled, username: email, secretEnc })
    .onConflictDoUpdate({
      target: [siteCredentials.userId, siteCredentials.provider],
      set: { enabled: input.enabled, username: email, secretEnc },
    });
  revalidatePath("/dashboard/profile");
  return { ok: true, message: input.enabled ? "Gmail connected: AutoApply will verify Workday accounts for you" : "Gmail login saved (turned off)" };
}

export async function deleteGmailCredentials(): Promise<ActionResult> {
  const user = await requireUser();
  await getDb()
    .delete(siteCredentials)
    .where(and(eq(siteCredentials.userId, user.id), eq(siteCredentials.provider, "gmail")));
  revalidatePath("/dashboard/profile");
  return { ok: true, message: "Gmail login deleted" };
}
