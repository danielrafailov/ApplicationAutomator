"use server";

import { revalidatePath } from "next/cache";
import {
  and,
  applications,
  eq,
  getDb,
  inArray,
  isNotNull,
  jobs,
  preferences,
  siteCredentials,
  sql,
  type ApplicationStatus,
} from "@autoapply/db";
import { fetchWorkdayPosting, isWorkdayLink, parseWorkdayLink } from "@autoapply/db/ats";
import { requireUser } from "@/lib/auth";
import { enqueueApply, enqueueHandoff } from "@/lib/queue";
import type { ActionResult } from "./settings";

async function setStatus(
  userId: string,
  ids: string[],
  status: ApplicationStatus,
  allowedFrom: ApplicationStatus[],
) {
  if (!ids.length) return [];
  return getDb()
    .update(applications)
    .set({ status, statusDetail: null, submitRequested: false })
    .where(
      and(
        eq(applications.userId, userId),
        inArray(applications.id, ids),
        inArray(applications.status, allowedFrom),
      ),
    )
    .returning({ id: applications.id });
}

/**
 * Submit applications the user reviewed ("Ready to submit"). The worker replays the
 * exact answers from the preview and clicks submit.
 */
export async function submitApplications(ids: string[]): Promise<ActionResult> {
  const user = await requireUser();
  if (process.env.SUBMIT_APPLICATIONS !== "true") {
    return { ok: false, error: "Submitting is turned off on this server (SUBMIT_APPLICATIONS=false in .env)." };
  }
  if (!ids.length) return { ok: true };
  const updated = await getDb()
    .update(applications)
    .set({ status: "approved", submitRequested: true, statusDetail: "Submitting…" })
    .where(
      and(
        eq(applications.userId, user.id),
        inArray(applications.id, ids),
        eq(applications.status, "dry_run"),
        isNotNull(applications.reviewedPlan),
      ),
    )
    .returning({ id: applications.id });
  try {
    for (const { id } of updated) await enqueueApply(id);
  } catch (err) {
    console.error(err);
    return { ok: false, error: "Couldn't reach the job queue. Is the worker's database running?" };
  }
  revalidatePath("/dashboard/applications");
  if (!updated.length) {
    return {
      ok: false,
      error:
        "Nothing was submitted. Only “Ready to submit” applications can be submitted, and previews made before this feature existed need “Fill again” first.",
    };
  }
  const skipped = ids.length - updated.length;
  return {
    ok: true,
    message: `Submitting ${updated.length} application${updated.length === 1 ? "" : "s"}…${
      skipped ? ` (${skipped} skipped: use “Fill again” on those first)` : ""
    }`,
  };
}

/** Approve matches: the worker fills them out (and submits, if automation is set to apply automatically). */
export async function approveApplications(ids: string[]): Promise<ActionResult> {
  const user = await requireUser();
  const updated = await setStatus(user.id, ids, "approved", [
    "pending_review",
    "queued",
    "captcha",
    "skipped",
    "needs_attention",
    "failed",
    "dry_run",
    "dismissed",
  ]);
  try {
    for (const { id } of updated) await enqueueApply(id);
  } catch (err) {
    console.error(err);
    return { ok: false, error: "Approved, but the job queue is unreachable. They'll be picked up later." };
  }
  revalidatePath("/dashboard/applications");
  return { ok: true, message: `Approved ${updated.length} application(s)` };
}

export async function dismissApplications(ids: string[]): Promise<ActionResult> {
  const user = await requireUser();
  const updated = await setStatus(user.id, ids, "dismissed", [
    "new",
    "manual",
    "queued",
    "captcha",
    "pending_review",
    "skipped",
    "needs_attention",
    "failed",
    "dry_run",
    "approved",
  ]);
  revalidatePath("/dashboard/applications");
  return { ok: true, message: `Dismissed ${updated.length} application(s)` };
}

