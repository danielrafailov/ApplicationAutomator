"use client";

import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
  type RowSelectionState,
  type SortingState,
} from "@tanstack/react-table";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useEffect, useMemo, useState } from "react";
import type { ApplicationStatus, SearchProgress } from "@autoapply/db/types";

// Mirrors QUEUE_EXPIRY_DAYS / STALE_PREVIEW_DAYS in @autoapply/db (kept here so this client file doesn't import the server package).
const QUEUE_EXPIRY_DAYS = 7;
const STALE_PREVIEW_DAYS = 7;
import {
  addJobFromLink,
  approveApplications,
  clearAllApplications,
  finishInBrowser,
  openPrefilledForm,
  dismissApplications,
  markApplied,
  submitApplications,
} from "@/app/actions/applications";
import type { ApplicationRow } from "@/lib/applications";
import { LocalTime } from "./local-time";
import { Button, cx, inputClass, NoticeBar, useSaver } from "./ui";

const STATUS_META: Record<ApplicationStatus, { label: string; className: string }> = {
  new: { label: "Scoring…", className: "bg-slate-100 text-slate-600" },
  skipped: { label: "Skipped", className: "bg-slate-100 text-slate-500" },
  pending_review: { label: "Needs your OK", className: "bg-blue-100 text-blue-800" },
  queued: { label: "In queue", className: "bg-sky-100 text-sky-800" },
  approved: { label: "Queued", className: "bg-indigo-100 text-indigo-800" },
  applying: { label: "Applying…", className: "bg-indigo-100 text-indigo-800" },
  dry_run: { label: "Ready to submit", className: "bg-violet-100 text-violet-800" },
  needs_attention: { label: "Needs attention", className: "bg-amber-100 text-amber-800" },
  captcha: { label: "Needs a quick captcha", className: "bg-orange-100 text-orange-800" },
  manual: { label: "Apply yourself", className: "bg-teal-100 text-teal-800" },
  applied: { label: "Applied", className: "bg-emerald-100 text-emerald-800" },
  failed: { label: "Failed", className: "bg-red-100 text-red-800" },
  dismissed: { label: "Dismissed", className: "bg-slate-100 text-slate-400" },
};

const FILTERS: { key: string; label: string; statuses: ApplicationStatus[] | null }[] = [
  { key: "active", label: "Active", statuses: ["pending_review", "queued", "approved", "applying", "dry_run", "captcha", "needs_attention", "manual", "new"] },
  { key: "queued", label: "In queue", statuses: ["queued"] },
  { key: "review", label: "Needs your OK", statuses: ["pending_review"] },
  { key: "ready", label: "Ready to submit", statuses: ["dry_run"] },
  { key: "captcha", label: "Needs a quick captcha", statuses: ["captcha"] },
  { key: "manual", label: "Apply yourself", statuses: ["manual"] },
  { key: "attention", label: "Needs attention", statuses: ["needs_attention", "failed"] },
  { key: "applied", label: "Applied", statuses: ["applied"] },
  { key: "skipped", label: "Skipped / dismissed", statuses: ["skipped", "dismissed"] },
  { key: "all", label: "All", statuses: null },
];

const col = createColumnHelper<ApplicationRow>();

const IN_PROGRESS: ApplicationStatus[] = ["new", "approved", "applying"];

/** Thin animated bar for work with no measurable progress (one AI call, one form fill). */
function IndeterminateBar({ className }: { className?: string }) {
  return (
    <div className={cx("relative h-1 overflow-hidden rounded-full bg-slate-200", className)} role="progressbar" aria-label="In progress">
      <div className="aa-progress-indeterminate absolute inset-y-0 left-0 w-2/5 rounded-full bg-brand-500" />
    </div>
  );
}

