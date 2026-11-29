import { getDb, getOrderById, listOrdersByPositionId, updateOrder, updatePositionOrders } from "@/lib/db";
import { deleteScreenshotFile, saveOrderScreenshot } from "@/lib/screenshots";
import type { Order } from "@/lib/types";

export const runtime = "nodejs";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const orderId = decodeURIComponent(id);
  const body = (await request.json()) as { dataUrl?: unknown; syncPosition?: unknown };
  if (typeof body.dataUrl !== "string" || !body.dataUrl.trim()) {
    return Response.json({ error: "缺少截图数据" }, { status: 400 });
  }

  const db = getDb();
  const existing = getOrderById(db, orderId);
  if (!existing) {
    return Response.json({ error: "找不到这笔订单" }, { status: 404 });
  }

  let saved: { filename: string; fullPath: string };
  try {
    saved = saveOrderScreenshot(orderId, body.dataUrl);
  } catch (reason) {
    return Response.json(
      { error: reason instanceof Error ? reason.message : "保存截图失败" },
      { status: 400 },
    );
  }

  const syncPosition = body.syncPosition === true && existing.positionId;
  let updatedOrders: Order[] = [];
  if (syncPosition) {
    const legs = listOrdersByPositionId(db, existing.positionId);
    const merged = [...new Set([...legs.flatMap((l) => l.screenshots ?? []), saved.filename])];
    updatedOrders = updatePositionOrders(db, existing.positionId, { screenshots: merged });
  } else {
    const nextShots = [...new Set([...(existing.screenshots ?? []), saved.filename])];
    const updated = updateOrder(db, orderId, { screenshots: nextShots });
    if (updated) updatedOrders = [updated];
  }

  const updatedOrder = updatedOrders.find((o) => o.id === orderId) ?? updatedOrders[0] ?? existing;
  return Response.json({
    filename: saved.filename,
    url: `/api/screenshots/${encodeURIComponent(saved.filename)}`,
    order: updatedOrder,
    orders: updatedOrders,
  });
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const orderId = decodeURIComponent(id);
  const { searchParams } = new URL(request.url);
  const filename = (searchParams.get("file") ?? "").trim();
  const syncPosition = searchParams.get("syncPosition") === "1";
  if (!filename) {
    return Response.json({ error: "缺少 file 参数" }, { status: 400 });
  }

  const db = getDb();
  const existing = getOrderById(db, orderId);
  if (!existing) {
    return Response.json({ error: "找不到这笔订单" }, { status: 404 });
  }

  let updatedOrders: Order[] = [];
  if (syncPosition && existing.positionId) {
    const legs = listOrdersByPositionId(db, existing.positionId);
    const remaining = [...new Set(legs.flatMap((l) => l.screenshots ?? []).filter((f) => f !== filename))];
    updatedOrders = updatePositionOrders(db, existing.positionId, { screenshots: remaining });
  } else {
    const nextShots = (existing.screenshots ?? []).filter((f) => f !== filename);
    const updated = updateOrder(db, orderId, { screenshots: nextShots });
    if (updated) updatedOrders = [updated];
  }

  // 检查是否仍有其他订单引用同一文件名
  const stillReferenced = db
    .prepare("SELECT COUNT(*) AS c FROM orders WHERE screenshots LIKE ?")
    .get(`%${filename}%`) as { c: number } | undefined;
  if (!stillReferenced || Number(stillReferenced.c) === 0) {
    deleteScreenshotFile(filename);
  }

  const updatedOrder = updatedOrders.find((o) => o.id === orderId) ?? updatedOrders[0] ?? existing;
  return Response.json({ order: updatedOrder, orders: updatedOrders });
}
