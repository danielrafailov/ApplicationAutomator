import { ApplicationsTable } from "@/components/applications-table";
import { and, eq, getDb, siteCredentials } from "@autoapply/db";
import { getSearchProgress, listApplications, searchInProgress } from "@/lib/applications";
import { requireUser } from "@/lib/auth";

export const metadata = { title: "Applications · AutoApply" };

export default async function ApplicationsPage() {
  const user = await requireUser();
  const [rows, queuedSearch, searchProgress] = await Promise.all([
    listApplications(user.id),
    searchInProgress(user.id),
    getSearchProgress(user.id),
  ]);
  const searching = queuedSearch || searchProgress !== null;
  const [wd] = await getDb()
    .select({ enabled: siteCredentials.enabled })
    .from(siteCredentials)
    .where(and(eq(siteCredentials.userId, user.id), eq(siteCredentials.provider, "workday")));
  return (
    <ApplicationsTable
      rows={rows}
      submitEnabled={process.env.SUBMIT_APPLICATIONS === "true"}
      devTools={process.env.NODE_ENV !== "production"}
      searching={searching}
      searchProgress={searchProgress}
      workdayEnabled={Boolean(wd?.enabled)}
    />
  );
}
