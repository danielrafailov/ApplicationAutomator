import { appendFileSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Also written to ~/.autoapply/worker.log (trimmed at 5 MB) so problems can be looked at later. */
const LOG_DIR = join(homedir(), ".autoapply");
const LOG_FILE = join(LOG_DIR, "worker.log");
function toFile(line: string) {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    try {
      if (statSync(LOG_FILE).size > 5_000_000) writeFileSync(LOG_FILE, "");
    } catch {
      /* no file yet */
    }
    appendFileSync(LOG_FILE, `${line}\n`);
  } catch {
    /* logging must never break the worker */
  }
}

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MIN = ORDER[(process.env.LOG_LEVEL as Level) || "info"] ?? 20;

function emit(level: Level, msg: string, meta?: unknown) {
  if (ORDER[level] < MIN) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}`;
  const out = level === "error" || level === "warn" ? console.error : console.log;
  if (meta === undefined) out(line);
  else out(line, meta instanceof Error ? meta : JSON.stringify(meta));
  toFile(meta === undefined ? line : `${line} ${meta instanceof Error ? (meta.stack ?? meta.message) : JSON.stringify(meta)}`);
}

export const log = {
  debug: (m: string, meta?: unknown) => emit("debug", m, meta),
  info: (m: string, meta?: unknown) => emit("info", m, meta),
  warn: (m: string, meta?: unknown) => emit("warn", m, meta),
  error: (m: string, meta?: unknown) => emit("error", m, meta),
};
