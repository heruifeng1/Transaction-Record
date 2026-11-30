import { inferBenchmarkAmounts } from "@/lib/benchmark";
import { listOrders } from "@/lib/db";
import type { Side } from "@/lib/types";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const symbol = url.searchParams.get("symbol") ?? "";
  const side: Side = url.searchParams.get("side") === "short" ? "short" : "long";
  const entryPrice = Number(url.searchParams.get("entryPrice"));
  const takeProfitPrice = Number(url.searchParams.get("takeProfitPrice"));
  const stopPrice = Number(url.searchParams.get("stopPrice"));
  const qtyRaw = url.searchParams.get("quantity");
  const quantity = qtyRaw == null || qtyRaw === "" ? null : Number(qtyRaw);
  if (!symbol || !Number.isFinite(entryPrice) || !Number.isFinite(takeProfitPrice) || !Number.isFinite(stopPrice)) {
    return Response.json({ error: "需要品种、入场价、止盈价、止损价" }, { status: 400 });
  }
  const inferred = inferBenchmarkAmounts({
    symbol,
    side,
    entryPrice,
    takeProfitPrice,
    stopPrice,
    quantity: Number.isFinite(quantity as number) ? (quantity as number) : null,
    liveOrders: listOrders(),
  });
  return Response.json(inferred);
}
