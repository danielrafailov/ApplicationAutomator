"use client";

import Link from "next/link";
import { useActionState } from "react";
import { login, signup, type AuthState } from "@/app/actions/auth";
import { Button, Field, TextInput } from "./ui";

export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const [state, action, pending] = useActionState<AuthState, FormData>(mode === "login" ? login : signup, undefined);
  const f = state?.fields ?? {};
  return (
    <form action={action} className="space-y-4">
      <h1 className="text-lg font-semibold">{mode === "login" ? "Welcome back" : "Create your account"}</h1>
      {mode === "login" ? (
        <Field label="Email or username">
          <TextInput name="identifier" autoComplete="username" required defaultValue={f.identifier} autoFocus />
        </Field>
      ) : (
        <>
          <Field label="Email">
            <TextInput name="email" type="email" autoComplete="email" required defaultValue={f.email} autoFocus />
          </Field>
          <Field label="Username" hint="3-32 characters: letters, numbers, _ . -">
            <TextInput name="username" autoComplete="username" required minLength={3} maxLength={32} defaultValue={f.username} />
          </Field>
        </>
      )}
      <Field label="Password" hint={mode === "signup" ? "At least 10 characters" : undefined}>
        <TextInput
          name="password"
          type="password"
          autoComplete={mode === "login" ? "current-password" : "new-password"}
          required
          minLength={mode === "signup" ? 10 : undefined}
        />
      </Field>
      {state?.error && <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{state.error}</p>}
      <Button type="submit" disabled={pending} className="w-full">
        {pending ? "Please wait…" : mode === "login" ? "Log in" : "Create account"}
      </Button>
      <p className="text-center text-sm text-slate-500">
        {mode === "login" ? (
          <>
            New here? <Link href="/signup" className="font-medium text-brand-600 hover:underline">Create an account</Link>
          </>
        ) : (
          <>
            Already have an account? <Link href="/login" className="font-medium text-brand-600 hover:underline">Log in</Link>
          </>
        )}
      </p>
    </form>
  );
}
