"use client";

import { useCallback, useEffect, useState } from "react";

export function cx(...classes: (string | false | null | undefined)[]) {
  return classes.filter(Boolean).join(" ");
}

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
};

export function Button({ variant = "primary", size = "md", className, ...props }: ButtonProps) {
  return (
    <button
      {...props}
      className={cx(
        "inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        size === "sm" ? "px-2.5 py-1.5 text-xs" : "px-4 py-2 text-sm",
        variant === "primary" && "bg-brand-600 text-white hover:bg-brand-700",
        variant === "secondary" && "border border-slate-300 bg-white text-slate-800 hover:bg-slate-100",
        variant === "ghost" && "text-slate-600 hover:bg-slate-100",
        variant === "danger" && "border border-red-200 bg-white text-red-700 hover:bg-red-50",
        className,
      )}
    />
  );
}

export const inputClass =
  "block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm shadow-sm placeholder:text-slate-400 focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-100";

export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <label className={cx("block", className)}>
      <span className="mb-1 block text-sm font-medium text-slate-700">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-slate-500">{hint}</span>}
    </label>
  );
}

export function TextInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cx(inputClass, props.className)} />;
}

export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={cx(inputClass, "min-h-24", props.className)} />;
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={cx(inputClass, props.className)} />;
}

export function Card({
  title,
  description,
  children,
  id,
  actions,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
  id?: string;
  actions?: React.ReactNode;
}) {
  return (
    <section id={id} className="rounded-xl border border-slate-200 bg-white shadow-sm">
      <div className="flex items-start justify-between gap-4 border-b border-slate-100 px-5 py-4">
        <div>
          <h2 className="font-semibold">{title}</h2>
          {description && <p className="mt-0.5 text-sm text-slate-500">{description}</p>}
        </div>
        {actions}
      </div>
      <div className="px-5 py-5">{children}</div>
    </section>
  );
}

/** Tri-state yes/no/unanswered select for nullable booleans. */
export function YesNo({ value, onChange }: { value: boolean | null; onChange: (v: boolean | null) => void }) {
  return (
    <Select
      value={value === null ? "" : value ? "yes" : "no"}
      onChange={(e) => onChange(e.target.value === "" ? null : e.target.value === "yes")}
    >
      <option value="">Not specified</option>
      <option value="yes">Yes</option>
      <option value="no">No</option>
    </Select>
  );
}

/** Edit a list of short strings as comma/enter separated chips. */
export function TagInput({
  value,
  onChange,
  placeholder,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const parts = draft
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((s) => !value.some((v) => v.toLowerCase() === s.toLowerCase()));
    if (parts.length) onChange([...value, ...parts]);
    setDraft("");
  };
  return (
    <div className={cx(inputClass, "flex flex-wrap items-center gap-1.5 py-1.5")}>
      {value.map((tag) => (
        <span key={tag} className="inline-flex items-center gap-1 rounded-md bg-brand-50 px-2 py-0.5 text-xs text-brand-700">
          {tag}
          <button
            type="button"
            aria-label={`Remove ${tag}`}
            className="text-brand-500 hover:text-brand-700"
            onClick={() => onChange(value.filter((v) => v !== tag))}
          >
            ×
          </button>
        </span>
      ))}
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            add();
          } else if (e.key === "Backspace" && !draft && value.length) {
            onChange(value.slice(0, -1));
          }
        }}
        onBlur={add}
        placeholder={value.length ? "" : placeholder}
        className="min-w-32 flex-1 border-0 bg-transparent p-0.5 text-sm outline-none placeholder:text-slate-400"
      />
    </div>
  );
}

export type Notice = { kind: "success" | "error"; text: string } | null;

export function NoticeBar({ notice, onClose }: { notice: Notice; onClose: () => void }) {
  useEffect(() => {
    if (notice?.kind === "success") {
      const t = setTimeout(onClose, 4000);
      return () => clearTimeout(t);
    }
  }, [notice, onClose]);
  if (!notice) return null;
  return (
    <div
      role="status"
      className={cx(
        "fixed right-4 bottom-4 z-50 flex max-w-sm items-start gap-3 rounded-lg px-4 py-3 text-sm shadow-lg",
        notice.kind === "success" ? "bg-emerald-600 text-white" : "bg-red-600 text-white",
      )}
    >
      <span className="flex-1">{notice.text}</span>
      <button type="button" onClick={onClose} aria-label="Dismiss" className="opacity-80 hover:opacity-100">
        ×
      </button>
    </div>
  );
}

/** Small hook for "save" buttons that call a server action and show the result. */
export function useSaver() {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const clear = useCallback(() => setNotice(null), []);
  async function run(fn: () => Promise<{ ok: true; message?: string } | { ok: false; error: string }>) {
    setPending(true);
    try {
      const res = await fn();
      setNotice(res.ok ? { kind: "success", text: res.message ?? "Saved" } : { kind: "error", text: res.error });
      return res.ok;
    } catch {
      setNotice({ kind: "error", text: "Something went wrong. Please try again." });
      return false;
    } finally {
      setPending(false);
    }
  }
  return { pending, notice, setNotice, run, clear };
}
