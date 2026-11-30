import { z } from "zod";

/**
 * Shapes of the JSON columns. Every user-editable setting lives here so that
 * adding a new option means: add it to the schema (with a default), then add
 * an input for it in the dashboard. Defaults keep old rows valid.
 */

export const LANGUAGE_LEVELS = ["Native", "Fluent", "Advanced", "Intermediate", "Basic"] as const;
export type LanguageLevel = (typeof LANGUAGE_LEVELS)[number];

export const profileSchema = z.object({
  firstName: z.string().trim().max(100).default(""),
  lastName: z.string().trim().max(100).default(""),
  preferredName: z.string().trim().max(100).default(""),
  email: z.string().trim().max(254).default(""),
  phone: z.string().trim().max(40).default(""),
  /** Legal (home) address: street line, e.g. "123 Main St". */
  addressLine1: z.string().trim().max(200).default(""),
  /** Apartment / suite / unit (optional). */
  addressLine2: z.string().trim().max(100).default(""),
  city: z.string().trim().max(100).default(""),
  region: z.string().trim().max(100).default(""), // state / province
  country: z.string().trim().max(100).default(""),
  postalCode: z.string().trim().max(20).default(""),
  linkedinUrl: z.string().trim().max(300).default(""),
  githubUrl: z.string().trim().max(300).default(""),
  portfolioUrl: z.string().trim().max(300).default(""),
  currentTitle: z.string().trim().max(150).default(""),
  currentCompany: z.string().trim().max(150).default(""),
  yearsExperience: z.coerce.number().min(0).max(70).nullable().default(null),
  /** Legacy free-text education line (kept for older profiles; the structured fields below are preferred). */
  highestEducation: z.string().trim().max(150).default(""),
  /** Current or most recent school, e.g. "University of Toronto". */
  school: z.string().trim().max(150).default(""),
  /** One of DEGREE_OPTIONS. */
  degree: z.string().trim().max(50).default(""),
  /** Field of study / major, e.g. "Computer Science". */
  major: z.string().trim().max(150).default(""),
  /** Expected or actual graduation, "YYYY-MM". */
  graduationDate: z
    .string()
    .trim()
    .regex(/^(\d{4}-(0[1-9]|1[0-2]))?$/, "Use YYYY-MM")
    .default(""),
  /** Optional, e.g. "3.45/4.0". Leave blank to not share it. */
  gpa: z.string().trim().max(20).default(""),
  /** Languages the candidate speaks, with how well. */
  languages: z
    .array(z.object({ language: z.string().trim().min(1).max(60), level: z.enum(LANGUAGE_LEVELS).default("Fluent") }))
    .max(20)
    .default([]),
  workAuthorization: z.string().trim().max(200).default(""), // e.g. "US citizen"
  requiresSponsorship: z.boolean().nullable().default(null),
  willingToRelocate: z.boolean().nullable().default(null),
  earliestStartDate: z.string().trim().max(100).default(""),
  summary: z.string().trim().max(4000).default(""),
  // Voluntary EEO questions: the user decides whether to answer or decline.
  eeo: z
    .object({
      gender: z.string().trim().max(100).default("Decline to self-identify"),
      race: z.string().trim().max(100).default("Decline to self-identify"),
      veteranStatus: z.string().trim().max(100).default("Decline to self-identify"),
      disabilityStatus: z.string().trim().max(100).default("Decline to self-identify"),
    })
    .default({
      gender: "Decline to self-identify",
      race: "Decline to self-identify",
      veteranStatus: "Decline to self-identify",
      disabilityStatus: "Decline to self-identify",
    }),
});
export type Profile = z.infer<typeof profileSchema>;

export const DEGREE_OPTIONS = ["High school", "Associate's", "Bachelor's", "Master's", "PhD", "MBA", "Other"] as const;

export const answerSchema = z.object({
  question: z.string().trim().min(1).max(500),
  answer: z.string().trim().max(5000),
  /** "ai" = drafted by the AI while filling an application and saved for reuse. */
  source: z.enum(["user", "ai"]).default("user"),
  /** AI-drafted answers stay flagged until the user reviews or edits them. */
  needsReview: z.boolean().default(false),
});
export const answersSchema = z.array(answerSchema).max(500).default([]);
export type Answer = z.infer<typeof answerSchema>;

/** Job boards AutoApply can read AND fill out automatically. */
export const ATS_SOURCES = ["greenhouse", "lever", "ashby"] as const;
export type AtsSource = (typeof ATS_SOURCES)[number];
/** "external" = postings from the community internship list on other systems (Workday, iCIMS...). */
export const JOB_SOURCES = [...ATS_SOURCES, "external"] as const;
export type JobSource = (typeof JOB_SOURCES)[number];

