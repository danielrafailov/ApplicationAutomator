"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import {
  automationSchema,
  eq,
  getDb,
  or,
  preferences,
  preferencesSchema,
  profileSchema,
  profiles,
  sql,
  STUDENT_SWE_INTERN_PRESET,
  users,
} from "@autoapply/db";
import { createSession, destroySession, hashPassword, requireUser, verifyPassword } from "@/lib/auth";

export type AuthState = { error?: string; fields?: Record<string, string> } | undefined;

const signupSchema = z.object({
  email: z.email("Enter a valid email address").max(254),
  username: z
    .string()
    .trim()
    .min(3, "Username must be at least 3 characters")
    .max(32)
    .regex(/^[a-zA-Z0-9_.-]+$/, "Username may only contain letters, numbers, _ . -"),
  password: z.string().min(10, "Password must be at least 10 characters").max(200),
});

export async function signup(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const raw = {
    email: String(formData.get("email") ?? "").trim(),
    username: String(formData.get("username") ?? "").trim(),
    password: String(formData.get("password") ?? ""),
  };
  const parsed = signupSchema.safeParse(raw);
  const fields = { email: raw.email, username: raw.username };
  if (!parsed.success) return { error: parsed.error.issues[0]?.message, fields };

  const { email, username, password } = parsed.data;
  const db = getDb();

  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(or(sql`lower(${users.email}) = lower(${email})`, sql`lower(${users.username}) = lower(${username})`))
    .limit(1);
  if (existing.length) return { error: "That email or username is already registered.", fields };

  const passwordHash = await hashPassword(password);
  const userId = await db.transaction(async (tx) => {
    const [user] = await tx.insert(users).values({ email, username, passwordHash }).returning({ id: users.id });
    const id = user!.id;
    await tx.insert(profiles).values({ userId: id, data: profileSchema.parse({ email }), answers: [] });
    await tx.insert(preferences).values({
      userId: id,
      data: preferencesSchema.parse(STUDENT_SWE_INTERN_PRESET),
      automation: automationSchema.parse({}),
    });
    return id;
  });

  await createSession(userId);
  redirect("/dashboard");
}

export async function login(_prev: AuthState, formData: FormData): Promise<AuthState> {
  const identifier = String(formData.get("identifier") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const fields = { identifier };
  if (!identifier || !password) return { error: "Enter your email/username and password.", fields };

  const [user] = await getDb()
    .select({ id: users.id, passwordHash: users.passwordHash })
    .from(users)
    .where(
      or(sql`lower(${users.email}) = lower(${identifier})`, sql`lower(${users.username}) = lower(${identifier})`),
    )
    .limit(1);

  // Same message either way so we don't reveal which accounts exist.
  if (!user || !(await verifyPassword(user.passwordHash, password))) {
    return { error: "Incorrect email/username or password.", fields };
  }

  await createSession(user.id);
  redirect("/dashboard");
}

export async function logout() {
  await destroySession();
  redirect("/login");
}

export async function markOnboardingComplete() {
  const user = await requireUser();
  await getDb().update(users).set({ onboardingCompletedAt: new Date() }).where(eq(users.id, user.id));
}
