import { getDb, updateOrder, type OrderPatch } from "@/lib/db";

export const runtime = "nodejs";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = (await request.json()) as {
    description?: unknown;
    improvement?: unknown;
    tradeStyle?: unknown;
  };
  const patch: OrderPatch = {};

  if (body.description !== undefined) {
    if (typeof body.description !== "string") {
      return Response.json({ error: "描述需要是文本" }, { status: 400 });
    }
    patch.description = body.description;
  }
  if (body.improvement !== undefined) {
    if (typeof body.improvement !== "string") {
      return Response.json({ error: "改进需要是文本" }, { status: 400 });
    }
    patch.improvement = body.improvement;
  }
  if (body.tradeStyle !== undefined) {
    if (body.tradeStyle !== "scalp" && body.tradeStyle !== "swing") {
      return Response.json({ error: "类型必须是 scalp 或 swing" }, { status: 400 });
    }
    patch.tradeStyle = body.tradeStyle;
  }
  if (patch.description === undefined && patch.improvement === undefined && patch.tradeStyle === undefined) {
    return Response.json({ error: "没有提供需要更新的字段" }, { status: 400 });
  }

  const order = updateOrder(getDb(), decodeURIComponent(id), patch);
  if (!order) return Response.json({ error: "找不到这笔订单" }, { status: 404 });
  return Response.json(order);
}
