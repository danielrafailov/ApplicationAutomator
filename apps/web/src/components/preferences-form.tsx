"use client";

import { useState } from "react";
import { ATS_LABELS, parseBoardUrl } from "@autoapply/db/ats";
import { SWE_INTERN_COMPANIES, SWE_INTERN_EXCLUDES, SWE_INTERN_TITLES } from "@autoapply/db/presets";
import {
  ATS_SOURCES,
  REMOTE_OPTIONS,
  SENIORITY_OPTIONS,
  type AtsSource,
  type Preferences,
} from "@autoapply/db/types";
import { checkBoard, savePreferences } from "@/app/actions/settings";
import { Button, Card, cx, Field, NoticeBar, Select, TagInput, TextArea, TextInput, useSaver } from "./ui";

export function PreferencesForm({ initial, directorySize }: { initial: Preferences; directorySize: number }) {
  const [prefs, setPrefs] = useState(initial);
  const saver = useSaver();
  const set = <K extends keyof Preferences>(key: K, value: Preferences[K]) => setPrefs((p) => ({ ...p, [key]: value }));

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        void saver.run(() => savePreferences(prefs));
      }}
    >
      <div>
        <h1 className="text-xl font-semibold">Job preferences</h1>
        <p className="text-sm text-slate-500">
          Postings are filtered by these rules first (fast and free), then the AI scores what's left against your profile.
        </p>
      </div>

      <Card
        title="What roles are you looking for?"
        actions={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() =>
              setPrefs((p) => ({
                ...p,
                titles: [...new Set([...p.titles, ...SWE_INTERN_TITLES])],
                excludeKeywords: [...new Set([...p.excludeKeywords, ...SWE_INTERN_EXCLUDES])],
                seniority: p.seniority.includes("intern") ? p.seniority : [...p.seniority, "intern"],
              }))
            }
          >
            Use SWE internship filters
          </Button>
        }
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Job titles"
            hint="A posting passes if its title contains every word of one entry (e.g. “Software Intern” matches “Software Engineer, Intern”). Press Enter after each."
          >
            <TagInput value={prefs.titles} onChange={(v) => set("titles", v)} placeholder="Software Engineer, Backend Engineer" />
          </Field>
          <Field
            label="Exclude titles containing"
            hint="PhD / Master's are ignored when the title is also open to BS students"
          >
            <TagInput value={prefs.excludeKeywords} onChange={(v) => set("excludeKeywords", v)} placeholder="Principal, Sales" />
          </Field>
          <Field label="Preferred skills / keywords" hint="Boost postings that mention these">
            <TagInput value={prefs.keywords} onChange={(v) => set("keywords", v)} placeholder="TypeScript, Postgres" />
          </Field>
          <Field
            label="Seniority levels"
            hint="Postings at other levels are dropped before AI scoring (level is read from the title; no level word = mid). Leave empty for any."
          >
            <div className="flex flex-wrap gap-1.5">
              {SENIORITY_OPTIONS.map((s) => {
                const on = prefs.seniority.includes(s);
                return (
                  <button
                    key={s}
                    type="button"
                    onClick={() => set("seniority", on ? prefs.seniority.filter((x) => x !== s) : [...prefs.seniority, s])}
                    className={cx(
                      "rounded-full border px-3 py-1 text-xs capitalize",
                      on ? "border-brand-500 bg-brand-50 text-brand-700" : "border-slate-300 text-slate-600 hover:bg-slate-100",
                    )}
                  >
                    {s}
                  </button>
                );
              })}
            </div>
          </Field>
        </div>
      </Card>

      <Card title="Where and how much?">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="Work arrangement">
            <Select value={prefs.remote} onChange={(e) => set("remote", e.target.value as Preferences["remote"])}>
              {REMOTE_OPTIONS.map((o) => (
                <option key={o} value={o}>
                  {o === "any" ? "Any" : o === "onsite" ? "On-site only" : o === "remote" ? "Remote only" : "Hybrid"}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Locations" hint="Empty = anywhere. Remote postings always pass if you chose Remote.">
            <TagInput value={prefs.locations} onChange={(v) => set("locations", v)} placeholder="New York, San Francisco" />
          </Field>
          <Field
            label="Minimum pay (CAD)"
            hint="Postings that state lower pay are skipped; pay in USD, EUR or GBP is converted to CAD (currency from the posting, or its location). Postings that don't mention pay are kept."
          >
            <div className="grid grid-cols-2 gap-2">
              <div className="relative">
                <span className="pointer-events-none absolute top-2 left-3 text-sm text-slate-400">CA$</span>
                <TextInput
                  type="number"
                  min={0}
                  step={1}
                  placeholder="hourly"
                  aria-label="Minimum hourly pay"
                  className="pr-10 pl-11"
                  value={prefs.minHourly ?? ""}
                  onChange={(e) => set("minHourly", e.target.value === "" ? null : Number(e.target.value))}
                />
                <span className="pointer-events-none absolute top-2 right-3 text-sm text-slate-400">/hr</span>
              </div>
              <div className="relative">
                <span className="pointer-events-none absolute top-2 left-3 text-sm text-slate-400">CA$</span>
                <TextInput
                  type="number"
                  min={0}
                  step={1000}
                  placeholder="yearly"
                  aria-label="Minimum yearly pay"
                  className="pr-10 pl-11"
                  value={prefs.minSalary ?? ""}
                  onChange={(e) => set("minSalary", e.target.value === "" ? null : Number(e.target.value))}
                />
                <span className="pointer-events-none absolute top-2 right-3 text-sm text-slate-400">/yr</span>
              </div>
            </div>
          </Field>
        </div>
        <Field
          className="mt-4"
          label="What matters most to you?"
          hint="Plain English guidance for the AI scorer: e.g. “Prefer early-stage startups in climate or health. Avoid crypto and gambling. Strong mentorship is a must.”"
        >
          <TextArea rows={4} value={prefs.priorities} onChange={(e) => set("priorities", e.target.value)} />
        </Field>
      </Card>

      <Card
        id="search-sources"
        title="Where to search"
        description="Turn these on to cover as many internships as possible. Your own company list below is always searched too."
      >
        <div className="space-y-3">
          <Toggle
            checked={prefs.useDirectory}
            onChange={(v) => set("useDirectory", v)}
            title={`Internship company directory (${directorySize || "~260"} companies)`}
            description="Every Greenhouse, Lever and Ashby job board known to post SWE internships, refreshed daily. AutoApply can fill these applications for you."
          />
          <Toggle
            checked={prefs.includeExternalListings}
            onChange={(v) => set("includeExternalListings", v)}
            title="Internships on other job sites (Workday, iCIMS, Oracle…)"
            description="From the community-maintained internship list. AutoApply scores them but can't fill those forms, so good matches show up under “Apply yourself” with a direct link."
          />
        </div>
      </Card>

      <TargetCompanies value={prefs.targetCompanies} onChange={(v) => set("targetCompanies", v)} />

      <Card title="Companies to avoid" description="Never apply to these (e.g. your current employer).">
        <TagInput value={prefs.excludedCompanies} onChange={(v) => set("excludedCompanies", v)} placeholder="Acme Corp" />
      </Card>

      <div className="sticky bottom-0 -mx-4 flex justify-end border-t border-slate-200 bg-slate-50/90 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-xl sm:border">
        <Button type="submit" disabled={saver.pending}>{saver.pending ? "Saving…" : "Save preferences"}</Button>
      </div>
      <NoticeBar notice={saver.notice} onClose={saver.clear} />
    </form>
  );
}

function TargetCompanies({
  value,
  onChange,
}: {
  value: Preferences["targetCompanies"];
  onChange: (v: Preferences["targetCompanies"]) => void;
}) {
  const [source, setSource] = useState<AtsSource>("greenhouse");
  const [slug, setSlug] = useState("");
  const [status, setStatus] = useState<{ kind: "ok" | "error" | "pending"; text: string } | null>(null);

  async function add() {
    let s = slug.trim();
    let src = source;
    const fromUrl = parseBoardUrl(s);
    if (fromUrl) {
      src = fromUrl.source;
      s = fromUrl.slug;
      setSource(src);
    }
    s = s.toLowerCase();
    if (!s) return;
    if (value.some((c) => c.source === src && c.slug === s)) {
      setStatus({ kind: "error", text: "Already in your list." });
      return;
    }
    setStatus({ kind: "pending", text: "Checking board…" });
    const res = await checkBoard(src, s);
    if (!res.ok) {
      setStatus({ kind: "error", text: res.error });
      return;
    }
    onChange([...value, { source: src, slug: s, name: res.companyName }]);
    setSlug("");
    setStatus({ kind: "ok", text: `Added. ${res.jobCount} open job${res.jobCount === 1 ? "" : "s"} right now.` });
  }

  return (
    <Card
      id="target-companies"
      title="Target companies"
      description="AutoApply checks these companies' job boards for new postings. Paste a careers-page URL or enter the board slug."
    >
      <div className="flex flex-col gap-2 sm:flex-row">
        <Select className="sm:w-40" value={source} onChange={(e) => setSource(e.target.value as AtsSource)}>
          {ATS_SOURCES.map((s) => (
            <option key={s} value={s}>
              {ATS_LABELS[s].label}
            </option>
          ))}
        </Select>
        <TextInput
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void add();
            }
          }}
          placeholder={`${ATS_LABELS[source].example}, or just the slug`}
        />
        <Button type="button" variant="secondary" onClick={() => void add()} disabled={status?.kind === "pending"}>
          Add company
        </Button>
      </div>
      {status && (
        <p
          className={cx(
            "mt-2 text-sm",
            status.kind === "ok" && "text-emerald-700",
            status.kind === "error" && "text-red-700",
            status.kind === "pending" && "text-slate-500",
          )}
        >
          {status.text}
        </p>
      )}

      <SuggestedCompanies value={value} onChange={onChange} />

      {value.length > 0 ? (
        <ul className="mt-4 divide-y divide-slate-100 rounded-lg border border-slate-200">
          {value.map((c) => (
            <li key={`${c.source}:${c.slug}`} className="flex items-center justify-between px-3 py-2 text-sm">
              <span>
                <span className="font-medium">{c.name || c.slug}</span>
                <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">
                  {ATS_LABELS[c.source].label}
                </span>
                <span className="ml-2 text-slate-400">{c.slug}</span>
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => onChange(value.filter((x) => !(x.source === c.source && x.slug === c.slug)))}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-4 text-sm text-slate-500">
          No companies yet. Tip: open a company's careers page. If the URL contains greenhouse.io, lever.co or
          ashbyhq.com, paste it above.
        </p>
      )}
      <p className="mt-3 text-xs text-slate-400">Remember to save your preferences after adding companies.</p>
    </Card>
  );
}

