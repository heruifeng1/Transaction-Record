import { addReviewMistake, getDb } from "@/lib/db";
import type { MistakeKind } from "@/lib/types";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = (await request.json()) as Record<string, unknown>;
  const kind: MistakeKind = body.kind === "psychology" ? "psychology" : "technical";
  const text = typeof body.text === "string" ? body.text : "";
  const mistake = addReviewMistake(getDb(), decodeURIComponent(id), kind, text);
  if (!mistake) return Response.json({ error: "找不到复盘窗或错误内容为空" }, { status: 400 });
  return Response.json(mistake);
}
