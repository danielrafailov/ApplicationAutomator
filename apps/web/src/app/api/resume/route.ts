import { eq, getDb, profiles } from "@autoapply/db";
import { getCurrentUser } from "@/lib/auth";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return new Response("Unauthorized", { status: 401 });
  const [row] = await getDb()
    .select({ name: profiles.resumeFileName, type: profiles.resumeMimeType, data: profiles.resumeData })
    .from(profiles)
    .where(eq(profiles.userId, user.id));
  if (!row?.data) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(row.data), {
    headers: {
      "Content-Type": row.type ?? "application/octet-stream",
      "Content-Disposition": `inline; filename="${encodeURIComponent(row.name ?? "resume")}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
