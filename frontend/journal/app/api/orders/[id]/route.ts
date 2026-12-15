import { getDb, getOrderById, updateOrder } from "@/lib/db";
import { parseOrderPatchBody } from "@/lib/orderPatchValidation";

export const runtime = "nodejs";

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const orderId = decodeURIComponent(id);
  const body = (await request.json()) as Record<string, unknown>;
  const parsed = parseOrderPatchBody(body);
  if ("error" in parsed) {
    return Response.json({ error: parsed.error }, { status: 400 });
  }
  const { patch } = parsed;

  const db = getDb();
  if (patch.reviewed === true) {
    const existing = getOrderById(db, orderId);
    if (!existing) return Response.json({ error: "找不到这笔订单" }, { status: 404 });
    const effectiveGrade = patch.reviewGrade !== undefined ? patch.reviewGrade : existing.reviewGrade;
    const effectiveTrend = patch.trendAlignment !== undefined ? patch.trendAlignment : existing.trendAlignment;
    if (effectiveGrade !== "skip_be" && effectiveGrade !== "skip" && !effectiveTrend) {
      return Response.json({ error: "复盘归档前必须先选择「顺势」或「逆势」" }, { status: 400 });
    }
  }

  const order = updateOrder(db, orderId, patch);
  if (!order) return Response.json({ error: "找不到这笔订单" }, { status: 404 });
  return Response.json(order);
}
