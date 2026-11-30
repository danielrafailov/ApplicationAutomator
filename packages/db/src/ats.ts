/**
 * Fetchers for the public job-board APIs of applicant tracking systems.
 * These are official, unauthenticated, read-only endpoints that the ATS vendors
 * publish so companies can embed job listings, so no scraping is involved.
 */
import type { AtsSource, JobSource } from "./types";

export type NormalizedJob = {
  source: JobSource;
  /** Set for postings known to be internships even when the title doesn't say so. */
  seniorityHint?: "intern";
  companySlug: string;
  externalId: string;
  companyName: string;
  title: string;
  location: string;
  isRemote: boolean | null;
  department: string | null;
  url: string;
  applyUrl: string;
  descriptionText: string;
  compensation: string | null;
  postedAt: Date | null;
};

const UA = "AutoApplyBot/0.1 (+job discovery via public ATS job-board APIs)";

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": UA },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) throw new BoardNotFoundError(url);
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return (await res.json()) as T;
}

export class BoardNotFoundError extends Error {
  constructor(url: string) {
    super(`Job board not found: ${url}`);
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

function decodeEntities(s: string) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z#0-9]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|h[1-6]|li|ul|ol|tr)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "• ")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

function titleCase(slug: string) {
  return slug.replace(/[-_.]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

// ---------- Workday (single posting from a pasted link) ----------
export const isWorkdayLink = (url: string) => /^https:\/\/[^/]+\.myworkday(jobs|site)\.com\//i.test(url);

/**
 * Parses a Workday posting URL, e.g.
 *   https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/US-CA-Santa-Clara/Intern_JR1990/apply
 *   https://wd3.myworkdaysite.com/en-US/recruiting/acme/External/job/Toronto/Intern_R-123
 * Returns the canonical job-page URL (no /apply…, no query) and the parts of the
 * public "cxs" JSON endpoint that serves the posting.
 */
export function parseWorkdayLink(raw: string) {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || !/\.myworkday(jobs|site)\.com$/i.test(u.hostname)) return null;
  const segs = u.pathname.split("/").filter(Boolean);
  const jobAt = segs.indexOf("job");
  if (jobAt < 1) return null;
  let end = segs.indexOf("apply", jobAt);
  if (end < 0) end = segs.length;
  const jobSegs = segs.slice(jobAt + 1, end);
  if (!jobSegs.length) return null;
  const before = segs.slice(0, jobAt).filter((s) => !/^[a-z]{2}-[A-Z]{2}$/.test(s)); // drop locale
  let tenant: string;
  let site: string;
  if (/\.myworkdaysite\.com$/i.test(u.hostname)) {
    // /recruiting/{tenant}/{site}/job/…
    const r = before.indexOf("recruiting");
    if (r < 0 || before.length < r + 3) return null;
    tenant = before[r + 1]!;
    site = before[r + 2]!;
  } else {
    tenant = u.hostname.split(".")[0]!;
    site = before[before.length - 1]!;
    if (!site) return null;
  }
  const slug = jobSegs[jobSegs.length - 1]!;
  const reqId = slug.match(/_([A-Za-z0-9-]+)$/)?.[1] ?? null;
  return {
    jobUrl: `${u.origin}/${segs.slice(0, end).join("/")}`,
    cxsUrl: `${u.origin}/wday/cxs/${tenant}/${site}/job/${jobSegs.join("/")}`,
    tenant: tenant.toLowerCase(),
    reqId,
    titleGuess: titleCase(slug.replace(/_[A-Za-z0-9-]+$/, "")),
  };
}

type WdPosting = {
  jobPostingInfo?: {
    title?: string;
    location?: string;
    jobDescription?: string;
    jobReqId?: string;
    timeType?: string;
    remoteType?: string;
    startDate?: string;
    canApply?: boolean;
  };
  hiringOrganization?: { name?: string };
};

/**
 * One Workday posting from a pasted link. Reads Workday's public job JSON for the
 * title, company and description; if that fails, falls back to what the URL says.
 */
export async function fetchWorkdayPosting(
  raw: string,
): Promise<(NormalizedJob & { canApply: boolean | null; detailsFound: boolean }) | null> {
  const p = parseWorkdayLink(raw);
  if (!p) return null;
  let info: WdPosting = {};
  try {
    info = await getJson<WdPosting>(p.cxsUrl);
  } catch {
    // Private tenant, rate limit, or a URL shape we don't know: fall back to the URL.
  }
  const j = info.jobPostingInfo ?? {};
  const company =
    info.hiringOrganization?.name?.trim() || (p.tenant.length <= 3 ? p.tenant.toUpperCase() : titleCase(p.tenant));
  const location = j.location?.trim() ?? "";
  const facts = [
    j.timeType ? `Time type: ${j.timeType}` : "",
    j.remoteType ? `Remote type: ${j.remoteType}` : "",
    j.jobDescription ? htmlToText(j.jobDescription) : "(Description not available; added from a pasted Workday link.)",
  ].filter(Boolean);
  return {
    source: "external",
    companySlug: p.tenant,
    externalId: `link:${j.jobReqId ?? p.reqId ?? p.jobUrl}`,
    companyName: company,
    title: j.title?.trim() || p.titleGuess,
    location,
    isRemote: /remote/i.test(`${location} ${j.remoteType ?? ""}`) || null,
    department: null,
    url: p.jobUrl,
    applyUrl: p.jobUrl,
    descriptionText: facts.join("\n\n"),
    compensation: null,
    postedAt: j.startDate ? new Date(j.startDate) : null,
    canApply: j.canApply ?? null,
    detailsFound: Boolean(j.title),
  };
}

// ---------- Greenhouse ----------
type GhJob = {
  id: number;
  title: string;
  updated_at?: string;
  first_published?: string;
  location?: { name?: string };
  absolute_url: string;
  content?: string;
  departments?: { name: string }[];
};

async function fetchGreenhouse(slug: string, companyName?: string): Promise<NormalizedJob[]> {
  const base = `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}`;
  const [{ jobs }, board] = await Promise.all([
    getJson<{ jobs: GhJob[] }>(`${base}/jobs?content=true`),
    companyName ? Promise.resolve({ name: companyName }) : getJson<{ name?: string }>(base).catch(() => ({ name: "" })),
  ]);
  const name = companyName || board.name || titleCase(slug);
  return jobs.map((j) => {
    const location = j.location?.name ?? "";
    // The embeddable application form works for every Greenhouse company, even those whose
    // hosted job page redirects to their own careers site.
    const hosted = `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(slug)}&token=${j.id}`;
    return {
      source: "greenhouse" as const,
      companySlug: slug,
      externalId: String(j.id),
      companyName: name,
      title: j.title.trim(),
      location,
      isRemote: /remote/i.test(location) ? true : null,
      department: j.departments?.[0]?.name ?? null,
      url: j.absolute_url,
      applyUrl: hosted,
      descriptionText: htmlToText(decodeEntities(j.content ?? "")),
      compensation: null,
      postedAt: j.first_published ? new Date(j.first_published) : j.updated_at ? new Date(j.updated_at) : null,
    };
  });
}

// ---------- Lever ----------
type LeverJob = {
  id: string;
  text: string;
  categories?: { location?: string; team?: string; commitment?: string; allLocations?: string[] };
  workplaceType?: "remote" | "hybrid" | "on-site" | "unspecified";
  hostedUrl: string;
  applyUrl: string;
  descriptionPlain?: string;
  lists?: { text: string; content: string }[];
  additionalPlain?: string;
  createdAt?: number;
  salaryRange?: { min?: number; max?: number; currency?: string; interval?: string };
};

async function fetchLever(slug: string, companyName?: string): Promise<NormalizedJob[]> {
  const jobs = await getJson<LeverJob[]>(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json`);
  const name = companyName || titleCase(slug);
  return jobs.map((j) => {
    const lists = (j.lists ?? []).map((l) => `${l.text}\n${htmlToText(l.content)}`).join("\n\n");
    const sr = j.salaryRange;
    return {
      source: "lever" as const,
      companySlug: slug,
      externalId: j.id,
      companyName: name,
      title: j.text.trim(),
      location: j.categories?.allLocations?.join(" / ") || j.categories?.location || "",
      isRemote: j.workplaceType === "remote" ? true : j.workplaceType === "on-site" ? false : null,
      department: j.categories?.team ?? null,
      url: j.hostedUrl,
      applyUrl: j.applyUrl,
      descriptionText: [j.descriptionPlain, lists, j.additionalPlain].filter(Boolean).join("\n\n").trim(),
      compensation:
        sr && (sr.min || sr.max) ? `${sr.currency ?? ""} ${sr.min ?? "?"}–${sr.max ?? "?"} ${sr.interval ?? ""}`.trim() : null,
      postedAt: j.createdAt ? new Date(j.createdAt) : null,
    };
  });
}

// ---------- Ashby ----------
type AshbyJob = {
  id: string;
  title: string;
  location?: string;
  secondaryLocations?: { location?: string }[];
  department?: string;
  isRemote?: boolean;
  workplaceType?: string;
  descriptionPlain?: string;
  publishedAt?: string;
  jobUrl: string;
  applyUrl?: string;
  isListed?: boolean;
  compensation?: { compensationTierSummary?: string | null };
};

async function fetchAshby(slug: string, companyName?: string): Promise<NormalizedJob[]> {
  const { jobs } = await getJson<{ jobs: AshbyJob[] }>(
    `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`,
  );
  const name = companyName || titleCase(slug);
  return jobs
    .filter((j) => j.isListed !== false)
    .map((j) => ({
      source: "ashby" as const,
      companySlug: slug,
      externalId: j.id,
      companyName: name,
      title: j.title.trim(),
      location: [j.location, ...(j.secondaryLocations ?? []).map((l) => l.location)].filter(Boolean).join(" / "),
      isRemote: j.isRemote ?? (j.workplaceType ? j.workplaceType.toLowerCase() === "remote" : null),
      department: j.department ?? null,
      url: j.jobUrl,
      applyUrl: j.applyUrl ?? `${j.jobUrl.replace(/\/$/, "")}/application`,
      descriptionText: j.descriptionPlain ?? "",
      compensation: j.compensation?.compensationTierSummary ?? null,
      postedAt: j.publishedAt ? new Date(j.publishedAt) : null,
    }));
}

export async function fetchBoard(source: AtsSource, slug: string, companyName?: string): Promise<NormalizedJob[]> {
  switch (source) {
    case "greenhouse":
      return fetchGreenhouse(slug, companyName);
    case "lever":
      return fetchLever(slug, companyName);
    case "ashby":
      return fetchAshby(slug, companyName);
  }
}

export const ATS_LABELS: Record<AtsSource, { label: string; example: string }> = {
  greenhouse: { label: "Greenhouse", example: "boards.greenhouse.io/<slug>" },
  lever: { label: "Lever", example: "jobs.lever.co/<slug>" },
  ashby: { label: "Ashby", example: "jobs.ashbyhq.com/<slug>" },
};

/** Turn a pasted careers URL into {source, slug} when possible. */
export function parseBoardUrl(input: string): { source: AtsSource; slug: string } | null {
  const s = input.trim();
  const patterns: [AtsSource, RegExp][] = [
    ["greenhouse", /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board\?for=)?([a-z0-9._-]+)/i],
    ["greenhouse", /boards-api\.greenhouse\.io\/v1\/boards\/([a-z0-9._-]+)/i],
    ["lever", /jobs\.(?:eu\.)?lever\.co\/([a-z0-9._-]+)/i],
    ["ashby", /jobs\.ashbyhq\.com\/([a-z0-9._%-]+)/i],
  ];
  for (const [source, re] of patterns) {
    const m = s.match(re);
    if (m?.[1]) return { source, slug: decodeURIComponent(m[1]).toLowerCase() };
  }
  return null;
}
