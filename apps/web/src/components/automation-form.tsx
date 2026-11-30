"use client";

import Link from "next/link";
import { useState } from "react";
import type { Automation } from "@autoapply/db/types";
import { runDiscoveryNow, saveAutomation } from "@/app/actions/settings";
import { LocalTime } from "./local-time";
import { Button, Card, cx, Field, NoticeBar, Select, TextInput, useSaver } from "./ui";

export function AutomationForm({
  initial,
  lastDiscoveryAt,
  boardCount,
  ownCompanyCount,
  includesExternal,
  submitEnabled,
}: {
  initial: Automation;
  lastDiscoveryAt: string | null;
  /** Distinct job boards a search reads: own list + directory (if enabled). */
  boardCount: number;
  ownCompanyCount: number;
  includesExternal: boolean;
  submitEnabled: boolean;
}) {
  const [a, setA] = useState(initial);
  const saver = useSaver();
  const set = <K extends keyof Automation>(key: K, value: Automation[K]) => setA((p) => ({ ...p, [key]: value }));

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        void saver.run(() => saveAutomation(a));
      }}
    >
      <div>
        <h1 className="text-xl font-semibold">Automation</h1>
        <p className="text-sm text-slate-500">Control when AutoApply searches and how much it does on its own.</p>
      </div>

      {!submitEnabled && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <strong>Submitting is turned off on this server.</strong> Applications are filled out and wait under “Ready to
          submit”, but nothing is sent to employers until{" "}
          <code className="rounded bg-amber-100 px-1">SUBMIT_APPLICATIONS=true</code> is set in <code>.env</code>.
        </div>
      )}

      <Card
        title="Job search"
        actions={
          <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
            <span>{a.enabled ? "On" : "Off"}</span>
            <button
              type="button"
              role="switch"
              aria-checked={a.enabled}
              onClick={() => set("enabled", !a.enabled)}
              className={cx("relative h-6 w-11 rounded-full transition-colors", a.enabled ? "bg-brand-600" : "bg-slate-300")}
            >
              <span
                className={cx(
                  "absolute top-0.5 left-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform",
                  a.enabled && "translate-x-5",
                )}
              />
            </button>
          </label>
        }
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Search for new jobs every" hint="Automatic searches only run while the switch is On">
            <Select
              value={a.discoveryIntervalHours}
              onChange={(e) => set("discoveryIntervalHours", Number(e.target.value))}
            >
              {[1, 3, 6, 12, 24, 48, 72, 168].map((h) => (
                <option key={h} value={h}>
                  {h < 24 ? `${h} hour${h > 1 ? "s" : ""}` : h === 168 ? "week" : `${h / 24} day${h > 24 ? "s" : ""}`}
                </option>
              ))}
            </Select>
          </Field>
          <div className="text-sm text-slate-600">
            <p>
              Searching <strong>{boardCount}</strong> company job board{boardCount === 1 ? "" : "s"}
              {boardCount > ownCompanyCount ? ` (your ${ownCompanyCount} + the internship directory)` : ""}
              {includesExternal ? ", plus internships on Workday and other sites" : ""}.{" "}
              <Link href="/dashboard/preferences" className="text-brand-600 hover:underline">Edit</Link>
            </p>
            <p className="mt-1">Last search: {lastDiscoveryAt ? <LocalTime iso={lastDiscoveryAt} /> : "never"}</p>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-2"
              disabled={saver.pending}
              onClick={() => void saver.run(runDiscoveryNow)}
            >
              Search now
            </Button>
          </div>
        </div>
      </Card>

      <Card title="Applying">
        <div className="space-y-5">
          <fieldset>
            <legend className="mb-2 text-sm font-medium text-slate-700">When a good match is found</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {(
                [
                  [
                    "review",
                    "Ask me first",
                    "Approve a match and AutoApply fills it out and stops at “Ready to submit”. Check the screenshot, then click Submit.",
                  ],
                  [
                    "auto",
                    "Apply automatically",
                    "Every match at or above your minimum score is filled out and submitted with no preview, up to your daily limit.",
                  ],
                ] as const
              ).map(([value, label, desc]) => (
                <label
                  key={value}
                  className={cx(
                    "cursor-pointer rounded-lg border p-3",
                    a.mode === value ? "border-brand-500 bg-brand-50" : "border-slate-200 hover:bg-slate-50",
                  )}
                >
                  <input
                    type="radio"
                    name="mode"
                    value={value}
                    checked={a.mode === value}
                    onChange={() => {
                      if (
                        value === "auto" &&
                        !window.confirm(
                          `Turn on automatic applying? Every match scoring ${a.minScore}+ will be submitted to employers without a preview (up to ${a.maxApplicationsPerDay} a day). Takes effect when you save.`,
                        )
                      )
                        return;
                      set("mode", value);
                    }}
                    className="sr-only"
                  />
                  <span className="block text-sm font-medium">{label}</span>
                  <span className="block text-xs text-slate-500">{desc}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <Field label={`Minimum match score: ${a.minScore}`} hint="Matches the AI scores below this are skipped. 70 is a good start.">
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={a.minScore}
              onChange={(e) => set("minScore", Number(e.target.value))}
              className="w-full accent-brand-600"
            />
          </Field>

          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="New postings the AI scores per search"
              hint="Extra postings wait for the next search. Higher = faster coverage, more AI usage."
            >
              <TextInput
                type="number"
                min={1}
                max={500}
                value={a.maxScoredPerSearch}
                onChange={(e) => set("maxScoredPerSearch", Number(e.target.value))}
              />
            </Field>
            <Field
              label="Max applications per day"
              hint="Automatic mode only. Each day the highest-scoring matches go first; the rest wait in the queue for up to 7 days."
            >
              <TextInput
                type="number"
                min={1}
                max={100}
                value={a.maxApplicationsPerDay}
                onChange={(e) => set("maxApplicationsPerDay", Number(e.target.value))}
              />
            </Field>
            <Field label="Cover letters">
              <Select
                value={a.generateCoverLetters ? "yes" : "no"}
                onChange={(e) => set("generateCoverLetters", e.target.value === "yes")}
              >
                <option value="yes">Write a tailored cover letter when the form has a field for one</option>
                <option value="no">Leave cover-letter fields empty</option>
              </Select>
            </Field>
          </div>
        </div>
      </Card>

      <div className="sticky bottom-0 -mx-4 flex justify-end border-t border-slate-200 bg-slate-50/90 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-xl sm:border">
        <Button type="submit" disabled={saver.pending}>{saver.pending ? "Saving…" : "Save settings"}</Button>
      </div>
      <NoticeBar notice={saver.notice} onClose={saver.clear} />
    </form>
  );
}