/** For when the user finished an application by hand (e.g. after a captcha). */
export async function markApplied(ids: string[]): Promise<ActionResult> {
  const user = await requireUser();
  if (!ids.length) return { ok: true };
  await getDb()
    .update(applications)
    .set({ status: "applied", appliedAt: new Date(), statusDetail: "Marked as applied manually" })
    .where(and(eq(applications.userId, user.id), inArray(applications.id, ids)));
  revalidatePath("/dashboard/applications");
  return { ok: true, message: "Marked as applied" };
}

/**
 * DEVELOPMENT ONLY: delete all of the user's applications (and any scoring/applying
 * still queued for them) and reset "last search", so the next search starts fresh.
 * Jobs, profile and saved answers are kept.
 */
export async function clearAllApplications(): Promise<ActionResult> {
  if (process.env.NODE_ENV === "production") return { ok: false, error: "Not available in production." };
  const user = await requireUser();
  const db = getDb();
  const removed = await db.transaction(async (tx) => {
    const rows = await tx.delete(applications).where(eq(applications.userId, user.id)).returning({ id: applications.id });
    const ids = rows.map((r) => r.id);
    if (ids.length) {
      // Cancel queued work for the deleted applications (pg-boss keeps jobs in its own schema).
      await tx.execute(
        sql`delete from pgboss.job where name in ('score', 'apply') and state in ('created', 'retry') and data->>'applicationId' in ${ids}`, // drizzle renders the array as ($1, $2, ...)
      );
    }
    await tx.update(preferences).set({ lastDiscoveryAt: null }).where(eq(preferences.userId, user.id));
    return ids.length;
  });
  revalidatePath("/dashboard/applications");
  revalidatePath("/dashboard/settings");
  return { ok: true, message: `Cleared ${removed} application${removed === 1 ? "" : "s"}. Run a new search from the Automation tab.` };
}

/**
 * Captcha handoff: the worker opens a visible browser window on this computer with the
 * form already filled in. The user solves the captcha; AutoApply detects the
 * confirmation and marks the application applied. Several are handled one after another.
 */
export async function finishInBrowser(ids: string[]): Promise<ActionResult> {
  const user = await requireUser();
  if (process.env.SUBMIT_APPLICATIONS !== "true") {
    return { ok: false, error: "Submitting is turned off on this server (SUBMIT_APPLICATIONS=false in .env)." };
  }
  if (!ids.length) return { ok: true };
  const rows = await getDb()
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.userId, user.id), inArray(applications.id, ids), eq(applications.status, "captcha")));
  if (!rows.length) return { ok: false, error: "Only applications marked “Needs a quick captcha” can be finished in the browser." };
  try {
    for (const { id } of rows) await enqueueHandoff(id, "captcha");
  } catch (err) {
    console.error(err);
    return { ok: false, error: "Couldn't reach the job queue. Is the worker running?" };
  }
  revalidatePath("/dashboard/applications");
  return {
    ok: true,
    message:
      rows.length === 1
        ? "The form opens in a new tab in the AutoApply browser window in a few seconds. Solve the captcha there."
        : `${rows.length} forms will open as tabs in the AutoApply browser window. Solve each captcha.`,
  };
}

/**
 * "Paste a job link": adds a Workday posting the user found themselves and opens it
 * in the AutoApply browser window (sign in / create the account, fill the form), the
 * same as "Open prefilled form" on a discovered Workday job.
 */
