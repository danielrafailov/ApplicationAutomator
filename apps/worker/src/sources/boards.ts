import {
  boardDirectory,
  getDb,
  sql,
  SWE_INTERN_COMPANIES,
  type AtsSource,
} from "@autoapply/db";
import { BoardNotFoundError, fetchBoard, type NormalizedJob } from "@autoapply/db/ats";
import { log } from "../log";
import { communityBoards } from "./community";

const BOARD_CACHE_MS = 20 * 60_000;
const FETCH_CONCURRENCY = 12;
/** Drop a board from the directory after this many consecutive "not found" errors. */
const MAX_FAILURES = 3;

type Board = { source: AtsSource; slug: string; companyName?: string };
const cache = new Map<string, { at: number; jobs: NormalizedJob[] }>();

async function fetchCached(b: Board): Promise<NormalizedJob[]> {
  const key = `${b.source}:${b.slug}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < BOARD_CACHE_MS) return hit.jobs;
  const jobs = await fetchBoard(b.source, b.slug, b.companyName || undefined);
  cache.set(key, { at: Date.now(), jobs });
  return jobs;
}

/** Fetch many boards with bounded concurrency. Failures are logged and skipped. */
export async function fetchBoards(
  boards: Board[],
  onProgress?: (done: number, total: number) => void,
): Promise<{ jobs: NormalizedJob[]; failed: number }> {
  const queue = [...boards];
  const jobs: NormalizedJob[] = [];
  let failed = 0;
  let done = 0;
  await Promise.all(
    Array.from({ length: FETCH_CONCURRENCY }, async () => {
      for (let b = queue.shift(); b; b = queue.shift()) {
        try {
          jobs.push(...(await fetchCached(b)));
        } catch (err) {
          failed++;
          if (err instanceof BoardNotFoundError) await recordFailure(b);
          else log.debug(`board fetch failed ${b.source}/${b.slug}`, String(err));
        }
        onProgress?.(++done, boards.length);
      }
    }),
  );
  return { jobs, failed };
}

async function recordFailure(b: Board) {
  await getDb()
    .update(boardDirectory)
    .set({ consecutiveFailures: sql`${boardDirectory.consecutiveFailures} + 1` })
    .where(sql`${boardDirectory.source} = ${b.source} and ${boardDirectory.slug} = ${b.slug}`);
}

export async function directoryBoards(): Promise<Board[]> {
  const rows = await getDb()
    .select({ source: boardDirectory.source, slug: boardDirectory.slug, companyName: boardDirectory.companyName })
    .from(boardDirectory)
    .where(sql`${boardDirectory.consecutiveFailures} < ${MAX_FAILURES}`);
  return rows;
}

/** Rebuild the directory: curated preset + every board the community list references. */
export async function refreshDirectory() {
  const db = getDb();
  const entries = [
    ...SWE_INTERN_COMPANIES.map((c) => ({ source: c.source, slug: c.slug, companyName: c.name || c.slug, origin: "preset" })),
    ...(await communityBoards().catch((err) => {
      log.warn("community feed unavailable; directory keeps existing boards", String(err));
      return [];
    })).map((b) => ({ ...b, origin: "community" })),
  ];
  const seen = new Set<string>();
  let added = 0;
  for (const e of entries) {
    const key = `${e.source}:${e.slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const res = await db
      .insert(boardDirectory)
      .values(e)
      .onConflictDoUpdate({
        target: [boardDirectory.source, boardDirectory.slug],
        set: { lastSeenInFeedAt: new Date(), consecutiveFailures: 0 },
      })
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    if (res[0]?.inserted) added++;
  }
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(boardDirectory);
  log.info(`board directory refreshed: ${n} boards (${added} new)`);
  return n;
}

export async function directoryIsEmpty() {
  const [row] = await getDb().select({ slug: boardDirectory.slug }).from(boardDirectory).limit(1);
  return !row;
}
