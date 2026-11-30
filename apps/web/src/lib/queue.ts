import "server-only";
import { PgBoss } from "pg-boss";
import { QUEUES } from "@autoapply/db";

const g = globalThis as unknown as { __autoapplyBoss?: Promise<PgBoss> };

/**
 * The web app only *sends* jobs; the worker process owns scheduling, maintenance
 * and consumption. So supervise/schedule are disabled here.
 */
function getBoss(): Promise<PgBoss> {
  if (!g.__autoapplyBoss) {
    g.__autoapplyBoss = (async () => {
      const boss = new PgBoss({
        connectionString: process.env.DATABASE_URL!,
        supervise: false,
        schedule: false,
      });
      boss.on("error", (err) => console.error("[pg-boss]", err));
      await boss.start();
      for (const name of Object.values(QUEUES)) await boss.createQueue(name);
      return boss;
    })().catch((err) => {
      g.__autoapplyBoss = undefined;
      throw err;
    });
  }
  return g.__autoapplyBoss;
}

export async function enqueueDiscovery(userId: string) {
  const boss = await getBoss();
  await boss.send(QUEUES.discoverUser, { userId, requestedAt: Date.now() }, { singletonKey: userId });
}

export async function enqueueApply(applicationId: string) {
  const boss = await getBoss();
  await boss.send(QUEUES.apply, { applicationId }, { singletonKey: applicationId });
}

export async function enqueueHandoff(applicationId: string, mode: "captcha" | "review" = "captcha") {
  const boss = await getBoss();
  await boss.send(QUEUES.handoff, { applicationId, mode }, { singletonKey: applicationId });
}
