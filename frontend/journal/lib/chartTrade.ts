import type { Order, ProficiencyTone } from "./types";

export function tradeEpoch(value: string): number {
  if (!value) return Number.NaN;
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(value)) return Date.parse(value);
  return Date.parse(`${value}+08:00`);
}

export function chartTrade(
  order: Order,
  extra?: { proficiency?: ProficiencyTone },
): Record<string, unknown> {
  const exitPrice =
    order.source === "benchmark" ? (order.takeProfitPrice ?? order.exitPrice) : order.exitPrice;
  return {
    symbol: order.symbol,
    side: order.side,
    tradeNumber: order.tradeNumber,
    quantity: order.quantity,
    role: order.role,
    entryTime: tradeEpoch(order.entryTime),
    exitTime: tradeEpoch(order.exitTime || order.entryTime),
    entryPrice: order.entryPrice,
    exitPrice,
    stopPrice: order.stopPrice,
    takeProfitPrice: order.takeProfitPrice,
    source: order.source,
    timeIsApproximate: order.timeIsApproximate,
    proficiency: extra?.proficiency ?? "white",
    pnl: order.source === "benchmark" ? order.profitInferred : order.profit,
  };
}
