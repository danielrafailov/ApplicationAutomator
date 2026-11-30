import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";

export default async function Home() {
  if (await getCurrentUser()) redirect("/dashboard");
  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col items-center justify-center px-6 text-center">
      <span className="rounded-full bg-brand-100 px-3 py-1 text-xs font-medium text-brand-700">Beta · for students</span>
      <h1 className="mt-4 text-4xl font-bold tracking-tight sm:text-5xl">Land your software engineering internship</h1>
      <p className="mt-4 max-w-xl text-lg text-slate-600">
        AutoApply watches the career pages of 30+ companies that hire SWE interns, from Notion and Ramp to
        Databricks and Cloudflare. It scores each new posting against your resume and fills out the
        application for you, with you approving every one.
      </p>
      <div className="mt-8 flex gap-3">
        <Link href="/signup" className="rounded-lg bg-brand-600 px-5 py-2.5 font-medium text-white hover:bg-brand-700">
          Create an account
        </Link>
        <Link href="/login" className="rounded-lg border border-slate-300 bg-white px-5 py-2.5 font-medium hover:bg-slate-100">
          Log in
        </Link>
      </div>
    </main>
  );
}
