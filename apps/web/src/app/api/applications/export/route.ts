import { getCurrentUser } from "@/lib/auth";
import { listApplications } from "@/lib/applications";

function csvCell(v: unknown) {
  const s = v == null ? "" : String(v);
  // Neutralize spreadsheet formula injection, then quote.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return new Response("Unauthorized", { status: 401 });
  const rows = await listApplications(user.id);
  const header = ["Company", "Title", "Location", "Status", "Score", "Applied at", "Found at", "Job URL", "AI reasoning", "Notes"];
  const lines = rows.map((r) =>
    [r.company, r.title, r.location, r.status, r.score, r.appliedAt, r.createdAt, r.url, r.scoreReasons, r.statusDetail]
      .map(csvCell)
      .join(","),
  );
  return new Response([header.map(csvCell).join(","), ...lines].join("\r\n"), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="autoapply-applications-${new Date().toISOString().slice(0, 10)}.csv"`,
    },
  });
}
