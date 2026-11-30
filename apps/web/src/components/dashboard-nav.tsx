"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cx } from "./ui";

export const TABS = [
  { href: "/dashboard/applications", label: "Applications", id: "tab-applications" },
  { href: "/dashboard/profile", label: "Profile", id: "tab-profile" },
  { href: "/dashboard/preferences", label: "Job Preferences", id: "tab-preferences" },
  { href: "/dashboard/settings", label: "Automation", id: "tab-settings" },
] as const;

export function DashboardNav() {
  const pathname = usePathname();
  return (
    <nav className="-mb-px flex gap-1 overflow-x-auto" aria-label="Dashboard sections">
      {TABS.map((t) => {
        const active = pathname.startsWith(t.href);
        return (
          <Link
            key={t.href}
            id={t.id}
            href={t.href}
            aria-current={active ? "page" : undefined}
            className={cx(
              "border-b-2 px-3 py-3 text-sm font-medium whitespace-nowrap transition-colors",
              active ? "border-brand-600 text-brand-700" : "border-transparent text-slate-500 hover:text-slate-800",
            )}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