export async function addJobFromLink(rawUrl: string): Promise<ActionResult> {
  const user = await requireUser();
  const url = rawUrl.trim();
  if (!url) return { ok: false, error: "Paste a link to a job posting." };
  if (!isWorkdayLink(url)) {
    return { ok: false, error: "Only Workday links work here for now (they contain “myworkdayjobs.com” or “myworkdaysite.com”)." };
  }
  if (!parseWorkdayLink(url)) {
    return { ok: false, error: "That doesn't look like a Workday job posting. Open the job itself and copy the link from there (it contains “/job/”)." };
  }
  const db = getDb();
  const [cred] = await db
    .select({ enabled: siteCredentials.enabled })
    .from(siteCredentials)
    .where(and(eq(siteCredentials.userId, user.id), eq(siteCredentials.provider, "workday")));
  if (!cred?.enabled) return { ok: false, error: "Turn on your Workday login under Profile → Job site accounts first." };

  const posting = await fetchWorkdayPosting(url);
  if (!posting) return { ok: false, error: "Couldn't read that Workday link." };
  if (posting.canApply === false) return { ok: false, error: "Workday says this posting is no longer accepting applications." };
  const { canApply: _canApply, detailsFound, seniorityHint: _hint, ...nj } = posting;

  const [job] = await db
    .insert(jobs)
    .values(nj)
    .onConflictDoUpdate({
      target: [jobs.source, jobs.companySlug, jobs.externalId],
      // Without Workday's details, keep what an earlier visit read from the page instead of the URL guess.
      set: detailsFound
        ? { title: nj.title, location: nj.location, descriptionText: nj.descriptionText, companyName: nj.companyName, lastSeenAt: new Date() }
        : { lastSeenAt: new Date() },
    })
    .returning({ id: jobs.id });

  const [created] = await db
    .insert(applications)
    .values({ userId: user.id, jobId: job!.id, status: "manual", statusDetail: "Added from a pasted link." })
    .onConflictDoNothing()
    .returning({ id: applications.id, status: applications.status });
  const app =
    created ??
    (
      await db
        .select({ id: applications.id, status: applications.status })
        .from(applications)
        .where(and(eq(applications.userId, user.id), eq(applications.jobId, job!.id)))
    )[0]!;
  if (app.status === "applied") {
    revalidatePath("/dashboard/applications");
    return { ok: false, error: `You've already applied to ${nj.companyName} for “${nj.title}”.` };
  }
  if (app.status === "applying") return { ok: false, error: "AutoApply is already working on this application." };

  try {
    await enqueueHandoff(app.id, "review");
  } catch (err) {
    console.error(err);
    revalidatePath("/dashboard/applications");
    return { ok: false, error: "Added the job, but couldn't reach the job queue. Is the worker running?" };
  }
  revalidatePath("/dashboard/applications");
  return {
    ok: true,
    message: `Added ${nj.companyName}: “${nj.title}”. Opening it in the AutoApply browser window. AutoApply signs you in (creating the account if needed) and fills what it can…`,
  };
}

/**
 * "Open prefilled form": the worker opens a visible browser window on this computer with
 * everything AutoApply knows filled in and the fields that still need the user outlined.
 * The user finishes and submits; AutoApply detects the confirmation. Closing the window
 * instead saves their edits to the application.
 */
export async function openPrefilledForm(id: string): Promise<ActionResult> {
  const user = await requireUser();
  const [row] = await getDb()
    .select({ status: applications.status, hasPlan: isNotNull(applications.reviewedPlan), url: jobs.applyUrl, source: jobs.source })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(and(eq(applications.userId, user.id), eq(applications.id, id)));
  if (!row) return { ok: false, error: "Application not found." };
  const workday = row.source === "external" && /\.myworkday(jobs|site)\.com\//i.test(row.url);
  if (row.source === "external" && !workday) return { ok: false, error: "AutoApply can't fill this site yet." };
  if (["applying", "approved", "new", "applied"].includes(row.status) || (row.status === "manual" && !workday)) {
    return { ok: false, error: "This application can't be opened right now." };
  }
  if (workday) {
    const [cred] = await getDb()
      .select({ enabled: siteCredentials.enabled })
      .from(siteCredentials)
      .where(and(eq(siteCredentials.userId, user.id), eq(siteCredentials.provider, "workday")));
    if (!cred?.enabled) return { ok: false, error: "Turn on your Workday login under Profile → Job site accounts first." };
  }
  try {
    await enqueueHandoff(id, "review");
  } catch (err) {
    console.error(err);
    return { ok: false, error: "Couldn't reach the job queue. Is the worker running?" };
  }
  revalidatePath("/dashboard/applications");
  if (workday) return { ok: true, message: "Opening Workday in a new tab: AutoApply signs you in (creating the account if needed) and fills what it can…" };
  return {
    ok: true,
    message: row.hasPlan
      ? "Opening the form in a new tab in the AutoApply browser window, with your answers filled in…"
      : "Opening the form in a new tab in the AutoApply browser window. AutoApply fills it in first, so this takes a little longer…",
  };
}
