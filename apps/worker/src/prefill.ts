/**
 * Deterministic answers for standard application fields, straight from the profile,
 * plus exact matches against saved answers. Whatever this covers doesn't need an AI
 * call. Returns null when unsure, and the field then goes to the AI as before.
 */
import type { CandidateContext } from "./llm";

export type PrefillField = {
  kind: string;
  label: string;
  inputType?: string;
  placeholder?: string;
  /** id / name / autocomplete attributes, lowercased */
  attrs?: string;
  options?: { label: string }[];
};

const DECLINE_OPTION = /decline|prefer not|don.?t wish|do not wish|not to (answer|disclose|say|self)|choose not|i don.?t want|i do not want/i;
/**
 * Country questions about where the candidate lives (not citizenship / work authorization,
 * which the AI handles from the work-authorization profile text).
 */
function isResidenceCountry(L: string) {
  if (!/\bcountry\b/.test(L)) return false;
  if (/citizen|nationality|authori[sz]ed|sponsor|visa|permit|work in|eligible|passport|born/.test(L)) return false;
  return /^country\b|resid|live|located|based|current|where/.test(L);
}

const normQ = (q: string) => q.toLowerCase().replace(/\(required\)|\*/g, "").replace(/[^a-z0-9]+/g, " ").trim();

