import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import {
  APPLICATION_STATUSES,
  ATS_SOURCES,
  JOB_SOURCES,
  type Answer,
  type Automation,
  type FilledField,
  type Preferences,
  type Profile,
  type ReviewedPlan,
  type SearchProgress,
} from "./types";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    username: text("username").notNull(),
    passwordHash: text("password_hash").notNull(),
    onboardingCompletedAt: timestamp("onboarding_completed_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("users_email_idx").on(sql`lower(${t.email})`),
    uniqueIndex("users_username_idx").on(sql`lower(${t.username})`),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    /** sha256 of the cookie token; the raw token is never stored */
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

export const profiles = pgTable("profiles", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  data: jsonb("data").$type<Profile>().notNull(),
  answers: jsonb("answers").$type<Answer[]>().notNull().default([]),
  resumeFileName: text("resume_file_name"),
  resumeMimeType: text("resume_mime_type"),
  resumeData: bytea("resume_data"),
  /** Plain text extracted from the resume, fed to the AI */
  resumeText: text("resume_text"),
  ...timestamps,
});

export const preferences = pgTable("preferences", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  data: jsonb("data").$type<Preferences>().notNull(),
  automation: jsonb("automation").$type<Automation>().notNull(),
  lastDiscoveryAt: timestamp("last_discovery_at", { withTimezone: true }),
  /** Set while a search runs; cleared when it finishes. */
  searchProgress: jsonb("search_progress").$type<SearchProgress>(),
  ...timestamps,
});

export const atsSourceEnum = pgEnum("ats_source", JOB_SOURCES);
export const directorySourceEnum = pgEnum("directory_source", ATS_SOURCES);

/**
 * Shared directory of company job boards that post SWE internships. Built automatically
 * from the community internship list plus the curated preset, refreshed daily.
 */
export const boardDirectory = pgTable(
  "board_directory",
  {
    source: directorySourceEnum("source").notNull(),
    slug: text("slug").notNull(),
    companyName: text("company_name").notNull(),
    origin: text("origin").notNull().default("community"), // "preset" | "community"
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastSeenInFeedAt: timestamp("last_seen_in_feed_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("board_directory_pk").on(t.source, t.slug)],
);

/** Postings are global (shared across users) and deduplicated per source. */
export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: atsSourceEnum("source").notNull(),
    companySlug: text("company_slug").notNull(),
    externalId: text("external_id").notNull(),
    companyName: text("company_name").notNull(),
    title: text("title").notNull(),
    location: text("location").notNull().default(""),
    isRemote: boolean("is_remote"),
    department: text("department"),
    url: text("url").notNull(),
    applyUrl: text("apply_url").notNull(),
    descriptionText: text("description_text").notNull().default(""),
    compensation: text("compensation"),
    postedAt: timestamp("posted_at", { withTimezone: true }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("jobs_source_ext_idx").on(t.source, t.companySlug, t.externalId)],
);

export const applicationStatusEnum = pgEnum("application_status", APPLICATION_STATUSES);

/** One row per (user, job): the whole lifecycle from discovered to applied. */
export const applications = pgTable(
  "applications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    status: applicationStatusEnum("status").notNull().default("new"),
    score: integer("score"),
    scoreReasons: text("score_reasons"),
    /** Human-readable explanation when status is needs_attention / failed / skipped */
    statusDetail: text("status_detail"),
    filledFields: jsonb("filled_fields").$type<FilledField[]>(),
    coverLetter: text("cover_letter"),
    /** Answers from the last dry run, replayed exactly on Submit. */
    reviewedPlan: jsonb("reviewed_plan").$type<ReviewedPlan>(),
    /** Set when the user clicks Submit on a reviewed (dry-run) application. */
    submitRequested: boolean("submit_requested").notNull().default(false),
    screenshot: bytea("screenshot"),
    attempts: integer("attempts").notNull().default(0),
    /** 0-100 while the form filler works on this application, with the current step. */
    progress: integer("progress"),
    progressStep: text("progress_step"),
    /** When the auto-apply dispatcher took this from the queue (counts toward the daily limit). */
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [
    uniqueIndex("applications_user_job_idx").on(t.userId, t.jobId),
    index("applications_user_status_idx").on(t.userId, t.status),
  ],
);

/**
 * Login details for job sites that require an account (currently Workday). The password
 * is AES-256-GCM encrypted with a key that lives only in .env.
 */
export const siteCredentials = pgTable(
  "site_credentials",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(), // "workday"
    enabled: boolean("enabled").notNull().default(false),
    username: text("username").notNull(),
    secretEnc: text("secret_enc").notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex("site_credentials_user_provider_idx").on(t.userId, t.provider)],
);

/** Accounts AutoApply created / signed in to, per company site (Workday accounts are per company). */
export const siteAccounts = pgTable(
  "site_accounts",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    host: text("host").notNull(), // e.g. soti.wd3.myworkdayjobs.com
    provider: text("provider").notNull(),
    status: text("status").notNull(), // "created" | "signed_in" | "needs_user"
    note: text("note"),
    ...timestamps,
  },
  (t) => [uniqueIndex("site_accounts_user_host_idx").on(t.userId, t.host)],
);

export type User = typeof users.$inferSelect;
export type Job = typeof jobs.$inferSelect;
export type Application = typeof applications.$inferSelect;
