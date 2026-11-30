import { deleteReviewWindow, getDb, getReviewWindow, listOrders, updateReviewWindow } from "@/lib/db";

export const runtime = "nodejs";

export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const window = getReviewWindow(getDb(), decodeURIComponent(id));
  if (!window) return Response.json({ error: "找不到复盘窗" }, { status: 404 });
  const orders = listOrders().filter((order) => window.orderLinks.some((link) => link.orderId === order.id));
  return Response.json({ window, orders });
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const body = (await request.json()) as Record<string, unknown>;
  const patch: { title?: string; startTime?: string; endTime?: string; marketNarrative?: string } = {};
  if (typeof body.title === "string") patch.title = body.title;
  if (typeof body.startTime === "string") patch.startTime = body.startTime;
  if (typeof body.endTime === "string") patch.endTime = body.endTime;
  if (typeof body.marketNarrative === "string") patch.marketNarrative = body.marketNarrative;
  const window = updateReviewWindow(getDb(), decodeURIComponent(id), patch);
  if (!window) return Response.json({ error: "找不到复盘窗" }, { status: 404 });
  return Response.json(window);
}

export async function DELETE(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const ok = deleteReviewWindow(getDb(), decodeURIComponent(id));
  if (!ok) return Response.json({ error: "找不到复盘窗" }, { status: 404 });
  return Response.json({ ok: true });
}
