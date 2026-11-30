import type { PgBoss } from "pg-boss";
import {
  and,
  applications,
  count,
  eq,
  getDb,
  gte,
  isNull,
  jobs,
  lt,
  or,
  preferences,
  profiles,
  QUEUES,
  QUEUE_EXPIRY_DAYS,
  siteAccounts,
  siteCredentials,
  desc,
  readAutomation,
  readPreferences,
  readProfile,
  sql,
  answersSchema,
  parsePay,
  formatPay,
  payCurrency,
  type AtsSource,
  type Job,
} from "@autoapply/db";
import type { NormalizedJob } from "@autoapply/db/ats";
import { applyToJob, collectFieldsInPage, newHeadedPage, readActualForFields, fillFieldsDirect, SUBMIT_ENABLED, waitForUser } from "./applier";
import { decryptSecret } from "@autoapply/db/crypto";
import { driveWorkdayWizard, setBanner } from "./workday-wizard";
import { findWorkdayVerification } from "@autoapply/db/gmail";
import { type Verifier, isWorkdayUrl, openWorkdayApplication, recordWorkdayPages, workdayHost } from "./workday";
import { prefill } from "./prefill";
import { notifyCaptchaWaiting } from "./notify";
import { prefilter } from "./filters";
import { scoreJob, type CandidateContext } from "./llm";
import { log } from "./log";
import { directoryBoards, fetchBoards } from "./sources/boards";
import { externalCommunityJobs } from "./sources/community";
import { githubSummary } from "./sources/github";

async function loadCandidate(userId: string) {
  const db = getDb();
  const [row] = await db
    .select({
      profile: profiles.data,
      answers: profiles.answers,
      resumeText: profiles.resumeText,
      resumeFileName: profiles.resumeFileName,
      resumeMimeType: profiles.resumeMimeType,
      resumeData: profiles.resumeData,
      prefs: preferences.data,
      automation: preferences.automation,
    })
    .from(profiles)
    .innerJoin(preferences, eq(preferences.userId, profiles.userId))
    .where(eq(profiles.userId, userId));
  if (!row) return null;
  const profile = readProfile(row.profile);
  const candidate: CandidateContext = {
    profile,
    answers: answersSchema.parse(row.answers ?? []),
    resumeText: row.resumeText,
    preferences: readPreferences(row.prefs),
    githubSummary: profile.githubUrl ? await githubSummary(profile.githubUrl) : null,
  };
  return {
    candidate,
    automation: readAutomation(row.automation),
    resume:
      row.resumeData && row.resumeFileName
        ? { fileName: row.resumeFileName, mimeType: row.resumeMimeType ?? "application/pdf", data: row.resumeData }
        : null,
  };
}

// ---------------------------------------------------------------------------
// discover-all: cron tick that fans out to users whose search is due
// ---------------------------------------------------------------------------
export async function discoverAll(boss: PgBoss) {
  const db = getDb();
  const due = await db
    .select({ userId: preferences.userId })
    .from(preferences)
    .where(
      and(
        sql`(${preferences.automation} ->> 'enabled')::boolean = true`,
        or(
          isNull(preferences.lastDiscoveryAt),
          lt(
            preferences.lastDiscoveryAt,
            sql`now() - make_interval(hours => coalesce((${preferences.automation} ->> 'discoveryIntervalHours')::int, 24))`,
          ),
        ),
      ),
    );
  for (const { userId } of due) {
    await boss.send(QUEUES.discoverUser, { userId, requestedAt: Date.now() }, { singletonKey: userId });
  }
  if (due.length) log.info(`queued discovery for ${due.length} user(s)`);
}

/**
 * Interleave postings company by company (newest first within each company), so the
 * per-run cap is shared fairly. Otherwise one company that lists the same internship
 * in 30 locations would use up the whole run.
 */
