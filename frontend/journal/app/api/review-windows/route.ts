import { createReviewWindow, getDb, listOrders, listReviewWindows } from "@/lib/db";
import { ordersInTimeRange } from "@/lib/benchmark";

export const runtime = "nodejs";

export async function GET() {
  return Response.json(listReviewWindows());
}

export async function POST(request: Request) {
  const body = (await request.json()) as Record<string, unknown>;
  const startTime = typeof body.startTime === "string" ? body.startTime.trim() : "";
  const endTime = typeof body.endTime === "string" ? body.endTime.trim() : "";
  if (!startTime || !endTime) {
    return Response.json({ error: "需要填写起止时间" }, { status: 400 });
  }
  if (startTime > endTime) {
    return Response.json({ error: "开始时间不能晚于结束时间" }, { status: 400 });
  }
  const db = getDb();
  const liveOrderIds = Array.isArray(body.liveOrderIds)
    ? body.liveOrderIds.filter((id): id is string => typeof id === "string")
    : ordersInTimeRange(listOrders(db), startTime, endTime).map((order) => order.id);
  const window = createReviewWindow(db, {
    title: typeof body.title === "string" ? body.title : "",
    startTime,
    endTime,
    marketNarrative: typeof body.marketNarrative === "string" ? body.marketNarrative : "",
    liveOrderIds,
  });
  return Response.json(window);
}
