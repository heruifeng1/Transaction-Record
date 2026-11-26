import { getDb, getOrderById, updateOrder, type OrderPatch } from "@/lib/db";

export const runtime = "nodejs";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const orderId = decodeURIComponent(id);
  const body = (await request.json()) as {
    background?: unknown;
    description?: unknown;
    improvement?: unknown;
    tradeStyle?: unknown;
    trendAlignment?: unknown;
    reviewed?: unknown;
    customFields?: unknown;
  };
  const patch: OrderPatch = {};

  if (body.background !== undefined) {
    if (typeof body.background !== "string") {
      return Response.json({ error: "背景需要是文本" }, { status: 400 });
    }
    patch.background = body.background;
  }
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
  if (body.trendAlignment !== undefined) {
    if (body.trendAlignment !== null && body.trendAlignment !== "with_trend" && body.trendAlignment !== "counter_trend") {
      return Response.json({ error: "顺/逆势必须是 with_trend、counter_trend 或 null" }, { status: 400 });
    }
    patch.trendAlignment = body.trendAlignment;
  }
  if (body.reviewed !== undefined) {
    if (typeof body.reviewed !== "boolean") {
      return Response.json({ error: "归档状态需要是布尔值" }, { status: 400 });
    }
    patch.reviewed = body.reviewed;
  }
  if (body.customFields !== undefined) {
    if (!body.customFields || typeof body.customFields !== "object" || Array.isArray(body.customFields)) {
      return Response.json({ error: "自定义字段格式不正确" }, { status: 400 });
    }
    const cleaned: Record<string, string[]> = {};
    for (const [key, val] of Object.entries(body.customFields)) {
      if (!Array.isArray(val) || val.some((v) => typeof v !== "string")) {
        return Response.json({ error: "自定义字段格式不正确" }, { status: 400 });
      }
      const items = [...new Set(val.map((v) => v.trim()).filter(Boolean))];
      if (items.length > 0) cleaned[key] = items;
    }
    patch.customFields = cleaned;
  }
  if (
    patch.background === undefined &&
    patch.description === undefined &&
    patch.improvement === undefined &&
    patch.tradeStyle === undefined &&
    patch.trendAlignment === undefined &&
    patch.reviewed === undefined &&
    patch.customFields === undefined
  ) {
    return Response.json({ error: "没有提供需要更新的字段" }, { status: 400 });
  }

  const db = getDb();
  if (patch.reviewed === true) {
    const existing = getOrderById(db, orderId);
    if (!existing) return Response.json({ error: "找不到这笔订单" }, { status: 404 });
    const effectiveTrend = patch.trendAlignment !== undefined ? patch.trendAlignment : existing.trendAlignment;
    if (!effectiveTrend) {
      return Response.json({ error: "复盘归档前必须先选择「顺势」或「逆势」" }, { status: 400 });
    }
  }

  const order = updateOrder(db, orderId, patch);
  if (!order) return Response.json({ error: "找不到这笔订单" }, { status: 404 });
  return Response.json(order);
}
