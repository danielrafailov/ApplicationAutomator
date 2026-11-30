import { PgBoss } from "pg-boss";
import { applications, eq, getDb, QUEUES } from "@autoapply/db";
import { closeBrowser, SUBMIT_ENABLED } from "./applier";
import { apply, discoverAll, discoverUser, dispatch, dispatchAll, handoff, recoverStuck, requeueUnscored, score } from "./handlers";
import { directoryIsEmpty, refreshDirectory } from "./sources/boards";
import { LLM_PROVIDER } from "./llm";
import { log } from "./log";

type UserJob = { userId: string; requestedAt?: number };
type AppJob = { applicationId: string };

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  if (LLM_PROVIDER === "api" && !process.env.ANTHROPIC_API_KEY) {
    log.warn("ANTHROPIC_API_KEY is not set, so scoring and form filling will fail (or set LLM_PROVIDER=claude-code)");
  }

  const boss = new PgBoss({ connectionString: process.env.DATABASE_URL });
  boss.on("error", (err) => log.error("pg-boss error", err));
  await boss.start();
  await recoverStuck(true).catch((err) => log.error("couldn't recover stuck applications", err));

  await boss.createQueue(QUEUES.discoverAll);
  await boss.createQueue(QUEUES.discoverUser, { retryLimit: 2, retryBackoff: true });
  await boss.createQueue(QUEUES.score, { retryLimit: 0 });
  // Never auto-retry applications: a retry after a partial submit could double-apply.
  await boss.createQueue(QUEUES.apply, { retryLimit: 0, expireInSeconds: 600 });

  await boss.createQueue(QUEUES.refreshDirectory);
  await boss.createQueue(QUEUES.dispatch);
  // Each handoff is a tab in the shared AutoApply window; a few can be open at once.
  await boss.createQueue(QUEUES.handoff, { retryLimit: 0, expireInSeconds: 20 * 60 });
  await boss.work<AppJob & { mode?: "captcha" | "review" }>(QUEUES.handoff, { localConcurrency: 5 }, async ([job]) => {
    if (!job) return;
    try {
      await handoff(job.data.applicationId, job.data.mode ?? "captcha");
    } catch (err) {
      log.error("handoff failed", err);
      const review = job.data.mode === "review";
      await getDb()
        .update(applications)
        .set({
          status: review ? "needs_attention" : "captcha",
          statusDetail: `Couldn't open the browser window. Try “${review ? "Open prefilled form" : "Finish in browser"}” again.`,
          progress: null,
          progressStep: null,
        })
        .where(eq(applications.id, job.data.applicationId));
    }
  });
  await boss.createQueue(QUEUES.dispatchAll);
  await boss.schedule(QUEUES.dispatchAll, "*/15 * * * *");
  await boss.work<unknown>(QUEUES.dispatchAll, async () => {
    await dispatchAll(boss);
  });
  await boss.work<UserJob>(QUEUES.dispatch, async ([job]) => {
    if (job) await dispatch(boss, job.data.userId);
  });
  await boss.schedule(QUEUES.discoverAll, "*/15 * * * *");
  await boss.schedule(QUEUES.refreshDirectory, "0 6 * * *"); // daily

  await boss.work<unknown>(QUEUES.refreshDirectory, async () => {
    await refreshDirectory();
  });
  // Never let this check take the worker down (e.g. table missing before `pnpm db:push`).
  try {
    if (await directoryIsEmpty()) await boss.send(QUEUES.refreshDirectory, {});
  } catch (err) {
    log.error("couldn't check the board directory. Did you run `pnpm db:push`?", err);
  }

  await boss.work<unknown>(QUEUES.discoverAll, async () => {
    await recoverStuck();
    await requeueUnscored(boss).catch((err) => log.error("couldn't re-queue unscored matches", err));
    await discoverAll(boss);
  });

  await boss.work<UserJob>(QUEUES.discoverUser, { localConcurrency: 2 }, async ([job]) => {
    if (job) await discoverUser(boss, job.data.userId, job.data.requestedAt);
  });

  // After the score worker exists, so re-queued matches start right away.
  await boss.work<AppJob>(QUEUES.score, { localConcurrency: 4 }, async ([job]) => {
    if (!job) return;
    try {
      await score(boss, job.data.applicationId);
    } catch (err) {
      log.error("scoring failed", err);
      await getDb()
        .update(applications)
        .set({ status: "failed", statusDetail: `AI scoring failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1000) })
        .where(eq(applications.id, job.data.applicationId));
    }
  });
  await requeueUnscored(boss, true).catch((err) => log.error("couldn't re-queue unscored matches", err));

  await boss.work<AppJob>(QUEUES.apply, { localConcurrency: Number(process.env.APPLY_CONCURRENCY || 1) }, async ([job]) => {
    if (!job) return;
    try {
      await apply(boss, job.data.applicationId);
    } catch (err) {
      log.error("apply handler crashed", err);
      await getDb()
        .update(applications)
        .set({ status: "failed", statusDetail: `Unexpected error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1000) })
        .where(eq(applications.id, job.data.applicationId));
    }
  });

  log.info(`worker started (AI: ${LLM_PROVIDER}, submit applications: ${SUBMIT_ENABLED ? "ON" : "OFF, dry run"})`);

  const shutdown = async () => {
    log.info("shutting down…");
    await boss.stop({ graceful: true, timeout: 30_000 }).catch(() => {});
    await closeBrowser();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  log.error("worker failed to start", err);
  process.exit(1);
});