/** Determinate bar with the percentage next to it. */
function PercentBar({ value, size = "md" }: { value: number; size?: "sm" | "md" }) {
  const pct = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div className="flex items-center gap-2">
      <div
        className={cx("flex-1 overflow-hidden rounded-full bg-slate-200", size === "sm" ? "h-1" : "h-2")}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <div className="h-full rounded-full bg-brand-600 transition-all duration-500" style={{ width: `${pct}%` }} />
      </div>
      <span className={cx("shrink-0 text-right tabular-nums text-slate-600", size === "sm" ? "w-8 text-[11px]" : "w-10 text-xs font-medium")}>
        {pct}%
      </span>
    </div>
  );
}

/** Scoring progress for the most recent batch (rows created by the latest search). */
function batchProgress(rows: ApplicationRow[]) {
  if (!rows.length) return null;
  const newest = Math.max(...rows.map((r) => new Date(r.createdAt).getTime()));
  const batch = rows.filter((r) => newest - new Date(r.createdAt).getTime() < 10 * 60_000);
  const pending = batch.filter((r) => r.status === "new").length;
  return { total: batch.length, done: batch.length - pending, pending };
}

function ProgressPanel({
  rows,
  searching,
  searchProgress,
}: {
  rows: ApplicationRow[];
  searching: boolean;
  searchProgress: SearchProgress | null;
}) {
  const p = batchProgress(rows);
  const applying = rows.filter((r) => r.status === "applying");
  const waiting = rows.filter((r) => r.status === "approved").length;
  const queued = rows.filter((r) => r.status === "queued").length;
  if (!searching && !p?.pending && !applying.length && !waiting && !queued) return null;
  return (
    <div className="space-y-3 rounded-xl border border-brand-100 bg-white px-4 py-3 shadow-sm" aria-live="polite">
      {searching && (
        <div>
          <div className="mb-1.5 flex justify-between gap-2 text-sm">
            <span className="font-medium">
              {!searchProgress
                ? "Starting search…"
                : searchProgress.phase === "boards"
                  ? "Searching job boards…"
                  : "Saving new matches…"}
            </span>
            {searchProgress && (
              <span className="tabular-nums text-slate-500">
                {searchProgress.done} of {searchProgress.total} {searchProgress.phase === "boards" ? "boards" : "matches"}
              </span>
            )}
          </div>
          {searchProgress && searchProgress.total > 0 ? (
            <PercentBar
              value={
                // boards = first 90%, saving = last 10%
                searchProgress.phase === "boards"
                  ? (90 * searchProgress.done) / searchProgress.total
                  : 90 + (10 * searchProgress.done) / searchProgress.total
              }
            />
          ) : (
            <IndeterminateBar />
          )}
        </div>
      )}
      {p && p.pending > 0 && (
        <div>
          <div className="mb-1.5 flex justify-between text-sm">
            <span className="font-medium">AI is scoring new matches…</span>
            <span className="tabular-nums text-slate-500">
              {p.done} of {p.total} scored
            </span>
          </div>
          <PercentBar value={(100 * p.done) / p.total} />
        </div>
      )}
      {applying.map((r) => (
        <div key={r.id}>
          <div className="mb-1.5 flex justify-between gap-2 text-sm">
            <span className="truncate font-medium">
              Applying to {r.company}: {r.title}
            </span>
            <span className="shrink-0 text-slate-500">{r.progressStep ?? "Starting"}…</span>
          </div>
          <PercentBar value={r.progress ?? 0} />
        </div>
      ))}
      {waiting > 0 && (
        <p className="text-sm text-slate-600">
          {waiting} application{waiting === 1 ? "" : "s"} waiting to be filled out (one at a time).
        </p>
      )}
      {queued > 0 && (
        <p className="text-sm text-slate-600">
          <span className="font-medium text-slate-800">{queued} match{queued === 1 ? "" : "es"} in queue</span> for your
          daily auto-apply slots. Highest scores go first. Anything that waits {QUEUE_EXPIRY_DAYS} days expires.
        </p>
      )}
    </div>
  );
}

