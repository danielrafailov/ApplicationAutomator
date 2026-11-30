/**
 * The community-maintained SWE internship list (SimplifyJobs on GitHub): thousands of
 * active internships across every applicant tracking system, updated many times a day.
 *
 * Used two ways:
 *  1. To discover company job boards on Greenhouse/Lever/Ashby. Those boards are then
 *     read directly through their official APIs and can be auto-applied to.
 *  2. As a source of postings on other systems (Workday, iCIMS, Oracle...), which
 *     AutoApply can't fill. They're surfaced for the user to apply to themselves.
 *
 * The repository has no open-source license, so this source is for personal use.
 * Get Simplify's permission before relying on it in a public product.
 */
import type { NormalizedJob } from "@autoapply/db/ats";
import type { AtsSource } from "@autoapply/db";
import { log } from "../log";

const FEED_URL =
  process.env.COMMUNITY_FEED_URL ||
  "https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/.github/scripts/listings.json";
const CACHE_MS = 30 * 60_000;
/** Ignore listings older than this. Stale "active" entries are usually closed. */
const MAX_AGE_DAYS = Number(process.env.COMMUNITY_MAX_AGE_DAYS || 120);
/** Categories that are never software roles. */
const SKIP_CATEGORIES = new Set(["Hardware", "Product", "Product Management"]);

type Listing = {
  id: string;
  company_name: string;
  title: string;
  url: string;
  locations?: string[];
  category?: string;
  terms?: string[];
  sponsorship?: string;
  degrees?: string[];
  active: boolean;
  is_visible?: boolean;
  date_posted?: number;
};

let cache: { at: number; listings: Listing[] } | null = null;

export async function getCommunityListings(): Promise<Listing[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.listings;
  const res = await fetch(FEED_URL, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`community feed ${res.status}`);
  const all = (await res.json()) as Listing[];
  const cutoff = Date.now() / 1000 - MAX_AGE_DAYS * 86400;
  const listings = all.filter(
    (l) => l.active && l.is_visible !== false && (l.date_posted ?? 0) > cutoff && !SKIP_CATEGORIES.has(l.category ?? ""),
  );
  cache = { at: Date.now(), listings };
  log.info(`community feed: ${listings.length} active listings (of ${all.length})`);
  return listings;
}

/** Which supported job board (if any) a posting URL belongs to. */
export function boardFromUrl(url: string): { source: AtsSource; slug: string } | null {
  let m: RegExpMatchArray | null;
  if ((m = url.match(/greenhouse\.io\/embed\/job_app\?for=([a-z0-9._-]+)/i))) return { source: "greenhouse", slug: m[1]!.toLowerCase() };
  if ((m = url.match(/(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/([a-z0-9._-]+)/i)) && m[1] !== "embed")
    return { source: "greenhouse", slug: m[1]!.toLowerCase() };
  if ((m = url.match(/jobs\.(?:eu\.)?lever\.co\/([a-z0-9._-]+)/i))) return { source: "lever", slug: m[1]!.toLowerCase() };
  if ((m = url.match(/jobs\.ashbyhq\.com\/([a-z0-9._%-]+)/i)))
    return { source: "ashby", slug: decodeURIComponent(m[1]!).toLowerCase() };
  return null;
}

/** Distinct Greenhouse/Lever/Ashby boards referenced by active listings. */
export async function communityBoards(): Promise<{ source: AtsSource; slug: string; companyName: string }[]> {
  const boards = new Map<string, { source: AtsSource; slug: string; companyName: string }>();
  for (const l of await getCommunityListings()) {
    const b = boardFromUrl(l.url);
    if (b) boards.set(`${b.source}:${b.slug}`, { ...b, companyName: l.company_name });
  }
  return [...boards.values()];
}

function atsName(url: string) {
  try {
    const h = new URL(url).hostname;
    if (h.includes("myworkdayjobs")) return "Workday";
    if (h.includes("icims")) return "iCIMS";
    if (h.includes("oraclecloud")) return "Oracle";
    if (h.includes("smartrecruiters")) return "SmartRecruiters";
    if (h.includes("workable")) return "Workable";
    if (h.includes("taleo")) return "Taleo";
    if (h.includes("successfactors")) return "SuccessFactors";
    return h.replace(/^www\./, "");
  } catch {
    return "company site";
  }
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "company";

/**
 * Postings that are NOT on Greenhouse/Lever/Ashby. (Those are read straight from the
 * company boards instead, which gives full descriptions and auto-apply.)
 */
export async function externalCommunityJobs(): Promise<NormalizedJob[]> {
  const out: NormalizedJob[] = [];
  for (const l of await getCommunityListings()) {
    if (boardFromUrl(l.url)) continue;
    const ats = atsName(l.url);
    const facts = [
      `Applications are handled on ${ats}.`,
      l.terms?.length ? `Term: ${l.terms.join(", ")}` : "",
      l.degrees?.length ? `Degree level: ${l.degrees.join(", ")}` : "",
      l.sponsorship ? `Visa sponsorship: ${l.sponsorship}` : "",
      l.category ? `Category: ${l.category}` : "",
      "(Full description not available. This listing comes from a community-maintained internship list.)",
    ].filter(Boolean);
    out.push({
      source: "external",
      seniorityHint: "intern",
      companySlug: slugify(l.company_name),
      externalId: l.id,
      companyName: l.company_name,
      title: l.title.trim(),
      location: (l.locations ?? []).join(" / "),
      isRemote: (l.locations ?? []).some((x) => /remote/i.test(x)) || null,
      department: l.category ?? null,
      url: l.url,
      applyUrl: l.url,
      descriptionText: facts.join("\n"),
      compensation: null,
      postedAt: l.date_posted ? new Date(l.date_posted * 1000) : null,
    });
  }
  return out;
}
