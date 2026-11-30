import { boardDirectory, eq, getDb, preferences, readAutomation, readPreferences, sql } from "@autoapply/db";
import { AutomationForm } from "@/components/automation-form";
import { requireUser } from "@/lib/auth";

export const metadata = { title: "Automation · AutoApply" };

export default async function SettingsPage() {
  const user = await requireUser();
  const [row] = await getDb()
    .select({ data: preferences.data, automation: preferences.automation, lastDiscoveryAt: preferences.lastDiscoveryAt })
    .from(preferences)
    .where(eq(preferences.userId, user.id));
  const prefs = readPreferences(row?.data);
  const boards = new Set(prefs.targetCompanies.map((c) => `${c.source}:${c.slug}`));
  if (prefs.useDirectory) {
    const dir = await getDb()
      .select({ source: boardDirectory.source, slug: boardDirectory.slug })
      .from(boardDirectory)
      .where(sql`${boardDirectory.consecutiveFailures} < 3`);
    for (const b of dir) boards.add(`${b.source}:${b.slug}`);
  }
  return (
    <AutomationForm
      initial={readAutomation(row?.automation)}
      lastDiscoveryAt={row?.lastDiscoveryAt?.toISOString() ?? null}
      boardCount={boards.size}
      ownCompanyCount={prefs.targetCompanies.length}
      includesExternal={prefs.includeExternalListings}
      submitEnabled={process.env.SUBMIT_APPLICATIONS === "true"}
    />
  );
}
