import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";
import {
  automationSchema,
  preferencesSchema,
  profileSchema,
  type Automation,
  type Preferences,
  type Profile,
} from "./types";

export * from "./schema";
export * from "./types";
export * from "./presets";
export * from "./pay";
export { schema };

export type Database = NodePgDatabase<typeof schema>;

// Reuse one pool per process (and across Next.js dev hot reloads).
const globalForDb = globalThis as unknown as { __autoapplyPool?: pg.Pool; __autoapplyDb?: Database };

export function getDb(): Database {
  if (!globalForDb.__autoapplyDb) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is not set");
    globalForDb.__autoapplyPool = new pg.Pool({ connectionString, max: 10 });
    globalForDb.__autoapplyDb = drizzle(globalForDb.__autoapplyPool, { schema });
  }
  return globalForDb.__autoapplyDb;
}

/** Days a queued match waits for a free daily slot before it expires. */
export const QUEUE_EXPIRY_DAYS = 7;
/** "Ready to submit" applications older than this get a "may have closed" warning. */
export const STALE_PREVIEW_DAYS = 7;

/** Parse stored JSON through the schema so missing (newly added) settings get defaults. */
export function readProfile(data: unknown): Profile {
  return profileSchema.parse(data ?? {});
}
export function readPreferences(data: unknown): Preferences {
  return preferencesSchema.parse(data ?? {});
}
export function readAutomation(data: unknown): Automation {
  return automationSchema.parse(data ?? {});
}

/** Queue names shared by the web app (producer) and the worker (consumer). */
export const QUEUES = {
  discoverAll: "discover-all",
  discoverUser: "discover-user",
  score: "score",
  apply: "apply",
  refreshDirectory: "refresh-directory",
  /** Moves the highest-scoring queued matches into today's free auto-apply slots. */
  dispatch: "dispatch",
  dispatchAll: "dispatch-all",
  /** Opens a visible browser with the form filled so the user can solve a captcha and submit. */
  handoff: "handoff",
} as const;

// Re-export query helpers so apps use the exact same drizzle instance as the schema.
export { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
