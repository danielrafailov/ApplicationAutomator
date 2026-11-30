import Link from "next/link";
import { logout } from "@/app/actions/auth";
import { DashboardNav } from "@/components/dashboard-nav";
import { OnboardingTour } from "@/components/onboarding-tour";
import { requireUser } from "@/lib/auth";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto max-w-6xl px-4 sm:px-6">
          <div className="flex h-14 items-center justify-between">
            <Link href="/dashboard" className="text-lg font-bold tracking-tight">
              Auto<span className="text-brand-600">Apply</span>
            </Link>
            <div className="flex items-center gap-2">
              <OnboardingTour autoStart={!user.onboardingCompletedAt} />
              <span className="hidden text-sm text-slate-500 sm:inline">@{user.username}</span>
              <form action={logout}>
                <button type="submit" className="rounded-lg px-2.5 py-1.5 text-sm text-slate-600 hover:bg-slate-100">
                  Log out
                </button>
              </form>
            </div>
          </div>
          <DashboardNav />
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-6 sm:px-6">{children}</main>
    </div>
  );
}
