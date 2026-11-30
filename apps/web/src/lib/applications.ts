import "server-only";
import { applications, desc, eq, getDb, jobs, preferences, sql, type SearchProgress } from "@autoapply/db";

/** Live progress of this user's running search, if any. */
export async function getSearchProgress(userId: string): Promise<SearchProgress | null> {
  const [row] = await getDb()
    .select({ p: preferences.searchProgress })
    .from(preferences)
    .where(eq(preferences.userId, userId));
  return row?.p ?? null;
}

/** True while a job search for this user is queued or running in the worker. */
export async function searchInProgress(userId: string): Promise<boolean> {
  try {
    const res = await getDb().execute(
      sql`select 1 from pgboss.job where name = 'discover-user' and state in ('created', 'retry', 'active') and data->>'userId' = ${userId} limit 1`,
    );
    return res.rows.length > 0;
  } catch {
    return false; // queue tables not created yet (worker never started)
  }
}

export async function listApplications(userId: string) {
  const rows = await getDb()
    .select({
      id: applications.id,
      status: applications.status,
      score: applications.score,
      scoreReasons: applications.scoreReasons,
      statusDetail: applications.statusDetail,
      filledFields: applications.filledFields,
      coverLetter: applications.coverLetter,
      hasScreenshot: sql<boolean>`${applications.screenshot} is not null`,
      progress: applications.progress,
      progressStep: applications.progressStep,
      appliedAt: applications.appliedAt,
      createdAt: applications.createdAt,
      updatedAt: applications.updatedAt,
      company: jobs.companyName,
      title: jobs.title,
      location: jobs.location,
      source: jobs.source,
      url: jobs.url,
      applyUrl: jobs.applyUrl,
      compensation: jobs.compensation,
      addedByLink: sql<boolean>`${jobs.externalId} like 'link:%'`,
    })
    .from(applications)
    .innerJoin(jobs, eq(jobs.id, applications.jobId))
    .where(eq(applications.userId, userId))
    .orderBy(desc(applications.updatedAt))
    .limit(2000);

  return rows.map((r) => ({
    ...r,
    appliedAt: r.appliedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

export type ApplicationRow = Awaited<ReturnType<typeof listApplications>>[number];
