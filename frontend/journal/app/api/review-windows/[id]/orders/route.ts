import { getDb, replaceReviewWindowLiveOrders } from "@/lib/db";

export const runtime = "nodejs";

export async function PUT(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = (await request.json()) as Record<string, unknown>;
  const orderIds = Array.isArray(body.orderIds)
    ? body.orderIds.filter((item): item is string => typeof item === "string")
    : [];
  const window = replaceReviewWindowLiveOrders(getDb(), decodeURIComponent(id), orderIds);
  if (!window) return Response.json({ error: "找不到复盘窗" }, { status: 404 });
  return Response.json(window);
}
