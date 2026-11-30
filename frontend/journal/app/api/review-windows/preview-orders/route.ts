import { ordersInTimeRange } from "@/lib/benchmark";
import { listOrders } from "@/lib/db";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const startTime = url.searchParams.get("startTime") ?? "";
  const endTime = url.searchParams.get("endTime") ?? "";
  if (!startTime || !endTime) {
    return Response.json({ error: "需要 startTime 和 endTime" }, { status: 400 });
  }
  const orders = ordersInTimeRange(listOrders(), startTime, endTime);
  return Response.json(orders);
}
