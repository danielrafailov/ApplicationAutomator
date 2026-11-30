import { and, applications, eq, getDb } from "@autoapply/db";
import { getCurrentUser } from "@/lib/auth";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await getCurrentUser();
  if (!user) return new Response("Unauthorized", { status: 401 });
  const { id } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return new Response("Not found", { status: 404 });
  const [row] = await getDb()
    .select({ screenshot: applications.screenshot })
    .from(applications)
    .where(and(eq(applications.id, id), eq(applications.userId, user.id)));
  if (!row?.screenshot) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(row.screenshot), {
    headers: { "Content-Type": "image/png", "Cache-Control": "private, no-store" },
  });
}
