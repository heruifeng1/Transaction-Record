import { batchSkipBreakevenOrders, getDb } from "@/lib/db";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const body = (await request.json()) as { ids?: unknown; note?: unknown };
  if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) {
    return Response.json({ error: "请提供有效的订单 id 列表" }, { status: 400 });
  }
  const ids = body.ids.map((id) => id.trim()).filter(Boolean);
  if (ids.length === 0) {
    return Response.json({ error: "没有可归档的打平订单" }, { status: 400 });
  }
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : undefined;

  const db = getDb();
  const orders = batchSkipBreakevenOrders(db, ids, note);
  return Response.json({ count: orders.length, orders });
}