const fmtDate = (iso: string | null) => <LocalTime iso={iso} mode="date" />;

/** Paste a Workday posting link: AutoApply adds it and opens it prefilled in the AutoApply browser window. */
function AddJobLink({
  workdayEnabled,
  onAction,
  pending,
}: {
  workdayEnabled: boolean;
  onAction: ReturnType<typeof useSaver>["run"];
  pending: boolean;
}) {
  const [url, setUrl] = useState("");
  const looksWorkday = /\.myworkday(jobs|site)\.com\//i.test(url);
  return (
    <form
      className="rounded-xl border border-slate-200 bg-white px-4 py-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await onAction(() => addJobFromLink(url))) setUrl("");
      }}
    >
      <label htmlFor="job-link" className="text-sm font-medium text-slate-700">
        Apply to a job from a link
      </label>
      <p className="text-xs text-slate-500">
        Paste a Workday posting. AutoApply signs in (or creates the company&apos;s account), fills the application from your
        profile and opens it in the AutoApply browser window for you to check and submit.
      </p>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row">
        <input
          id="job-link"
          type="url"
          inputMode="url"
          className={cx(inputClass, "flex-1")}
          placeholder="https://company.wd5.myworkdayjobs.com/…/job/…"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <Button type="submit" size="sm" disabled={pending || !url.trim() || !workdayEnabled}>
          Autofill application
        </Button>
      </div>
      {!workdayEnabled && (
        <p className="mt-1.5 text-xs text-amber-700">
          Save and turn on your Workday login under{" "}
          <Link href="/dashboard/profile" className="underline">
            Profile → Job site accounts
          </Link>{" "}
          first.
        </p>
      )}
      {workdayEnabled && url.trim() && !looksWorkday && (
        <p className="mt-1.5 text-xs text-amber-700">Only Workday links (myworkdayjobs.com / myworkdaysite.com) are supported for now.</p>
      )}
    </form>
  );
}

