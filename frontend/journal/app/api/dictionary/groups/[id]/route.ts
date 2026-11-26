import { deleteDictGroup, getDb, updateDictGroup } from "@/lib/db";

export const runtime = "nodejs";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = (await request.json()) as {
    name?: unknown;
    trigger?: unknown;
    multiSelect?: unknown;
    showAsColumn?: unknown;
    sortOrder?: unknown;
  };
  const patch: {
    name?: string;
    trigger?: string;
    multiSelect?: boolean;
    showAsColumn?: boolean;
    sortOrder?: number;
  } = {};

  if (body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim()) {
      return Response.json({ error: "字段名称不能为空" }, { status: 400 });
    }
    patch.name = body.name;
  }
  if (body.trigger !== undefined) {
    if (typeof body.trigger !== "string" || !body.trigger.trim()) {
      return Response.json({ error: "触发词不能为空" }, { status: 400 });
    }
    patch.trigger = body.trigger;
  }
  if (body.multiSelect !== undefined) {
    if (typeof body.multiSelect !== "boolean") {
      return Response.json({ error: "multiSelect 必须是布尔值" }, { status: 400 });
    }
    patch.multiSelect = body.multiSelect;
  }
  if (body.showAsColumn !== undefined) {
    if (typeof body.showAsColumn !== "boolean") {
      return Response.json({ error: "showAsColumn 必须是布尔值" }, { status: 400 });
    }
    patch.showAsColumn = body.showAsColumn;
  }
  if (body.sortOrder !== undefined) {
    if (typeof body.sortOrder !== "number" || !Number.isFinite(body.sortOrder)) {
      return Response.json({ error: "sortOrder 必须是数字" }, { status: 400 });
    }
    patch.sortOrder = body.sortOrder;
  }

  try {
    const updated = updateDictGroup(getDb(), decodeURIComponent(id), patch);
    if (!updated) return Response.json({ error: "找不到该字典字段" }, { status: 404 });
    return Response.json(updated);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes("UNIQUE")) {
      return Response.json({ error: "该斜杠触发词已存在" }, { status: 409 });
    }
    return Response.json({ error: msg || "更新字段失败" }, { status: 500 });
  }
}

export async function DELETE(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const deleted = deleteDictGroup(getDb(), decodeURIComponent(id));
  if (!deleted) return Response.json({ error: "找不到该字典字段" }, { status: 404 });
  return Response.json({ ok: true });
}
