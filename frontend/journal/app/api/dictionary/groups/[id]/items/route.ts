import { createDictItem, getDb } from "@/lib/db";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = (await request.json()) as { label?: unknown };
  if (typeof body.label !== "string" || !body.label.trim()) {
    return Response.json({ error: "请输入固定词条内容" }, { status: 400 });
  }
  const item = createDictItem(getDb(), decodeURIComponent(id), body.label);
  if (!item) return Response.json({ error: "找不到对应的字典字段" }, { status: 404 });
  return Response.json(item, { status: 201 });
}