function SuggestedCompanies({
  value,
  onChange,
}: {
  value: Preferences["targetCompanies"];
  onChange: (v: Preferences["targetCompanies"]) => void;
}) {
  const [open, setOpen] = useState(false);
  const has = (c: { source: string; slug: string }) => value.some((v) => v.source === c.source && v.slug === c.slug);
  const missing = SWE_INTERN_COMPANIES.filter((c) => !has(c));

  return (
    <div className="mt-4 rounded-lg border border-brand-100 bg-brand-50/60 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm">
          <span className="font-medium">Suggested for SWE internships:</span>{" "}
          <span className="text-slate-600">
            {SWE_INTERN_COMPANIES.length} companies that hire software interns
            {missing.length === 0 ? ", all added ✓" : `, ${missing.length} not in your list`}
          </span>
        </p>
        <div className="flex gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen((o) => !o)}>
            {open ? "Hide" : "Browse"}
          </Button>
          {missing.length > 0 && (
            <Button type="button" size="sm" onClick={() => onChange([...value, ...missing])}>
              Add all {missing.length}
            </Button>
          )}
        </div>
      </div>
      {open && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {SWE_INTERN_COMPANIES.map((c) => {
            const added = has(c);
            return (
              <button
                key={`${c.source}:${c.slug}`}
                type="button"
                disabled={added}
                onClick={() => onChange([...value, c])}
                title={`${ATS_LABELS[c.source].label}: ${c.slug}`}
                className={cx(
                  "rounded-full border px-2.5 py-1 text-xs",
                  added
                    ? "cursor-default border-brand-200 bg-white text-brand-700"
                    : "border-slate-300 bg-white text-slate-700 hover:border-brand-500 hover:text-brand-700",
                )}
              >
                {added ? "✓ " : "+ "}
                {c.name}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Toggle({
  checked,
  onChange,
  title,
  description,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  title: string;
  description: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-200 p-3 hover:bg-slate-50">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="mt-0.5 h-4 w-4 accent-brand-600"
      />
      <span>
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs text-slate-500">{description}</span>
      </span>
    </label>
  );
}
