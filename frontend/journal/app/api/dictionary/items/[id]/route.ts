import { deleteDictItem, getDb, updateDictItem } from "@/lib/db";

export const runtime = "nodejs";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = (await request.json()) as { label?: unknown; sortOrder?: unknown };
  const patch: { label?: string; sortOrder?: number } = {};
  if (body.label !== undefined) {
    if (typeof body.label !== "string" || !body.label.trim()) {
      return Response.json({ error: "词条内容不能为空" }, { status: 400 });
    }
    patch.label = body.label;
  }
  if (body.sortOrder !== undefined) {
    if (typeof body.sortOrder !== "number" || !Number.isFinite(body.sortOrder)) {
      return Response.json({ error: "排序号必须是数字" }, { status: 400 });
    }
    patch.sortOrder = body.sortOrder;
  }
  const updated = updateDictItem(getDb(), decodeURIComponent(id), patch);
  if (!updated) return Response.json({ error: "找不到该词条" }, { status: 404 });
  return Response.json(updated);
}

export async function DELETE(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const deleted = deleteDictItem(getDb(), decodeURIComponent(id));
  if (!deleted) return Response.json({ error: "找不到该词条" }, { status: 404 });
  return Response.json({ ok: true });
}
