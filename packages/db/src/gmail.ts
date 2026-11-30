/**
 * Read Workday's account-verification emails from the user's Gmail over IMAP, using a
 * Gmail app password (Google blocks sign-in in automated browsers, and IMAP is Google's
 * supported way for apps to read mail). Read-only: messages are fetched, never changed
 * or deleted.
 */
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

export type GmailLogin = { email: string; appPassword: string };

function client(login: GmailLogin) {
  return new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: { user: login.email, pass: login.appPassword.replace(/\s+/g, "") },
    logger: false,
  });
}

/** Check the login works. Returns an error message, or null when it's fine. */
export async function testGmailLogin(login: GmailLogin): Promise<string | null> {
  const c = client(login);
  try {
    await c.connect();
    await c.logout();
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/auth|credentials|invalid|AUTHENTICATIONFAILED/i.test(msg)) {
      return "Gmail didn't accept that email and app password. Check both (the app password is 16 letters), and that 2-Step Verification is on.";
    }
    return `Couldn't reach Gmail: ${msg}`;
  }
}

/** Workday's own domains: the only places a verification link may point to. */
export const WORKDAY_LINK = /^https:\/\/[a-z0-9.-]+\.(myworkdayjobs\.com|myworkdaysite\.com|myworkday\.com|workday\.com)\//i;

export type Verification = { link: string | null; code: string | null; subject: string };

/**
 * Find the newest verification email received after `since` and return its link (only
 * a Workday link) or code. Looks in All Mail, so Promotions / Updates tabs are covered.
 */
export async function findWorkdayVerification(
  login: GmailLogin,
  since: Date,
  host?: string,
  onScan?: (workdayEmails: number) => void,
  onDebug?: (msg: string) => void,
): Promise<Verification | null> {
  const c = client(login);
  await c.connect();
  try {
    const boxes = await c.list();
    const all = boxes.find((b) => b.specialUse === "\\All")?.path ?? "INBOX";
    const lock = await c.getMailboxLock(all, { readOnly: true });
    try {
      // Ask Gmail itself for Workday mail (X-GM-RAW search), so a busy inbox can't push the
      // email out of view. Fall back to plain IMAP if the server doesn't support it.
      const after = Math.floor(since.getTime() / 1000) - 60;
      let uids: number[] = [];
      try {
        uids = (await c.search({ gmraw: `after:${after} (workday OR myworkday OR myworkdayjobs)` }, { uid: true })) || [];
      } catch {
        uids = (await c.search({ since: new Date(since.getTime() - 24 * 3600_000) }, { uid: true })) || [];
      }
      const recent = uids.slice(-40).reverse(); // newest first
      onScan?.(recent.length);
      for (const uid of recent) {
        const msg = await c.fetchOne(String(uid), { source: true, internalDate: true }, { uid: true });
        if (!msg || !msg.source) continue;
        const date = msg.internalDate ? new Date(msg.internalDate) : null;
        if (date && date.getTime() < since.getTime() - 60_000) continue;
        const found = await parseVerification(msg.source, host, onDebug);
        if (found) return found;
      }
      return null;
    } finally {
      lock.release();
    }
  } finally {
    await c.logout().catch(() => {});
  }
}

/** A Workday verification email's link (Workday domains only) or code, else null. */
export async function parseVerification(source: Buffer | string, host?: string, debug?: (msg: string) => void): Promise<Verification | null> {
  const mail = await simpleParser(source);
  const subject = mail.subject ?? "";
  const from = mail.from?.text ?? "";
  // Some senders (Workday via Valeo) put the HTML body in an attachment: read text/html
  // and text/plain attachments too.
  const attached = (mail.attachments ?? [])
    .filter((a) => /^text\/(html|plain)/i.test(a.contentType) && a.size < 2_000_000)
    .map((a) => a.content.toString("utf8"))
    .join("\n");
  const html = `${String(mail.html || "")}\n${attached}`;
  const text = `${subject}\n${mail.text ?? ""}`;
  const isWorkday = /workday/i.test(from) || /myworkday/i.test(html || mail.text || "");
  if (!isWorkday) return null;
  if (!/verif|activat|confirm/i.test(text + html)) {
    debug?.(`Workday email "${subject}" isn't a verification email`);
    return null;
  }
  // Decode HTML entities (some senders write "https:&#x2F;&#x2F;…" or "&#58;") before looking
  // for links, both in href attributes (quoted or not) and in the visible text.
  const decoded = decodeEntities(html.replace(/<wbr\s*\/?>/gi, ""));
  const visible = decoded.replace(/<[^>]+>/g, " ");
  const allLinks = [
    ...decoded.matchAll(/href\s*=\s*["']?([^"'\s>]+)/gi),
    ...`${visible}\n${mail.text ?? ""}\n${attached}`.matchAll(/(https?:\/\/[^\s"'<>]+)/gi),
  ].map((m) => m[1]!.replace(/[)>.,]+$/, ""));
  const links = allLinks.filter((u) => WORKDAY_LINK.test(u));
  // Hosts and paths only (no query strings: they hold the verification token).
  const shape = (u: string) => {
    try {
      const x = new URL(u);
      return x.host + x.pathname.replace(/[A-Za-z0-9_-]{20,}/g, "<token>");
    } catch {
      return u.slice(0, 30);
    }
  };
  debug?.(`verification email "${subject}" from ${from}: links ${[...new Set(allLinks.map(shape))].join(" | ") || "(none)"}; body ${mail.html ? "html" : mail.text ? "text" : "empty"}; attachments ${(mail.attachments ?? []).map((a) => a.contentType).join(", ") || "none"}${allLinks.length ? "" : `; around "activate": ${JSON.stringify(decoded.match(/.{0,60}activat/i)?.[0] ?? "(not found)")}`}`);
  const pick =
    links.find((u) => /verif|activat|confirm/i.test(u) && (!host || u.includes(host))) ??
    links.find((u) => /verif|activat|confirm/i.test(u)) ??
    null;
  const code = text.match(/\b(?:code|passcode|verification code)\D{0,20}(\d{4,8})\b/i)?.[1] ?? null;
  return pick || code ? { link: pick, code, subject } : null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&(colon|sol|period|equals|quest|percnt);/gi, (_, n: string) => ({ colon: ":", sol: "/", period: ".", equals: "=", quest: "?", percnt: "%" })[n.toLowerCase()] ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
