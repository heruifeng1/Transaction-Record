import { deleteReviewMistake, getDb } from "@/lib/db";

export const runtime = "nodejs";

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string; mistakeId: string }> },
) {
  const { mistakeId } = await context.params;
  const ok = deleteReviewMistake(getDb(), decodeURIComponent(mistakeId));
  if (!ok) return Response.json({ error: "找不到这条错误记录" }, { status: 404 });
  return Response.json({ ok: true });
}
