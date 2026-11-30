import { boardDirectory, count, eq, getDb, preferences, readPreferences } from "@autoapply/db";
import { PreferencesForm } from "@/components/preferences-form";
import { requireUser } from "@/lib/auth";

export const metadata = { title: "Job Preferences · AutoApply" };

export default async function PreferencesPage() {
  const user = await requireUser();
  const [row] = await getDb().select({ data: preferences.data }).from(preferences).where(eq(preferences.userId, user.id));
  const [dir] = await getDb().select({ n: count() }).from(boardDirectory);
  return <PreferencesForm initial={readPreferences(row?.data)} directorySize={dir?.n ?? 0} />;
}