export const targetCompanySchema = z.object({
  source: z.enum(ATS_SOURCES),
  /** board token / company slug, e.g. "stripe" in boards.greenhouse.io/stripe */
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9._-]*$/, "Slug may contain letters, numbers, dot, dash, underscore")
    .max(100),
  name: z.string().trim().max(150).default(""),
});
export type TargetCompany = z.infer<typeof targetCompanySchema>;

export const REMOTE_OPTIONS = ["any", "remote", "hybrid", "onsite"] as const;
export const SENIORITY_OPTIONS = [
  "intern",
  "entry",
  "mid",
  "senior",
  "staff",
  "principal",
  "manager",
  "director",
] as const;

export const preferencesSchema = z.object({
  /** Job titles to look for, e.g. "Software Engineer". Matched against the posting title. */
  titles: z.array(z.string().trim().min(1).max(150)).max(50).default([]),
  /** Extra keywords that boost relevance (skills, domains). */
  keywords: z.array(z.string().trim().min(1).max(100)).max(100).default([]),
  /** Postings whose title contains any of these are dropped before scoring. */
  excludeKeywords: z.array(z.string().trim().min(1).max(100)).max(100).default([]),
  /** Acceptable locations ("New York", "Remote - US"). Empty = anywhere. */
  locations: z.array(z.string().trim().min(1).max(150)).max(50).default([]),
  remote: z.enum(REMOTE_OPTIONS).default("any"),
  seniority: z.array(z.enum(SENIORITY_OPTIONS)).default([]),
  /** Minimum yearly pay in CAD. Postings stating lower pay (converted to CAD) are dropped; unstated pay passes. */
  minSalary: z.coerce.number().int().min(0).nullable().default(null),
  /** Minimum hourly pay in CAD (internships usually state hourly rates). */
  minHourly: z.coerce.number().min(0).max(1000).nullable().default(null),
  /** Free-form guidance for the AI: what to prioritize, what to avoid. */
  priorities: z.string().trim().max(3000).default(""),
  targetCompanies: z.array(targetCompanySchema).max(500).default([]),
  /** Also search every company board in the shared internship directory (~260+, refreshed daily). */
  useDirectory: z.boolean().default(true),
  /** Also include internships on job sites AutoApply can't fill (Workday etc.), to apply to yourself. */
  includeExternalListings: z.boolean().default(true),
  excludedCompanies: z.array(z.string().trim().min(1).max(150)).max(500).default([]),
});
export type Preferences = z.infer<typeof preferencesSchema>;

export const APPLY_MODES = ["review", "auto"] as const;

export const automationSchema = z.object({
  enabled: z.boolean().default(false),
  /** review: user approves each match before it is applied to. auto: apply to anything above minScore. */
  mode: z.enum(APPLY_MODES).default("review"),
  /** 0-100. Matches scored below this are skipped. */
  minScore: z.coerce.number().int().min(0).max(100).default(70),
  /** Automatic attempts per day (auto mode). The highest-scoring queued matches go first. */
  maxApplicationsPerDay: z.coerce.number().int().min(1).max(100).default(10),
  discoveryIntervalHours: z.coerce.number().int().min(1).max(168).default(24),
  /** How many new postings the AI scores per search. Postings over the limit wait for the next search. */
  maxScoredPerSearch: z.coerce.number().int().min(1).max(500).default(40),
  /** Write a short tailored cover letter when a form has a cover-letter field. */
  generateCoverLetters: z.boolean().default(true),
});
export type Automation = z.infer<typeof automationSchema>;

export const APPLICATION_STATUSES = [
  "new", // discovered, waiting for AI scoring
  "skipped", // scored below threshold or filtered out
  "pending_review", // above threshold, waiting for user approval (review mode)
  "queued", // above threshold in auto mode: ranked pool, highest scores get today's slots first
  "approved", // queued for the applier
  "applying", // applier is working on it
  "dry_run", // filled but not submitted ("Ready to submit"): waiting for the user's Submit click
  "needs_attention", // applier could not finish (unknown required field, form error...)
  "captcha", // filled, but the site showed a captcha: user finishes it via "Finish in browser"
  "manual", // good match on a site AutoApply can't fill (Workday etc.): user applies via the link
  "applied", // submitted
  "failed", // unexpected error
  "dismissed", // user rejected it
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

/** A field the applier filled, kept so the user can see exactly what was sent. */
export const filledFieldSchema = z.object({
  label: z.string(),
  value: z.string(),
});
export type FilledField = z.infer<typeof filledFieldSchema>;

/** Live progress of a running job search (written by the worker, shown in the dashboard). */
export type SearchProgress = { phase: "boards" | "saving"; done: number; total: number; startedAt: string };

/** The answers shown in a dry run, replayed exactly when the user clicks Submit. */
export type ReviewedPlan = {
  fields: { label: string; kind: string; values: string[] }[];
  coverLetter: string | null;
};