function roundRobinByCompany(jobs: NormalizedJob[]): NormalizedJob[] {
  const byCompany = new Map<string, NormalizedJob[]>();
  for (const j of jobs) {
    const key = `${j.source}:${j.companySlug}`;
    byCompany.set(key, [...(byCompany.get(key) ?? []), j]);
  }
  const queues = [...byCompany.values()];
  const out: NormalizedJob[] = [];
  for (let i = 0; out.length < jobs.length; i++) {
    for (const q of queues) if (q[i]) out.push(q[i]!);
  }
  return out;
}

// ---------------------------------------------------------------------------
// discover-user: fetch boards, pre-filter, create application rows, queue scoring
// ---------------------------------------------------------------------------
export async function discoverUser(boss: PgBoss, userId: string, requestedAt?: number) {
  const db = getDb();
  // Skip duplicate requests (e.g. "Search now" clicked twice): a search already ran since this was queued.
  if (requestedAt) {
    const [p] = await db.select({ last: preferences.lastDiscoveryAt }).from(preferences).where(eq(preferences.userId, userId));
    if (p?.last && p.last.getTime() > requestedAt) {
      log.info(`discovery user=${userId}: skipped, a search already ran after this request`);
      return;
    }
  }
  const ctx = await loadCandidate(userId);
  if (!ctx) return;
  try {
    await runDiscovery(boss, userId, ctx);
  } finally {
    await db.update(preferences).set({ searchProgress: null }).where(eq(preferences.userId, userId));
  }
}

