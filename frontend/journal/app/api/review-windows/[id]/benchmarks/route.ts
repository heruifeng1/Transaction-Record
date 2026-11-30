import { inferBenchmarkAmounts } from "@/lib/benchmark";
import { createBenchmarkOrder, getDb, getReviewWindow, listOrders } from "@/lib/db";
import type { ReviewGrade, Side } from "@/lib/types";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const windowId = decodeURIComponent(id);
  const db = getDb();
  if (!getReviewWindow(db, windowId)) {
    return Response.json({ error: "找不到复盘窗" }, { status: 404 });
  }
  const body = (await request.json()) as Record<string, unknown>;
  const symbol = typeof body.symbol === "string" ? body.symbol.trim() : "";
  const side: Side = body.side === "short" ? "short" : "long";
  const entryTime = typeof body.entryTime === "string" ? body.entryTime.trim() : "";
  const entryPrice = Number(body.entryPrice);
  const takeProfitPrice = Number(body.takeProfitPrice);
  const stopPrice = Number(body.stopPrice);
  if (!symbol || !entryTime || !Number.isFinite(entryPrice) || !Number.isFinite(takeProfitPrice) || !Number.isFinite(stopPrice)) {
    return Response.json({ error: "标杆需要品种、方向、入场时间、入场价、止盈价、止损价" }, { status: 400 });
  }
  const quantity = body.quantity == null || body.quantity === "" ? null : Number(body.quantity);
  const liveOrders = listOrders(db);
  const inferred = inferBenchmarkAmounts({
    symbol,
    side,
    entryPrice,
    takeProfitPrice,
    stopPrice,
    quantity: Number.isFinite(quantity as number) ? (quantity as number) : null,
    liveOrders,
  });
  const profitInferred =
    body.profitInferred == null || body.profitInferred === ""
      ? inferred.profitInferred
      : Number(body.profitInferred);
  const customFields =
    body.customFields && typeof body.customFields === "object" && !Array.isArray(body.customFields)
      ? (body.customFields as Record<string, string[]>)
      : {};
  const reviewGrade: ReviewGrade | null =
    body.reviewGrade === "red_flag" ? "red_flag" : body.reviewGrade === null ? null : "a_plus";
  const order = createBenchmarkOrder(db, {
    symbol,
    side,
    entryTime,
    entryPrice,
    takeProfitPrice,
    stopPrice,
    quantity: Number.isFinite(quantity as number) ? (quantity as number) : null,
    profitInferred: Number.isFinite(profitInferred as number) ? (profitInferred as number) : null,
    customFields,
    reviewGrade,
    description: typeof body.description === "string" ? body.description : "",
    windowId,
    ideal: body.ideal === true,
  });
  return Response.json({
    order,
    inferred,
  });
}
