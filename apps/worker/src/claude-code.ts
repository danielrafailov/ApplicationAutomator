/**
 * Runs a prompt through the locally installed Claude Code CLI in non-interactive
 * mode (`claude -p`), using whatever account Claude Code is logged in with, e.g. a
 * Claude Pro/Max subscription. Intended for personal, single-user use on your own
 * machine. For a hosted or multi-user deployment use LLM_PROVIDER=api with an API key.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { log } from "./log";

const CLAUDE_BIN = process.env.CLAUDE_CODE_BIN || "claude";
const TIMEOUT_MS = Number(process.env.CLAUDE_CODE_TIMEOUT_MS || 5 * 60_000);
const MAX_CONCURRENT = Math.max(1, Number(process.env.CLAUDE_CODE_CONCURRENCY || 2));

// Empty working directory so no project CLAUDE.md, settings or files are picked up.
const WORKDIR = join(tmpdir(), "autoapply-claude-code");
mkdirSync(WORKDIR, { recursive: true });

// Simple semaphore: limits simultaneous `claude` processes (each is a full CLI).
let running = 0;
const waiting: (() => void)[] = [];
async function acquire() {
  if (running < MAX_CONCURRENT) {
    running++;
    return;
  }
  await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
}
function release() {
  running--;
  waiting.shift()?.();
}

const CliResult = z.object({
  is_error: z.boolean().optional(),
  subtype: z.string().optional(),
  result: z.string().optional(),
  structured_output: z.unknown().optional(),
  stop_reason: z.string().nullable().optional(),
  api_error_status: z.unknown().optional(),
});

export class ClaudeCodeError extends Error {}

export async function runClaudeCode<S extends z.ZodType>(args: {
  /** What the call is for, in the usage log ("score", "form", "history"). */
  label?: string;
  system: string;
  prompt: string;
  schema: S;
  model: string;
  effort: "low" | "medium" | "high";
}): Promise<z.infer<S>> {
  const jsonSchema = z.toJSONSchema(args.schema, { target: "draft-7" });
  const cliArgs = [
    "-p",
    "--output-format", "json",
    "--json-schema", JSON.stringify(jsonSchema),
    "--system-prompt", args.system,
    "--model", args.model,
    "--effort", args.effort,
    "--tools", "", // pure text task: no file, shell or web access
    "--strict-mcp-config", // and no MCP servers
    "--no-session-persistence",
  ];

  // Make sure the CLI uses its own login (your subscription), not an API key that
  // happens to be in this process's environment.
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.DATABASE_URL;

  await acquire();
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(CLAUDE_BIN, cliArgs, { cwd: WORKDIR, env, stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new ClaudeCodeError(`claude timed out after ${TIMEOUT_MS / 1000}s`));
      }, TIMEOUT_MS);
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(
          new ClaudeCodeError(
            (e as NodeJS.ErrnoException).code === "ENOENT"
              ? `Claude Code CLI not found ("${CLAUDE_BIN}"). Install it and run \`claude\` once to log in.`
              : `failed to start claude: ${e.message}`,
          ),
        );
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        // With --output-format json, errors are usually reported in the JSON on stdout.
        if (out.trim()) resolve(out);
        else reject(new ClaudeCodeError(`claude exited with code ${code}: ${err.trim().slice(0, 500)}`));
      });
      child.stdin.end(args.prompt);
    });

    let parsed: z.infer<typeof CliResult>;
    try {
      parsed = CliResult.parse(JSON.parse(stdout));
    } catch {
      throw new ClaudeCodeError(`unexpected output from claude: ${stdout.slice(0, 300)}`);
    }
    if (parsed.is_error || parsed.subtype !== "success") {
      const msg = parsed.result || parsed.subtype || "unknown error";
      throw new ClaudeCodeError(
        /log ?in|auth|credential/i.test(msg)
          ? `Claude Code isn't logged in. Run \`claude\` in a terminal and sign in. (${msg})`
          : /limit|quota|usage/i.test(msg)
            ? `Claude usage limit reached; try again later. (${msg})`
            : `claude reported an error: ${msg}`.slice(0, 600),
      );
    }
    if (parsed.stop_reason === "refusal") throw new ClaudeCodeError("Model declined the request");
    if (parsed.structured_output === undefined) throw new ClaudeCodeError("claude returned no structured output");

    const result = args.schema.safeParse(parsed.structured_output);
    if (!result.success) throw new ClaudeCodeError("claude output did not match the expected schema");
    // Token use for this call (Claude Code reports it, with what it would cost on the API).
    const raw = JSON.parse(stdout) as { usage?: Record<string, number>; total_cost_usd?: number };
    const u = raw.usage ?? {};
    log.info(
      `claude usage [${args.label ?? "call"}] model=${args.model} in=${u.input_tokens ?? 0} cache_write=${u.cache_creation_input_tokens ?? 0} cache_read=${u.cache_read_input_tokens ?? 0} out=${u.output_tokens ?? 0} api_cost=$${(raw.total_cost_usd ?? 0).toFixed(4)}`,
    );
    return result.data;
  } finally {
    release();
  }
}