async function runDiscovery(boss: PgBoss, userId: string, ctx: NonNullable<Awaited<ReturnType<typeof loadCandidate>>>) {
  const db = getDb();
  const prefs = ctx.candidate.preferences;
  const startedAt = new Date().toISOString();
  let lastWrite = 0;
  const report = (phase: "boards" | "saving", done: number, total: number, force = false) => {
    if (!force && Date.now() - lastWrite < 700) return; // throttle DB writes
    lastWrite = Date.now();
    void db
      .update(preferences)
      .set({ searchProgress: { phase, done, total, startedAt } })
      .where(eq(preferences.userId, userId))
      .catch(() => {});
  };

  // 1. Company boards: the user's own list plus (optionally) the shared directory.
  const boards = new Map<string, { source: AtsSource; slug: string; companyName?: string }>();
  for (const c of prefs.targetCompanies) boards.set(`${c.source}:${c.slug}`, { source: c.source, slug: c.slug, companyName: c.name || undefined });
  if (prefs.useDirectory) {
    for (const b of await directoryBoards()) if (!boards.has(`${b.source}:${b.slug}`)) boards.set(`${b.source}:${b.slug}`, b);
  }
  report("boards", 0, boards.size, true);
  const { jobs: boardJobs, failed } = await fetchBoards([...boards.values()], (d, t) => report("boards", d, t));

  // 2. Internships on systems AutoApply can't fill (Workday etc.), to apply to manually.
  let externalJobs: NormalizedJob[] = [];
  if (prefs.includeExternalListings) {
    externalJobs = await externalCommunityJobs().catch((err) => {
      log.warn("community feed unavailable", String(err));
      return [];
    });
  }
  const fetched = [...boardJobs, ...externalJobs];

  const passing = fetched
    .filter((j) => prefilter(j, prefs) === null)
    .sort((a, b) => (b.postedAt?.getTime() ?? 0) - (a.postedAt?.getTime() ?? 0));
  // The same role is often posted once per location; score it once.
  const seen = new Set<string>();
  const unique = passing.filter((j) => {
    const key = `${j.source}:${j.companySlug}:${j.title.toLowerCase().replace(/\s+/g, " ").trim()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const candidates = roundRobinByCompany(unique);

  let created = 0;
  const toSave = Math.min(candidates.length, ctx.automation.maxScoredPerSearch);
  report("saving", 0, toSave, true);
  for (const nj of candidates) {
    if (created >= ctx.automation.maxScoredPerSearch) break;
    // Show pay in the dashboard even when the board only mentions it in the description.
    const pay = parsePay(nj.compensation, nj.descriptionText);
    const compensation = pay ? formatPay(pay, payCurrency(pay, nj.location)) : nj.compensation;
    const [job] = await db
      .insert(jobs)
      .values({ ...nj, compensation })
      .onConflictDoUpdate({
        target: [jobs.source, jobs.companySlug, jobs.externalId],
        set: {
          title: nj.title,
          location: nj.location,
          descriptionText: nj.descriptionText,
          compensation,
          applyUrl: nj.applyUrl,
          url: nj.url,
          lastSeenAt: new Date(),
        },
      })
      .returning({ id: jobs.id });
    if (!job) continue;

    const [app] = await db
      .insert(applications)
      .values({ userId, jobId: job.id, status: "new" })
      .onConflictDoNothing()
      .returning({ id: applications.id });
    if (app) {
      created++;
      report("saving", created, toSave);
      await boss.send(QUEUES.score, { applicationId: app.id });
    }
  }

  await db.update(preferences).set({ lastDiscoveryAt: new Date() }).where(eq(preferences.userId, userId));
  log.info(
    `discovery user=${userId}: boards=${boards.size} (failed ${failed}) postings=${fetched.length} ` +
      `(external ${externalJobs.length}) passedFilters=${candidates.length} new=${created}`,
  );
}

// ---------------------------------------------------------------------------
// score: AI fit score -> skipped / pending_review / approved
// ---------------------------------------------------------------------------
async function loadApplication(applicationId: string) {
  const [row] = await getDb()
    .select({ app: applications, job: jobs })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(eq(applications.id, applicationId));
  return row ?? null;
}

export async function score(boss: PgBoss, applicationId: string) {
  const db = getDb();
  const row = await loadApplication(applicationId);
  if (!row || row.app.status !== "new") return;
  const ctx = await loadCandidate(row.app.userId);
  if (!ctx) return;

  const result = await scoreJob(ctx.candidate, row.job);
  const reasons = [
    result.summary,
    result.strengths.length ? `\nStrengths:\n${result.strengths.map((s) => `• ${s}`).join("\n")}` : "",
    result.concerns.length ? `\nConcerns:\n${result.concerns.map((s) => `• ${s}`).join("\n")}` : "",
  ].join("\n").trim();

  // "Apply automatically" doesn't depend on the scheduled-search switch: that switch only
  // controls whether searches run on a timer, not what happens to matches.
  const { minScore, mode } = ctx.automation;
  let status: "skipped" | "pending_review" | "queued" | "manual";
  let detail: string | null = null;
  if (result.dealbreaker) {
    status = "skipped";
    detail = "Skipped: the AI found a dealbreaker (see concerns).";
  } else if (result.score < minScore) {
    status = "skipped";
    detail = `Skipped: score ${result.score} is below your threshold of ${minScore}.`;
  } else if (row.job.source === "external") {
    status = "manual";
    detail = "Good match, but this application is on a site AutoApply can't fill yet. Use “Open application page” to apply.";
  } else if (mode === "auto") {
    // Ranked pool: the dispatcher gives today's slots to the highest scores first.
    status = "queued";
  } else {
    status = "pending_review";
  }

  await db
    .update(applications)
    .set({ status, score: result.score, scoreReasons: reasons, statusDetail: detail })
    .where(and(eq(applications.id, applicationId), eq(applications.status, "new")));

  // Once the whole batch is scored, hand out today's slots (best scores first).
  const [{ pending } = { pending: 0 }] = await db
    .select({ pending: count() })
    .from(applications)
    .where(and(eq(applications.userId, row.app.userId), eq(applications.status, "new")));
  if (pending === 0) await boss.send(QUEUES.dispatch, { userId: row.app.userId }, { singletonKey: row.app.userId });
}

// ---------------------------------------------------------------------------
// apply: fill the form with Playwright (and submit when enabled)
// ---------------------------------------------------------------------------
export async function apply(boss: PgBoss, applicationId: string) {
  const db = getDb();
  const row = await loadApplication(applicationId);
  if (!row || row.app.status !== "approved") return;
  const { app, job } = row;
  if (job.source === "external") {
    await db
      .update(applications)
      .set({ status: "manual", statusDetail: "AutoApply can't fill this site's forms yet. Use “Open application page” to apply." })
      .where(eq(applications.id, applicationId));
    return;
  }
  const ctx = await loadCandidate(app.userId);
  if (!ctx) return;

  if (!ctx.resume) {
    await db
      .update(applications)
      .set({ status: "needs_attention", statusDetail: "Upload a resume on the Profile tab, then retry." })
      .where(eq(applications.id, applicationId));
    return;
  }

  // Submit when the user clicked "Submit application" on a reviewed preview, or when
  // their automation is set to apply automatically. Otherwise stop at "ready to submit".
  const shouldSubmit = SUBMIT_ENABLED && (app.submitRequested || ctx.automation.mode === "auto");

  // (The daily limit is enforced by the dispatcher, which decides what reaches this point.)

  // Claim it (prevents double-processing if two workers race)
  const claimed = await db
    .update(applications)
    .set({ status: "applying", statusDetail: null, progress: 0, progressStep: "Starting", attempts: sql`${applications.attempts} + 1` })
    .where(and(eq(applications.id, applicationId), eq(applications.status, "approved")))
    .returning({ id: applications.id });
  if (!claimed.length) return;

  log.info(`applying: ${job.companyName} / ${job.title}`);
  const outcome = await applyToJob({
    job: job as Job,
    candidate: ctx.candidate,
    resume: ctx.resume,
    wantCoverLetter: ctx.automation.generateCoverLetters,
    submit: shouldSubmit,
    replay: app.submitRequested ? app.reviewedPlan : null,
    onProgress: (pct, step) =>
      void db.update(applications).set({ progress: pct, progressStep: step }).where(eq(applications.id, applicationId)).catch(() => {}),
  });

  const saved = await saveLearnedAnswers(app.userId, outcome.learnedAnswers);
  const savedNote = saved
    ? `${saved} new answer${saved === 1 ? "" : "s"} drafted by the AI ${saved === 1 ? "was" : "were"} saved to your profile for review.`
    : null;

  await db
    .update(applications)
    .set({
      status: outcome.status === "closed" ? "needs_attention" : outcome.status,
      statusDetail: [outcome.detail, savedNote].filter(Boolean).join("\n\n") || null,
      filledFields: outcome.filledFields,
      coverLetter: outcome.coverLetter,
      screenshot: outcome.screenshot,
      reviewedPlan: outcome.reviewedPlan ?? app.reviewedPlan,
      submitRequested: false,
      progress: null,
      progressStep: null,
      appliedAt: outcome.status === "applied" ? new Date() : null,
    })
    .where(eq(applications.id, applicationId));
  log.info(`apply result ${outcome.status}: ${job.companyName} / ${job.title}`);
  if (outcome.status === "captcha") notifyCaptchaWaiting();
}

const normQ = (q: string) => q.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Append AI-drafted answers to the profile (skipping questions it already has). Returns how many were added. */
async function saveLearnedAnswers(userId: string, learned: { question: string; answer: string }[]) {
  if (!learned.length) return 0;
  return getDb().transaction(async (tx) => {
    const [row] = await tx
      .select({ answers: profiles.answers })
      .from(profiles)
      .where(eq(profiles.userId, userId))
      .for("update");
    const existing = answersSchema.parse(row?.answers ?? []);
    const known = new Set(existing.map((a) => normQ(a.question)));
    const additions = learned
      .filter((l) => {
        const k = normQ(l.question);
        if (known.has(k)) return false;
        known.add(k);
        return true;
      })
      .map((l) => ({ ...l, source: "ai" as const, needsReview: true }));
    const room = Math.max(0, 500 - existing.length);
    const toAdd = additions.slice(0, room);
    if (!toAdd.length) return 0;
    await tx.update(profiles).set({ answers: [...existing, ...toAdd] }).where(eq(profiles.userId, userId));
    return toAdd.length;
  });
}

/**
 * Re-queue scoring for matches left unscored: a worker restart mid-scoring leaves the
 * queue job "active" until it times out (15 min), and the match stays "new" forever.
 * On startup nothing can still be scoring, so every "new" match is re-queued; later
 * sweeps only take ones that have waited 20+ minutes.
 */
export async function requeueUnscored(boss: PgBoss, onStartup = false) {
  const rows = await getDb()
    .select({ id: applications.id })
    .from(applications)
    .where(
      onStartup
        ? eq(applications.status, "new")
        : and(eq(applications.status, "new"), lt(applications.updatedAt, sql`now() - interval '20 minutes'`)),
    );
  for (const r of rows) await boss.send(QUEUES.score, { applicationId: r.id }, { singletonKey: `score:${r.id}` });
  if (rows.length) log.info(`re-queued ${rows.length} unscored match(es)`);
}

/** If the worker crashed mid-apply, don't leave rows stuck in "applying". */
export async function recoverStuck(onStartup = false) {
  // On startup nothing can still be running (one worker), so every "applying" row is stale.
  const stale = onStartup
    ? eq(applications.status, "applying")
    : and(eq(applications.status, "applying"), lt(applications.updatedAt, sql`now() - interval '30 minutes'`));
  const rows = await getDb()
    .select({ id: applications.id, applyUrl: jobs.applyUrl })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(stale);
  for (const r of rows) {
    // Workday saves progress in the employer's site: let the user pick it up from there.
    const workday = isWorkdayUrl(r.applyUrl);
    await getDb()
      .update(applications)
      .set({
        status: workday ? "manual" : "needs_attention",
        progressStep: null,
        statusDetail: workday
          ? "The worker restarted mid-application. Your progress is saved in the company's Workday: click “Open prefilled form” to continue."
          : "The worker restarted while applying. Check the job page, then retry.",
      })
      .where(eq(applications.id, r.id));
  }
  if (rows.length) log.warn(`recovered ${rows.length} stuck application(s)`);
}

// ---------------------------------------------------------------------------
// dispatch: best-first auto-apply. Gives today's free slots to the highest-scoring
// queued matches. Leftovers wait (competing with future matches) for up to
// QUEUE_EXPIRY_DAYS days.
// ---------------------------------------------------------------------------

/** Local midnight (the worker runs on the user's machine, so "today" is their day). */
function startOfLocalDay() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

export async function dispatch(boss: PgBoss, userId: string) {
  const db = getDb();
  const [prefRow] = await db.select({ automation: preferences.automation }).from(preferences).where(eq(preferences.userId, userId));
  if (!prefRow) return;
  const automation = readAutomation(prefRow.automation);

  // Switched back to "Ask me first": queued matches become ordinary matches to review.
  if (automation.mode !== "auto") {
    await db
      .update(applications)
      .set({ status: "pending_review", statusDetail: null })
      .where(and(eq(applications.userId, userId), eq(applications.status, "queued")));
    return;
  }

  // Expire matches that waited too long (internship postings fill up and close).
  const expired = await db
    .update(applications)
    .set({
      status: "skipped",
      statusDetail: `Expired: waited ${QUEUE_EXPIRY_DAYS} days in the queue without a free daily slot (higher-scoring matches went first).`,
    })
    .where(
      and(
        eq(applications.userId, userId),
        eq(applications.status, "queued"),
        lt(applications.createdAt, new Date(Date.now() - QUEUE_EXPIRY_DAYS * 86400_000)),
      ),
    )
    .returning({ id: applications.id });

  // Every automatic attempt today counts, whatever its outcome (each one uses Claude).
  const [{ used } = { used: 0 }] = await db
    .select({ used: count() })
    .from(applications)
    .where(and(eq(applications.userId, userId), gte(applications.dispatchedAt, startOfLocalDay())));
  const free = Math.max(0, automation.maxApplicationsPerDay - used);

  let sent = 0;
  if (free > 0) {
    const best = await db
      .select({ id: applications.id })
      .from(applications)
      .where(and(eq(applications.userId, userId), eq(applications.status, "queued")))
      .orderBy(desc(applications.score), desc(applications.createdAt))
      .limit(free);
    for (const { id } of best) {
      const [claimed] = await db
        .update(applications)
        .set({ status: "approved", dispatchedAt: new Date(), statusDetail: null })
        .where(and(eq(applications.id, id), eq(applications.status, "queued")))
        .returning({ id: applications.id });
      if (!claimed) continue;
      await boss.send(QUEUES.apply, { applicationId: id }, { singletonKey: id });
      sent++;
    }
  }
  if (sent || expired.length) {
    log.info(`dispatch user=${userId}: sent ${sent} (daily ${used + sent}/${automation.maxApplicationsPerDay}), expired ${expired.length}`);
  }
}

/** Cron: refresh slots for users with queued matches (new day, finished batches, mode changes). */
export async function dispatchAll(boss: PgBoss) {
  const db = getDb();
  const users = await db
    .selectDistinct({ userId: applications.userId })
    .from(applications)
    .where(eq(applications.status, "queued"));
  for (const { userId } of users) {
    // Don't dispatch from a half-scored batch, unless scoring looks stuck (>30 min).
    const [busy] = await db
      .select({ id: applications.id })
      .from(applications)
      .where(
        and(
          eq(applications.userId, userId),
          eq(applications.status, "new"),
          gte(applications.createdAt, new Date(Date.now() - 30 * 60_000)),
        ),
      )
      .limit(1);
    if (!busy) await boss.send(QUEUES.dispatch, { userId }, { singletonKey: userId });
  }
}

// ---------------------------------------------------------------------------
// handoff: open a visible browser window with the form filled in, for the user to
// finish. Runs on the machine where the worker runs (the user's Mac).
//   mode "captcha": form is complete; submit is clicked so the captcha appears.
//   mode "review":  "Open prefilled form": fields needing the user are outlined;
//                   the user submits. If they close the window instead, their
//                   edits are saved to the application.
// ---------------------------------------------------------------------------
const HANDOFF_FROM: Record<"captcha" | "review", string[]> = {
  captcha: ["captcha"],
  review: ["needs_attention", "dry_run", "captcha", "failed", "pending_review", "queued", "skipped", "dismissed"],
};

export async function handoff(applicationId: string, mode: "captcha" | "review" = "captcha") {
  const db = getDb();
  const row = await loadApplication(applicationId);
  if (!row) return;
  if (row.job.source === "external") {
    if (mode === "review" && isWorkdayUrl(row.job.applyUrl) && !["applying", "applied"].includes(row.app.status)) {
      await handoffWorkday(row.app, row.job);
    }
    return;
  }
  if (!HANDOFF_FROM[mode].includes(row.app.status)) return;
  const { app, job } = row;
  const ctx = await loadCandidate(app.userId);
  if (!ctx?.resume) {
    await db
      .update(applications)
      .set({ statusDetail: "Upload a resume on the Profile tab first." })
      .where(eq(applications.id, applicationId));
    return;
  }
  const previous = app.status;

  await db
    .update(applications)
    .set({ status: "applying", progress: 0, progressStep: "Opening a browser window" })
    .where(eq(applications.id, applicationId));

  const outcome = await applyToJob({
    job: job as Job,
    candidate: ctx.candidate,
    resume: ctx.resume,
    wantCoverLetter: ctx.automation.generateCoverLetters,
    submit: mode === "captcha",
    replay: app.reviewedPlan, // reviewed answers if any; otherwise filled fresh (one AI call)
    headed: true,
    interactive: (page, ictx) => waitForUser(page, ictx, mode),
    onProgress: (pct, step) =>
      void db.update(applications).set({ progress: pct, progressStep: step }).where(eq(applications.id, applicationId)).catch(() => {}),
  });

  let status: "applied" | "captcha" | "dry_run" | "needs_attention" | "failed";
  let detail: string | null;
  if (outcome.status === "applied") {
    status = "applied";
    detail = mode === "captcha" ? "Submitted after you solved the captcha." : "You submitted it in the browser window.";
  } else if (outcome.status === "failed") {
    status = "failed";
    detail = outcome.detail;
  } else if (mode === "captcha") {
    status = "captcha";
    detail = `${outcome.detail ?? "Not submitted yet."} Click “Finish in browser” to try again.`;
  } else if (outcome.stillMissing && outcome.stillMissing.length === 0) {
    // Closed without submitting, but everything required is now filled: one click away.
    status = "dry_run";
    detail = "You completed the form in the browser and your answers are saved. Click “Submit application” to send it, or “Open prefilled form” to check it again.";
  } else {
    status = previous === "dry_run" || previous === "captcha" ? previous : "needs_attention";
    const missing = outcome.stillMissing ?? [];
    detail = missing.length
      ? `Your answers so far are saved. Still needed:\n• ${missing.join("\n• ")}\n\nClick “Open prefilled form” to continue.`
      : `${outcome.detail ?? "Not submitted."} Click “Open prefilled form” to continue.`;
  }

  await db
    .update(applications)
    .set({
      status,
      statusDetail: detail,
      ...(outcome.screenshot ? { screenshot: outcome.screenshot } : {}),
      ...(outcome.filledFields.length ? { filledFields: outcome.filledFields } : {}),
      reviewedPlan: outcome.reviewedPlan?.fields.length ? outcome.reviewedPlan : app.reviewedPlan,
      appliedAt: status === "applied" ? new Date() : null,
      progress: null,
      progressStep: null,
    })
    .where(eq(applications.id, applicationId));
  log.info(`handoff (${mode}) result ${status}: ${job.companyName} / ${job.title}`);
}

// ---------------------------------------------------------------------------
// Workday (phase 1): create the per-company account or sign in with the user's saved
// Workday login, fill the first application page from the profile (no AI), then hand
// the tab to the user. Detects the final submission and marks the application applied.
// ---------------------------------------------------------------------------
async function workdayLogin(userId: string) {
  const [c] = await getDb()
    .select()
    .from(siteCredentials)
    .where(and(eq(siteCredentials.userId, userId), eq(siteCredentials.provider, "workday")));
  if (!c?.enabled) {
    log.info(`gmail: no ${c ? "enabled " : ""}Gmail app password saved, so email verification is manual`);
    return null;
  }
  return { email: c.username, password: decryptSecret(c.secretEnc) };
}

/** Reads Workday verification emails from the user's Gmail, if they connected it. */
async function gmailVerifier(userId: string, host: string): Promise<Verifier | null> {
  const [c] = await getDb()
    .select()
    .from(siteCredentials)
    .where(and(eq(siteCredentials.userId, userId), eq(siteCredentials.provider, "gmail")));
  if (!c?.enabled) {
    log.info(`gmail: no ${c ? "enabled " : ""}Gmail app password saved, so email verification is manual`);
    return null;
  }
  let appPassword: string;
  try {
    appPassword = decryptSecret(c.secretEnc);
  } catch (err) {
    log.error("couldn't decrypt the Gmail app password", err);
    return null;
  }
  let lastCount = -1;
  const seen = new Set<string>();
  return (since) =>
    findWorkdayVerification({ email: c.username, appPassword }, since, host, (n) => {
      if (n !== lastCount) log.info(`gmail: ${n} Workday email(s) since ${since.toISOString().slice(0, 16)}`);
      lastCount = n;
    }, (msg) => {
      if (!seen.has(msg)) log.info(`gmail: ${msg}`);
      seen.add(msg);
    });
}

async function handoffWorkday(app: { id: string; userId: string; status: string }, job: Job) {
  const db = getDb();
  const ctx = await loadCandidate(app.userId);
  if (!ctx) return;
  const setRow = (v: Partial<typeof applications.$inferInsert>) =>
    db.update(applications).set(v).where(eq(applications.id, app.id)).catch(() => {});

  let login: { email: string; password: string } | null = null;
  try {
    login = await workdayLogin(app.userId);
  } catch (err) {
    log.error("couldn't decrypt the Workday password", err);
  }
  if (!login) {
    await setRow({ statusDetail: "Turn on “Workday” under Profile → Job site accounts to let AutoApply sign in for you." });
    return;
  }
  const host = workdayHost(job.applyUrl);
  const [acct] = await db
    .select({ status: siteAccounts.status })
    .from(siteAccounts)
    .where(and(eq(siteAccounts.userId, app.userId), eq(siteAccounts.host, host)));
  const previous = app.status;
  await setRow({ status: "applying", progress: 5, progressStep: "Opening the Workday posting" });

  const page = await newHeadedPage();
  let pct = 5;
  const step = (s: string) => void setRow({ progress: (pct = Math.min(80, pct + 15)), progressStep: s });
  let finalStatus: "applied" | "manual" = "manual";
  let detail: string;
  try {
    // Only an account AutoApply created or signed in to counts; a failed earlier attempt doesn't.
    const knownAccount = acct?.status === "created" || acct?.status === "signed_in";
    const verifier = await gmailVerifier(app.userId, host);
    // Jobs added from a pasted link may only have what the URL said: fill in the real details from the page.
    const onPosting = job.externalId.startsWith("link:")
      ? async (p: { title: string; location: string; description: string }) => {
          await db
            .update(jobs)
            .set({
              title: p.title,
              ...(p.location ? { location: p.location, isRemote: /remote/i.test(p.location) || null } : {}),
              ...(p.description ? { descriptionText: p.description } : {}),
              lastSeenAt: new Date(),
            })
            .where(eq(jobs.id, job.id));
        }
      : undefined;
    const r = await openWorkdayApplication(page, job.applyUrl, login, knownAccount, step, false, verifier ?? undefined, onPosting);
    const recordAccount = (status: string, note: string | null) =>
      db
        .insert(siteAccounts)
        .values({ userId: app.userId, host, provider: "workday", status, note })
        .onConflictDoUpdate({ target: [siteAccounts.userId, siteAccounts.host], set: { status, note } });

    if (r.stage === "application") await recordAccount("signed_in", null);
    else {
      if (r.accountCreated) await recordAccount("created", r.reason);
      else await recordAccount("needs_user", r.reason).catch(() => {});
      await setBanner(page, `AutoApply needs you here: ${r.reason} Once you're signed in, AutoApply takes over again.`);
      step("Your turn: sign in on Workday");
    }
    // Go through the wizard: fill each page and click Save and Continue, up to Review.
    let done = false;
    void recordWorkdayPages(page, host, () => done).catch(() => {});
    const res = await driveWorkdayWizard(page, {
      candidate: ctx.candidate,
      job,
      resume: ctx.resume ?? null,
      timeoutMs: 18 * 60_000, // stays inside the handoff queue's 20-minute job expiry
      onStep: (s) => void setRow({ progress: Math.min(95, (pct = pct + 10)), progressStep: s }),
      onLearned: async (learned) => {
        const n = await saveLearnedAnswers(app.userId, learned);
        if (n) log.info(`workday: saved ${n} new answer${n === 1 ? "" : "s"} to the profile`);
      },
    }).finally(() => {
      done = true;
    });
    if (r.stage !== "application" && res.lastStep && !/create account|sign in/i.test(res.lastStep)) await recordAccount("signed_in", null);
    if (res.status === "submitted") {
      finalStatus = "applied";
      detail = "Submitted on Workday.";
    } else {
      detail = `Not submitted yet${res.lastStep ? ` (stopped at “${res.lastStep}”)` : ""}. Your progress is saved in ${host.split(".")[0]}'s Workday. Click “Open prefilled form” to continue.`;
    }
  } catch (err) {
    log.error("workday handoff failed", err);
    detail = `Something went wrong on Workday: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500);
  } finally {
    if (!page.isClosed()) await page.close().catch(() => {});
  }
  await setRow({
    status: finalStatus === "applied" ? "applied" : previous === "applying" ? "manual" : (previous as "manual"),
    statusDetail: detail,
    appliedAt: finalStatus === "applied" ? new Date() : null,
    progress: null,
    progressStep: null,
  });
  log.info(`workday handoff ${finalStatus}: ${job.companyName} / ${job.title}`);
}
