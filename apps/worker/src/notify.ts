import { execFile } from "node:child_process";

let pending = 0;
let timer: NodeJS.Timeout | null = null;

/**
 * macOS notification that captchas are waiting. Batched: several in a row produce one
 * notification about a minute later. No-op on other platforms.
 */
export function notifyCaptchaWaiting() {
  if (process.platform !== "darwin" || process.env.AUTOAPPLY_NOTIFICATIONS === "false") return;
  pending++;
  timer ??= setTimeout(() => {
    const n = pending;
    pending = 0;
    timer = null;
    const msg = `${n} application${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} a quick captcha. Open AutoApply and click “Finish in browser”.`;
    execFile("osascript", ["-e", `display notification ${JSON.stringify(msg)} with title "AutoApply"`], () => {});
  }, 60_000);
}
