import type { NormalizedJob } from "@autoapply/db/ats";
import { formatPay, meetsMinimumPay, parsePay, payCurrency, type Preferences } from "@autoapply/db";

const DEGREE_WORDS = /^(phd|ph\.d\.?|master'?s|masters|ms|msc|mba)$/i;
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9+#]+/g, " ").trim();
const words = (s: string) => norm(s).split(" ").filter(Boolean);
const containsWord = (haystack: string, needle: string) =>
  ` ${norm(haystack)} `.includes(` ${norm(needle)} `);

type Seniority = Preferences["seniority"][number];

/**
 * Best-effort seniority level from a job title. Titles with no level marker
 * ("Software Engineer, Backend") are treated as mid-level, which is what they
 * almost always are.
 */
export function detectSeniority(title: string): Seniority {
  const t = title.toLowerCase();
  if (/\b(intern|interns|internship|co-?op|apprentice(ship)?)\b/.test(t)) return "intern";
  if (/\b(director|vp|vice president|head of)\b/.test(t)) return "director";
  if (/\b(manager|mgr)\b/.test(t) && !/\bproduct manager\b/.test(t)) return "manager";
  if (/\bprincipal\b/.test(t)) return "principal";
  if (/\b(staff|lead)\b/.test(t)) return "staff";
  if (/\b(senior|sr\.?)\b|\b(engineer|developer)\s+(iii|iv|3|4)\b/.test(t)) return "senior";
  if (/\b(new grad(uate)?|university grad(uate)?|graduate|entry[- ]level|junior|jr\.?|early career|associate)\b|\b(engineer|developer)\s+(i|1)\b/.test(t))
    return "entry";
  return "mid";
}

function looksRemote(job: NormalizedJob) {
  return job.isRemote === true || /\bremote\b/i.test(job.location) || /\bremote\b/i.test(job.title);
}

/**
 * Cheap, deterministic pre-filter applied before any AI scoring, so the LLM only
 * sees postings that pass the user's explicit rules. Returns a reason when rejected.
 */
export function prefilter(job: NormalizedJob, prefs: Preferences): string | null {
  if (prefs.excludedCompanies.some((c) => norm(c) === norm(job.companyName) || norm(c) === norm(job.companySlug))) {
    return "excluded company";
  }

  // Community-list postings are internships even if the title doesn't say "Intern".
  const matchTitle =
    job.seniorityHint === "intern" && detectSeniority(job.title) !== "intern" ? `${job.title} Intern` : job.title;

  if (prefs.seniority.length) {
    const level = job.seniorityHint ?? detectSeniority(job.title);
    if (!prefs.seniority.includes(level)) return `seniority is ${level}`;
  }

  if (prefs.titles.length) {
    const titleWords = new Set(words(matchTitle));
    const match = prefs.titles.some((t) => words(t).every((w) => titleWords.has(w)));
    if (!match) return "title doesn't match";
  }

  // "PhD"/"Master's" excludes are meant for grad-only roles, so a title that is also
  // open to undergrads ("BS/MS/PhD Intern") is kept.
  const openToUndergrads = /\b(bs|ba|bsc|bachelor'?s?|undergrad(uate)?)\b/i.test(job.title);
  const excluded = prefs.excludeKeywords.find(
    (k) => containsWord(job.title, k) && !(openToUndergrads && DEGREE_WORDS.test(k)),
  );
  if (excluded) return `title contains "${excluded}"`;

  if (prefs.minHourly != null || prefs.minSalary != null) {
    const pay = parsePay(job.compensation, job.descriptionText);
    if (!meetsMinimumPay(pay, job.location, { hourly: prefs.minHourly, yearly: prefs.minSalary })) {
      return `pay ${formatPay(pay!, payCurrency(pay!, job.location))} is below your minimum (CAD)`;
    }
  }

  const remote = looksRemote(job);
  if (prefs.remote === "remote" && !remote) return "not remote";

  if (prefs.locations.length) {
    const remoteOk = remote && prefs.remote !== "onsite";
    const locMatch = prefs.locations.some(
      (l) => norm(job.location).includes(norm(l)) || (norm(l) === "remote" && remote),
    );
    if (!locMatch && !remoteOk) return "location doesn't match";
  }

  return null;
}
