import { rootSymbol } from "./groupSessions";
import type { Order, Side } from "./types";

export const BENCHMARK_POINT_VALUE_MIN_SAMPLES = 3;

export interface PointValueEstimate {
  symbol: string;
  sampleCount: number;
  pointValue: number;
  typicalQty: number | null;
}

export interface BenchmarkAmountEstimate {
  takeProfitAmount: number | null;
  stopAmount: number | null;
  profitInferred: number | null;
  pointValue: number | null;
  sampleCount: number;
  typicalQty: number | null;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function inferPointValue(liveOrders: Order[], symbol: string): PointValueEstimate | null {
  const root = rootSymbol(symbol);
  const pointValues: number[] = [];
  const quantities: number[] = [];
  for (const order of liveOrders) {
    if (order.source === "benchmark") continue;
    if (rootSymbol(order.symbol) !== root) continue;
    const entry = order.entryPrice;
    const exit = order.exitPrice;
    const profit = order.profit;
    if (entry == null || exit == null || profit == null) continue;
    const move = Math.abs(exit - entry);
    if (!(move > 0) || !Number.isFinite(profit)) continue;
    pointValues.push(Math.abs(profit) / move);
    if (order.quantity != null && order.quantity > 0) quantities.push(order.quantity);
  }
  if (pointValues.length < BENCHMARK_POINT_VALUE_MIN_SAMPLES) {
    return pointValues.length === 0
      ? null
      : {
          symbol: root,
          sampleCount: pointValues.length,
          pointValue: round2(median(pointValues) ?? 0),
          typicalQty: median(quantities),
        };
  }
  return {
    symbol: root,
    sampleCount: pointValues.length,
    pointValue: round2(median(pointValues) ?? 0),
    typicalQty: median(quantities),
  };
}

export function inferBenchmarkAmounts(input: {
  symbol: string;
  side: Side;
  entryPrice: number;
  takeProfitPrice: number;
  stopPrice: number;
  quantity?: number | null;
  liveOrders: Order[];
}): BenchmarkAmountEstimate {
  const estimate = inferPointValue(input.liveOrders, input.symbol);
  const empty: BenchmarkAmountEstimate = {
    takeProfitAmount: null,
    stopAmount: null,
    profitInferred: null,
    pointValue: estimate?.pointValue ?? null,
    sampleCount: estimate?.sampleCount ?? 0,
    typicalQty: estimate?.typicalQty ?? null,
  };
  if (!estimate || estimate.sampleCount < BENCHMARK_POINT_VALUE_MIN_SAMPLES) return empty;

  let pointValue = estimate.pointValue;
  if (
    input.quantity != null &&
    input.quantity > 0 &&
    estimate.typicalQty != null &&
    estimate.typicalQty > 0
  ) {
    pointValue = pointValue * (input.quantity / estimate.typicalQty);
  }

  const tpMove = Math.abs(input.takeProfitPrice - input.entryPrice);
  const slMove = Math.abs(input.stopPrice - input.entryPrice);
  const takeProfitAmount = round2(tpMove * pointValue);
  const stopAmount = round2(slMove * pointValue);
  const tpIsWin =
    input.side === "long"
      ? input.takeProfitPrice > input.entryPrice
      : input.takeProfitPrice < input.entryPrice;
  return {
    takeProfitAmount,
    stopAmount,
    profitInferred: tpIsWin ? takeProfitAmount : -takeProfitAmount,
    pointValue: round2(pointValue),
    sampleCount: estimate.sampleCount,
    typicalQty: estimate.typicalQty,
  };
}

export function ordersInTimeRange(orders: Order[], startTime: string, endTime: string): Order[] {
  return orders.filter((order) => {
    if (order.source === "benchmark") return false;
    return order.entryTime >= startTime && order.entryTime <= endTime;
  });
}
