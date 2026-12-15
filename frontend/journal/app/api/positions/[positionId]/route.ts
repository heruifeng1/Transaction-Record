import { getDb, listOrdersByPositionId, updatePositionOrders } from "@/lib/db";
import { parseOrderPatchBody } from "@/lib/orderPatchValidation";

export const runtime = "nodejs";

export async function PATCH(request: Request, context: { params: Promise<{ positionId: string }> }) {
  const { positionId: rawPositionId } = await context.params;
  const positionId = decodeURIComponent(rawPositionId);
  const body = (await request.json()) as Record<string, unknown>;
  const parsed = parseOrderPatchBody(body);
  if ("error" in parsed) {
    return Response.json({ error: parsed.error }, { status: 400 });
  }
  const { patch } = parsed;

  const db = getDb();
  const existingLegs = listOrdersByPositionId(db, positionId);
  if (existingLegs.length === 0) {
    return Response.json({ error: "找不到对应头寸的订单" }, { status: 404 });
  }

  if (patch.reviewed === true) {
    const effectiveGrade =
      patch.reviewGrade !== undefined ? patch.reviewGrade : existingLegs[0].reviewGrade;
    const existingTrend = existingLegs.find((l) => l.trendAlignment != null)?.trendAlignment ?? null;
    const effectiveTrend = patch.trendAlignment !== undefined ? patch.trendAlignment : existingTrend;
    if (effectiveGrade !== "skip_be" && effectiveGrade !== "skip" && !effectiveTrend) {
      return Response.json({ error: "整笔头寸确认归档前必须先选择「顺势」或「逆势」" }, { status: 400 });
    }
  }

  const orders = updatePositionOrders(db, positionId, patch);
  return Response.json({ positionId, orders });
}