export function ApplicationsTable({
  rows,
  submitEnabled,
  devTools,
  searching,
  searchProgress,
  workdayEnabled,
}: {
  rows: ApplicationRow[];
  submitEnabled: boolean;
  devTools: boolean;
  searching: boolean;
  searchProgress: SearchProgress | null;
  workdayEnabled: boolean;
}) {
  const router = useRouter();
  const busy = searching || rows.some((r) => IN_PROGRESS.includes(r.status));
  // Live updates: re-fetch the page data every few seconds while work is in progress.
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => router.refresh(), 3000);
    return () => clearInterval(t);
  }, [busy, router]);
  const [filter, setFilter] = useState("active");
  const [search, setSearch] = useState("");
  const [sorting, setSorting] = useState<SortingState>([{ id: "updatedAt", desc: true }]);
  const [selection, setSelection] = useState<RowSelectionState>({});
  const [expanded, setExpanded] = useState<string | null>(null);
  const saver = useSaver();

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const f of FILTERS) c[f.key] = f.statuses ? rows.filter((r) => f.statuses!.includes(r.status)).length : rows.length;
    return c;
  }, [rows]);

  const data = useMemo(() => {
    const f = FILTERS.find((x) => x.key === filter);
    return f?.statuses ? rows.filter((r) => f.statuses!.includes(r.status)) : rows;
  }, [rows, filter]);

  const columns = useMemo(
    () => [
      col.display({
        id: "select",
        header: ({ table }) => (
          <input
            type="checkbox"
            aria-label="Select all"
            checked={table.getIsAllPageRowsSelected()}
            ref={(el) => {
              if (el) el.indeterminate = table.getIsSomePageRowsSelected();
            }}
            onChange={table.getToggleAllPageRowsSelectedHandler()}
          />
        ),
        cell: ({ row }) => (
          <input
            type="checkbox"
            aria-label="Select row"
            checked={row.getIsSelected()}
            onChange={row.getToggleSelectedHandler()}
            onClick={(e) => e.stopPropagation()}
          />
        ),
      }),
      col.accessor("company", { header: "Company", cell: (i) => <span className="font-medium">{i.getValue()}</span> }),
      col.accessor("title", {
        header: "Role",
        cell: (i) => (
          <a
            href={i.row.original.url}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="text-brand-700 hover:underline"
          >
            {i.getValue()}
          </a>
        ),
      }),
      col.accessor("location", { header: "Location", cell: (i) => <span className="text-slate-600">{i.getValue()}</span> }),
      col.accessor("compensation", {
        header: "Pay",
        sortUndefined: "last",
        cell: (i) => <span className="whitespace-nowrap text-slate-600">{i.getValue() ?? "–"}</span>,
      }),
      col.accessor("score", {
        header: "Match",
        sortUndefined: "last",
        cell: (i) => {
          const s = i.getValue();
          if (s == null) return <span className="text-slate-400">–</span>;
          return (
            <span
              className={cx(
                "font-semibold tabular-nums",
                s >= 80 ? "text-emerald-700" : s >= 60 ? "text-amber-700" : "text-slate-500",
              )}
            >
              {s}
            </span>
          );
        },
      }),
      col.accessor("status", {
        header: "Status",
        cell: (i) => {
          const m = STATUS_META[i.getValue()];
          return (
            <div className="inline-flex flex-col gap-1">
              <span className={cx("rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap", m.className)}>{m.label}</span>
              {i.getValue() === "applying" ? (
                <PercentBar value={i.row.original.progress ?? 0} size="sm" />
              ) : (
                IN_PROGRESS.includes(i.getValue()) && <IndeterminateBar />
              )}
            </div>
          );
        },
      }),
      col.accessor("updatedAt", { header: "Updated", cell: (i) => <span className="text-slate-500">{fmtDate(i.getValue())}</span> }),
    ],
    [],
  );

  const table = useReactTable({
    data,
    columns,
    state: { sorting, rowSelection: selection, globalFilter: search },
    getRowId: (r) => r.id,
    onSortingChange: setSorting,
    onRowSelectionChange: setSelection,
    onGlobalFilterChange: setSearch,
    globalFilterFn: (row, _col, value: string) => {
      const q = value.toLowerCase();
      const r = row.original;
      return [r.company, r.title, r.location].some((v) => v.toLowerCase().includes(q));
    },
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: { pagination: { pageSize: 25 } },
  });

  const selectedIds = Object.keys(selection).filter((k) => selection[k]);
  const bulk = (fn: (ids: string[]) => ReturnType<typeof approveApplications>) => async () => {
    const ok = await saver.run(() => fn(selectedIds));
    if (ok) setSelection({});
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Applications</h1>
          <p className="text-sm text-slate-500">Every job AutoApply found for you and what happened with it.</p>
        </div>
        <div className="flex items-center gap-3">
          {devTools && rows.length > 0 && (
            <Button
              size="sm"
              variant="danger"
              disabled={saver.pending}
              title="Development only"
              onClick={() => {
                const applied = rows.filter((r) => r.status === "applied").length;
                if (
                  window.confirm(
                    `DEV: delete all ${rows.length} applications and reset “last search”?` +
                      (applied ? `\n\n${applied} of them were really submitted. Their records will be lost here (the employers still have them).` : "") +
                      "\n\nYour profile, preferences and saved answers are kept.",
                  )
                ) {
                  setSelection({});
                  setExpanded(null);
                  void saver.run(clearAllApplications);
                }
              }}
            >
              Clear all (dev)
            </Button>
          )}
          <a href="/api/applications/export" className="text-sm font-medium text-brand-600 hover:underline">
            Export CSV
          </a>
        </div>
      </div>

      <AddJobLink workdayEnabled={workdayEnabled} onAction={saver.run} pending={saver.pending} />

      <ProgressPanel rows={rows} searching={searching} searchProgress={searchProgress} />

      {rows.length === 0 && !searching ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white px-6 py-14 text-center">
          <h2 className="font-semibold">No jobs yet</h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-500">
            Fill in your <Link href="/dashboard/profile" className="text-brand-600 hover:underline">profile</Link>, add target
            companies under <Link href="/dashboard/preferences" className="text-brand-600 hover:underline">Job Preferences</Link>,
            then press “Search now” on the <Link href="/dashboard/settings" className="text-brand-600 hover:underline">Automation</Link> tab.
          </p>
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-1.5">
            {FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => {
                  setFilter(f.key);
                  setSelection({});
                }}
                className={cx(
                  "rounded-full border px-3 py-1 text-sm",
                  filter === f.key ? "border-brand-500 bg-brand-50 text-brand-700" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50",
                )}
              >
                {f.label} <span className="ml-1 text-xs tabular-nums opacity-70">{counts[f.key]}</span>
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <input
              className={cx(inputClass, "sm:max-w-xs")}
              placeholder="Search company, role, location"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {selectedIds.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-slate-500">{selectedIds.length} selected</span>
                {submitEnabled && selectedIds.some((id) => rows.find((r) => r.id === id)?.status === "dry_run") && (
                  <Button
                    size="sm"
                    disabled={saver.pending}
                    onClick={() => {
                      const n = selectedIds.filter((id) => rows.find((r) => r.id === id)?.status === "dry_run").length;
                      if (window.confirm(`Submit ${n} reviewed application${n === 1 ? "" : "s"}? This sends them to the employers and can't be undone.`))
                        void bulk(submitApplications)();
                    }}
                  >
                    Submit reviewed
                  </Button>
                )}
                {submitEnabled && selectedIds.some((id) => rows.find((r) => r.id === id)?.status === "captcha") && (
                  <Button size="sm" disabled={saver.pending} onClick={bulk(finishInBrowser)}>
                    Finish captchas in browser
                  </Button>
                )}
                <Button size="sm" variant={submitEnabled ? "secondary" : "primary"} onClick={bulk(approveApplications)} disabled={saver.pending}>
                  Approve &amp; fill
                </Button>
                <Button size="sm" variant="secondary" onClick={bulk(markApplied)} disabled={saver.pending}>Mark applied</Button>
                <Button size="sm" variant="danger" onClick={bulk(dismissApplications)} disabled={saver.pending}>Dismiss</Button>
              </div>
            )}
          </div>

          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50 text-xs text-slate-500 uppercase">
                {table.getHeaderGroups().map((hg) => (
                  <tr key={hg.id}>
                    {hg.headers.map((h) => (
                      <th key={h.id} className="px-3 py-2.5 font-medium">
                        {h.column.getCanSort() ? (
                          <button type="button" onClick={h.column.getToggleSortingHandler()} className="inline-flex items-center gap-1 uppercase">
                            {flexRender(h.column.columnDef.header, h.getContext())}
                            <span className="text-slate-400">{{ asc: "▲", desc: "▼" }[h.column.getIsSorted() as string] ?? ""}</span>
                          </button>
                        ) : (
                          flexRender(h.column.columnDef.header, h.getContext())
                        )}
                      </th>
                    ))}
                  </tr>
                ))}
              </thead>
              <tbody className="divide-y divide-slate-100">
                {table.getRowModel().rows.map((row) => (
                  <Fragment key={row.id}>
                    <tr
                      className={cx("cursor-pointer hover:bg-slate-50", expanded === row.id && "bg-slate-50")}
                      onClick={() => setExpanded(expanded === row.id ? null : row.id)}
                    >
                      {row.getVisibleCells().map((cell) => (
                        <td key={cell.id} className="px-3 py-2.5 align-top">
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </td>
                      ))}
                    </tr>
                    {expanded === row.id && (
                      <tr className="bg-slate-50">
                        <td colSpan={columns.length} className="px-6 pt-1 pb-5">
                          <Details
                            row={row.original}
                            onAction={saver.run}
                            pending={saver.pending}
                            submitEnabled={submitEnabled}
                            workdayEnabled={workdayEnabled}
                          />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
                {table.getRowModel().rows.length === 0 && (
                  <tr>
                    <td colSpan={columns.length} className="px-3 py-10 text-center text-slate-500">
                      Nothing here.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {table.getPageCount() > 1 && (
            <div className="flex items-center justify-end gap-2 text-sm">
              <Button size="sm" variant="secondary" onClick={() => table.previousPage()} disabled={!table.getCanPreviousPage()}>
                Previous
              </Button>
              <span className="text-slate-500">
                Page {table.getState().pagination.pageIndex + 1} of {table.getPageCount()}
              </span>
              <Button size="sm" variant="secondary" onClick={() => table.nextPage()} disabled={!table.getCanNextPage()}>
                Next
              </Button>
            </div>
          )}
        </>
      )}
      <NoticeBar notice={saver.notice} onClose={saver.clear} />
    </div>
  );
}

function Details({
  row,
  onAction,
  pending,
  submitEnabled,
  workdayEnabled,
}: {
  row: ApplicationRow;
  onAction: ReturnType<typeof useSaver>["run"];
  pending: boolean;
  submitEnabled: boolean;
  workdayEnabled: boolean;
}) {
  const canApprove = ["pending_review", "queued", "skipped", "needs_attention", "failed", "dry_run", "dismissed"].includes(row.status);
  const canDismiss = !["applied", "dismissed", "applying"].includes(row.status);
  const isExternal = row.source === "external";
  const isWorkday = isExternal && /\.myworkday(jobs|site)\.com\//i.test(row.applyUrl);
  const ageDays = (Date.now() - new Date(row.updatedAt).getTime()) / 86400_000;
  const foundDays = (Date.now() - new Date(row.createdAt).getTime()) / 86400_000;
  return (
    <div className="grid gap-5 text-sm lg:grid-cols-2">
      <div className="space-y-3">
        {row.status === "queued" && (
          <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-sky-900">
            Waiting for a free daily auto-apply slot. Higher-scoring matches go first. Expires in{" "}
            {Math.max(0, Math.ceil(QUEUE_EXPIRY_DAYS - foundDays))} day(s). “Approve &amp; fill” skips the queue.
          </div>
        )}
        {row.status === "dry_run" && ageDays > STALE_PREVIEW_DAYS && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900">
            This preview is {Math.floor(ageDays)} days old. The posting may have closed or changed. Open the application
            page to check, or use “Fill again”, before submitting.
          </div>
        )}
        {row.statusDetail && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">{row.statusDetail}</div>
        )}
        {row.scoreReasons && (
          <div>
            <h3 className="font-medium text-slate-700">Why the AI scored it {row.score}</h3>
            <p className="mt-1 whitespace-pre-line text-slate-600">{row.scoreReasons}</p>
          </div>
        )}
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-slate-500">
          <span>Source: {row.addedByLink ? "link you pasted" : isExternal ? "community internship list" : row.source}</span>
          {row.compensation && <span>Pay: {row.compensation}</span>}
          <span>Found: {fmtDate(row.createdAt)}</span>
          {row.appliedAt && <span>Applied: {fmtDate(row.appliedAt)}</span>}
        </div>
        <div className="flex flex-wrap gap-2">
          {row.status === "captcha" && (
            <Button
              size="sm"
              disabled={pending || !submitEnabled}
              title="Opens as a new tab in the AutoApply browser window, with everything filled in"
              onClick={() => void onAction(() => finishInBrowser([row.id]))}
            >
              Finish in browser
            </Button>
          )}
          {row.status === "dry_run" && (
            <Button
              size="sm"
              disabled={pending || !submitEnabled}
              title={submitEnabled ? undefined : "Submitting is turned off on this server (SUBMIT_APPLICATIONS=false)"}
              onClick={() => {
                if (window.confirm(`Submit your application to ${row.company} for “${row.title}”? This can't be undone.`))
                  void onAction(() => submitApplications([row.id]));
              }}
            >
              Submit application
            </Button>
          )}
          {canApprove && !isExternal && (
            <Button
              size="sm"
              variant={row.status === "pending_review" || row.status === "queued" ? "primary" : "secondary"}
              disabled={pending}
              onClick={() => void onAction(() => approveApplications([row.id]))}
            >
              {row.status === "pending_review" || row.status === "queued"
                ? "Approve & fill"
                : row.status === "dry_run"
                  ? "Fill again"
                  : "Retry application"}
            </Button>
          )}
          {isWorkday && !["applying", "applied"].includes(row.status) && (
            <Button
              size="sm"
              disabled={pending}
              title={
                workdayEnabled
                  ? "Opens Workday in a new tab, signs you in (creating the account if needed) and fills what it can"
                  : "Set up your Workday login under Profile → Job site accounts first"
              }
              onClick={() => void onAction(() => openPrefilledForm(row.id))}
            >
              Open prefilled form (Workday)
            </Button>
          )}
          {!isExternal && !["applying", "approved", "new", "applied"].includes(row.status) && (
            <Button
              size="sm"
              variant={row.status === "needs_attention" || row.status === "failed" ? "primary" : "secondary"}
              disabled={pending}
              title="Opens as a new tab in the AutoApply browser window, with everything filled in and the fields needing you outlined"
              onClick={() => void onAction(() => openPrefilledForm(row.id))}
            >
              Open prefilled form
            </Button>
          )}
          <a
            href={row.applyUrl}
            target="_blank"
            rel="noreferrer"
            className={cx(
              "inline-flex items-center rounded-lg px-2.5 py-1.5 text-xs font-medium",
              row.status === "manual"
                ? "bg-brand-600 text-white hover:bg-brand-700"
                : "text-slate-600 underline-offset-2 hover:underline",
            )}
          >
            {isExternal ? "Open application page" : "Open blank page"}
          </a>
          {row.status !== "applied" && (
            <Button size="sm" variant="secondary" disabled={pending} onClick={() => void onAction(() => markApplied([row.id]))}>
              I applied myself
            </Button>
          )}
          {canDismiss && (
            <Button size="sm" variant="danger" disabled={pending} onClick={() => void onAction(() => dismissApplications([row.id]))}>
              Dismiss
            </Button>
          )}
        </div>
      </div>
      <div className="space-y-3">
        {row.filledFields && row.filledFields.length > 0 && (
          <div>
            <h3 className="font-medium text-slate-700">What was entered on the form</h3>
            <dl className="mt-1 max-h-64 overflow-auto rounded-lg border border-slate-200 bg-white">
              {row.filledFields.map((f, i) => (
                <div key={i} className="grid grid-cols-3 gap-2 border-b border-slate-100 px-3 py-1.5 last:border-0">
                  <dt className="text-slate-500">{f.label}</dt>
                  <dd className="col-span-2 break-words whitespace-pre-line">{f.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
        {row.coverLetter && (
          <details>
            <summary className="cursor-pointer font-medium text-slate-700">Cover letter</summary>
            <p className="mt-1 whitespace-pre-line text-slate-600">{row.coverLetter}</p>
          </details>
        )}
        {row.hasScreenshot && (
          <a
            href={`/api/applications/${row.id}/screenshot`}
            target="_blank"
            className="inline-block font-medium text-brand-600 hover:underline"
          >
            View screenshot of the filled form →
          </a>
        )}
      </div>
    </div>
  );
}