function pickOption(options: { label: string }[], wanted: string): string | null {
  if (!wanted) return null;
  if (DECLINE_OPTION.test(wanted)) return options.find((o) => DECLINE_OPTION.test(o.label))?.label ?? null;
  const w = normQ(wanted);
  const exact = options.find((o) => normQ(o.label) === w);
  if (exact) return exact.label;
  const starts = options.filter((o) => normQ(o.label).startsWith(w) || w.startsWith(normQ(o.label)));
  return starts.length === 1 ? starts[0]!.label : null; // ambiguous -> let the AI decide
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Graduation date ("YYYY-MM") in whatever format the field expects. */
function formatGraduation(ym: string, f: PrefillField): string {
  const [y, m] = ym.split("-") as [string, string];
  const ph = (f.placeholder ?? "").toLowerCase();
  if (/\byear\b/.test(normQ(f.label)) && !/month/.test(normQ(f.label))) return y;
  if (f.inputType === "date" || /yyyy-mm-dd/.test(ph)) return `${y}-${m}-01`;
  if (f.inputType === "month" || /yyyy-mm/.test(ph)) return `${y}-${m}`;
  if (/mm\/dd\/yyyy/.test(ph)) return `${m}/01/${y}`;
  if (/dd\/mm\/yyyy/.test(ph)) return `01/${m}/${y}`;
  if (/mm\/yyyy/.test(ph)) return `${m}/${y}`;
  if (/^yyyy$/.test(ph.trim())) return y;
  // Date pickers ("Pick date...") and other "... date" fields usually only accept US-style dates.
  if (/date/.test(ph) || /\bdate\b/.test(normQ(f.label))) return `${m}/01/${y}`;
  return `${MONTHS[Number(m) - 1]} ${y}`;
}

/** Ways forms name each degree level, most specific first. */
const DEGREE_ALIASES: Record<string, string[]> = {
  "Bachelor's": ["Bachelor's Degree", "Bachelor's", "Bachelors", "Bachelor", "Bachelor of Science", "BS", "BSc", "B.S.", "BA", "Undergraduate/Bachelors", "Undergraduate"],
  "Master's": ["Master's Degree", "Master's", "Masters", "Master", "MS", "MSc", "M.S."],
  PhD: ["PhD", "Ph.D.", "Doctorate", "Doctoral"],
  MBA: ["MBA", "Master of Business Administration"],
  "Associate's": ["Associate's Degree", "Associate's", "Associates", "Associate"],
  "High school": ["High School Diploma", "High School", "Secondary"],
};

/** Profile-backed value(s) for a field, by label/attributes. Several values = alternatives to try. */
function profileValue(f: PrefillField, c: CandidateContext): string | string[] | null {
  const p = c.profile;
  const L = normQ(f.label);
  const A = f.attrs ?? "";
  const has = (re: RegExp) => re.test(L);

  // "Date" on a signed form (self-identification, attestations): today.
  if (has(/^(today s )?date$|^(signature|signed|signing) date$|^date (signed|of signature)$/)) {
    const d = new Date();
    return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${d.getFullYear()}`;
  }

  // Desired pay: from the minimums on the Preferences tab (CAD), as a plain number.
  if (has(/\b(salary|compensation|pay|wage|rate)\b/) && has(/desired|expect|expectation|requirement|looking for|minimum|target/)) {
    const pr = c.preferences;
    const yearly = pr.minSalary ?? (pr.minHourly != null ? Math.round(pr.minHourly * 2080) : null);
    const hourly = pr.minHourly ?? (pr.minSalary != null ? Math.round(pr.minSalary / 2080) : null);
    const v = has(/hour|hourly/) ? hourly : has(/month/) ? (yearly != null ? Math.round(yearly / 12) : null) : yearly;
    // Asked for the currency too ("desired annual salary & currency"): the minimums are CAD.
    if (v != null && !f.options?.length) return has(/currenc/) ? `${v} CAD` : String(v);
  }

  // Education (checked before generic matches like "location").
  if (has(/graduat/) && p.graduationDate) return formatGraduation(p.graduationDate, f);
  if (has(/\bgpa\b|grade point/)) return p.gpa || null;
  if (has(/\bdegree\b/) && p.degree) return DEGREE_ALIASES[p.degree] ?? [p.degree];
  if (has(/\b(major|discipline|field of study|area of study|concentration)\b/)) return p.major || null;
  if (has(/\b(school|university|college|institution)\b/) && !has(/high school/)) return p.school || null;

  // Voluntary self-identification: use the candidate's stated choices.
  if (f.options?.length) {
    if (has(/\bgender\b/)) return p.eeo.gender;
    if (has(/\b(race|ethnicity)\b/)) return p.eeo.race;
    if (has(/\bveteran\b/)) return p.eeo.veteranStatus;
    // Some forms (the US CC-305) only say "Please check one of the boxes below": tell by the choices.
    if (has(/\bdisabilit/) || f.options.some((o) => /\bdisabilit/i.test(o.label))) return p.eeo.disabilityStatus;
    if (isResidenceCountry(L)) return p.country;
    return null;
  }

  if (f.inputType === "email" || has(/\be ?mail\b/)) return p.email;

  // Apartment / unit fields that don't say "address".
  if (has(/^(apt|apartment|suite|unit)\b/) || /address-line2/.test(A)) return p.addressLine2 || null;
  // Legal / home address (after email, so "email address" never lands here).
  if (/\baddress\b/.test(L) && !/\b(web|ip|url|website|wallet)\b/.test(L)) {
    if (has(/address line ?2|\b(apt|apartment|suite|unit)\b/) || /address-line2|address2/.test(A)) return p.addressLine2 || null;
    if (has(/address line ?1|street/) || /address-line1|address1|street/.test(A)) return p.addressLine1 || null;
    if (has(/^((legal|home|mailing|residential|current|permanent|full|street|your) )*address$/) && p.addressLine1) {
      const street = [p.addressLine1, p.addressLine2].filter(Boolean).join(", ");
      const regionPostal = [p.region, p.postalCode].filter(Boolean).join(" ");
      return [street, p.city, regionPostal, p.country].filter(Boolean).join(", ");
    }
  }
  if (has(/\bext(ension)?\b/)) return null; // "Phone Extension" is not the phone number
  if (f.inputType === "tel" || has(/\b(phone|mobile|cell)\b/)) return p.phone;
  if (has(/linkedin/)) return p.linkedinUrl;
  if (has(/github/)) return p.githubUrl;
  if (has(/\b(portfolio|personal (web)?site|website)\b/)) return p.portfolioUrl;
  if (has(/^preferred (first )?name/)) return p.preferredName || p.firstName;
  if (has(/^(legal )?first name|^given name/) || /first_?name|given-name/.test(A)) return p.firstName;
  if (has(/^(legal )?last name|^family name|^surname/) || /last_?name|family-name/.test(A)) return p.lastName;
  if (has(/^(full |legal |your )?name$|^full (legal )?name$/) || /(^| )name( |$)|full_?name/.test(A))
    return [p.firstName, p.lastName].filter(Boolean).join(" ");
  if (has(/^(current|most recent) (company|employer)/)) return p.currentCompany;
  if (has(/^(current|most recent) (job )?title/)) return p.currentTitle;
  if (has(/^(current )?location$|^where are you (currently )?(located|based)|^location city$/))
    return [p.city, p.region, p.country].filter(Boolean).join(", ");
  if (has(/^city$/)) return p.city;
  if (has(/^(state|province)/)) return p.region;
  if (isResidenceCountry(L)) return p.country;
  if (has(/\b(postal|zip) ?code\b/)) return p.postalCode;
  return null;
}

/** Saved answer whose question matches this field's label exactly (normalized). */
function savedAnswer(f: PrefillField, c: CandidateContext): string | null {
  const L = normQ(f.label);
  if (L.length < 8) return null;
  return c.answers.find((a) => a.answer.trim() && normQ(a.question) === L)?.answer ?? null;
}

export function prefill(f: PrefillField, c: CandidateContext): { values: string[]; basis: "profile" | "saved_answer" } | null {
  if (f.kind === "file") return null;
  for (const [basis, raw] of [
    ["profile", profileValue(f, c)],
    ["saved_answer", savedAnswer(f, c)],
  ] as const) {
    const candidates = (Array.isArray(raw) ? raw : [raw]).filter((v): v is string => Boolean(v?.trim()));
    if (!candidates.length) continue;
    if (f.options?.length) {
      for (const v of candidates) {
        const opt = pickOption(f.options, v);
        if (opt) return { values: [opt], basis };
      }
      // Search-as-you-type dropdowns only show part of their list until you type, so let
      // the filler type the value and pick the closest suggestion (verified afterwards).
      if (f.kind === "combobox") return { values: [candidates[0]!.trim()], basis };
      continue;
    }
    if (f.kind === "checkbox" || f.kind === "checkbox_group") continue; // leave to the AI
    return { values: [candidates[0]!.trim()], basis };
  }
  return null;
}
