/**
 * Debug helper: run the form filler against any job URL without touching the queue.
 *   pnpm --filter @autoapply/worker apply-once <user-email> <job-application-url>
 * Always dry-run (never submits), saves a screenshot to apps/worker/artifacts/.
 */
import { mkdir, writeFile } from "node:fs/promises";
import {
  eq,
  getDb,
  preferences,
  profiles,
  readAutomation,
  readPreferences,
  readProfile,
  sql,
  users,
  type Job,
} from "@autoapply/db";
import { log } from "../log";

process.env.SUBMIT_APPLICATIONS = "false";

const [email, url] = process.argv.slice(2);
if (!email || !url) {
  console.error("usage: apply-once <user-email> <job-application-url>");
  process.exit(1);
}

// Imported after forcing dry-run so the module reads the overridden env var.
const { applyToJob, closeBrowser } = await import("../applier");

const db = getDb();
const [user] = await db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = lower(${email})`);
if (!user) throw new Error(`no user ${email}`);

const [p] = await db.select().from(profiles).where(eq(profiles.userId, user.id));
const [pr] = await db.select().from(preferences).where(eq(preferences.userId, user.id));
if (!p?.resumeData || !p.resumeFileName) throw new Error("user has no resume uploaded");

const fakeJob = {
  companyName: new URL(url).hostname,
  title: "(manual test)",
  location: "",
  department: null,
  compensation: null,
  descriptionText: "",
  applyUrl: url,
} as unknown as Job;

const outcome = await applyToJob({
  job: fakeJob,
  candidate: {
    profile: readProfile(p.data),
    answers: p.answers,
    resumeText: p.resumeText,
    preferences: readPreferences(pr?.data),
  },
  resume: { fileName: p.resumeFileName, mimeType: p.resumeMimeType ?? "application/pdf", data: p.resumeData },
  wantCoverLetter: readAutomation(pr?.automation).generateCoverLetters,
  submit: false, // debug helper never submits
});

await mkdir(new URL("../../artifacts/", import.meta.url), { recursive: true });
if (outcome.screenshot) {
  const out = new URL(`../../artifacts/apply-once-${Date.now()}.png`, import.meta.url);
  await writeFile(out, outcome.screenshot);
  log.info(`screenshot: ${out.pathname}`);
}
console.log(JSON.stringify({ ...outcome, screenshot: undefined }, null, 2));
await closeBrowser();
process.exit(0);
