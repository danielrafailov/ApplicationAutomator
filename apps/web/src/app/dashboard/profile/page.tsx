import { and, answersSchema, eq, getDb, profiles, readProfile, siteAccounts, siteCredentials } from "@autoapply/db";
import { ProfileForm } from "@/components/profile-form";
import { requireUser } from "@/lib/auth";

export const metadata = { title: "Profile · AutoApply" };

export default async function ProfilePage() {
  const user = await requireUser();
  const [row] = await getDb()
    .select({
      data: profiles.data,
      answers: profiles.answers,
      resumeFileName: profiles.resumeFileName,
      hasResumeText: profiles.resumeText,
      updatedAt: profiles.updatedAt,
    })
    .from(profiles)
    .where(eq(profiles.userId, user.id));

  const [wd] = await getDb()
    .select({ enabled: siteCredentials.enabled, username: siteCredentials.username })
    .from(siteCredentials)
    .where(and(eq(siteCredentials.userId, user.id), eq(siteCredentials.provider, "workday")));
  const [gm] = await getDb()
    .select({ enabled: siteCredentials.enabled, username: siteCredentials.username })
    .from(siteCredentials)
    .where(and(eq(siteCredentials.userId, user.id), eq(siteCredentials.provider, "gmail")));
  const accounts = await getDb()
    .select({ host: siteAccounts.host, status: siteAccounts.status })
    .from(siteAccounts)
    .where(eq(siteAccounts.userId, user.id));
  return (
    <ProfileForm
      workday={wd ? { enabled: wd.enabled, email: wd.username, hasPassword: true } : null}
      workdayAccounts={accounts}
      gmail={gm ? { enabled: gm.enabled, email: gm.username } : null}
      initialProfile={readProfile(row?.data)}
      initialAnswers={answersSchema.parse(row?.answers ?? [])}
      resumeFileName={row?.resumeFileName ?? null}
      resumeHasText={Boolean(row?.hasResumeText)}
    />
  );
}
