"use client";

import { useEffect, useState } from "react";

/**
 * Formats a timestamp in the viewer's locale and timezone. Rendered only after
 * mount: the server's locale differs from the browser's, and formatting during
 * server rendering causes a hydration mismatch.
 */
export function LocalTime({ iso, mode = "datetime" }: { iso: string | null; mode?: "datetime" | "date" }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (!iso) return;
    const d = new Date(iso);
    setText(
      mode === "date"
        ? d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
        : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
    );
  }, [iso, mode]);
  if (!iso) return null;
  return <time dateTime={iso}>{text ?? " "}</time>;
}
