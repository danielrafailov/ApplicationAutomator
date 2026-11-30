/**
 * Encryption for stored job-site passwords (AES-256-GCM). The key lives only in .env
 * (AUTOAPPLY_SECRET_KEY, 32 random bytes, base64), never in the database. Losing the
 * key just means re-entering the password.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function key(): Buffer {
  const raw = process.env.AUTOAPPLY_SECRET_KEY;
  if (!raw) throw new Error("AUTOAPPLY_SECRET_KEY is not set in .env");
  const k = Buffer.from(raw, "base64");
  if (k.length !== 32) throw new Error("AUTOAPPLY_SECRET_KEY must be 32 bytes, base64-encoded");
  return k;
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), enc.toString("base64")].join(":");
}

export function decryptSecret(stored: string): string {
  const [v, iv, tag, enc] = stored.split(":");
  if (v !== "v1" || !iv || !tag || !enc) throw new Error("Unrecognized secret format");
  const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(enc, "base64")), decipher.final()]).toString("utf8");
}

/** Workday's standard password rules (shown on every tenant's Create Account page). */
export function workdayPasswordProblems(pw: string): string[] {
  const p: string[] = [];
  if (pw.length < 8) p.push("at least 8 characters");
  if (!/[a-z]/.test(pw)) p.push("a lowercase letter");
  if (!/[A-Z]/.test(pw)) p.push("an uppercase letter");
  if (!/[0-9]/.test(pw)) p.push("a number");
  if (!/[^A-Za-z0-9]/.test(pw)) p.push("a special character");
  return p;
}
