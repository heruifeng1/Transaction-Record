import { rootSymbol } from "./groupSessions";
import type { Order, TradeStyle } from "./types";

export interface TradeStyleContext {
  legCount: number;
  positionDurationMin: number;
  distinctExitTimes: number;
  firstExitMs: number;
  localBurstPositions: number;
}

const SCALP_UNITS: Record<string, number> = {
  MES: 5,
  ES: 5,
  MNQ: 20,
  NQ: 20,
  MYM: 35,
  YM: 35,
  M2K: 4,
  RTY: 4,
  MGC: 3,
  GC: 3,
  MCL: 0.25,
  CL: 0.25,
};

function parseEpochMs(value: string): number {
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isFinite(ms) ? ms : 0;
}

function scalpUnit(symbol: string, entryPrice: number | null): number {
  const root = rootSymbol(symbol);
  if (root && SCALP_UNITS[root] != null) return SCALP_UNITS[root];
  return Math.max(0.01, Math.abs(entryPrice ?? 0) * 0.001);
}

/**
 * 基于价格行为（持仓结构、标准化波动幅度、MAE/MFE 盈亏比、回撤容忍度、局部交易频率）
 * 为单笔成交计算 Scalp / Swing 评分，阈值 >= 15 判为 swing。
 */
export function scoreTradeStyle(
  order: Order,
  context: TradeStyleContext,
): { style: TradeStyle; score: number } {
  let score = 0;

  const entryMs = parseEpochMs(order.entryTime);
  const exitMs = parseEpochMs(order.exitTime);
  const orderDurationMin = Math.max(0, (exitMs - entryMs) / 60000);
  const durMin = 0.7 * orderDurationMin + 0.3 * context.positionDurationMin;

  if (durMin >= 25) score += 40;
  else if (durMin >= 15) score += 28;
  else if (durMin >= 10) score += 10;
  else if (durMin >= 5) score -= 8;
  else if (durMin >= 2) score -= 22;
  else score -= 35;

  if (order.bars != null && order.bars >= 10) score += 15;

  const move =
    order.entryPrice != null && order.exitPrice != null
      ? Math.abs(order.exitPrice - order.entryPrice)
      : 0;
  const moveR = move / scalpUnit(order.symbol, order.entryPrice);

  if (moveR >= 3.5) score += 30;
  else if (moveR >= 2.2) score += 18;
  else if (moveR >= 1.5) score += 6;
  else if (moveR >= 0.9) score -= 10;
  else score -= 22;

  const mae = order.mae;
  const mfe = order.mfe;
  // NinjaTrader 在无逐 tick 跟踪时常导出 mae === mfe === |毛利|，仅在二者有效分离时使用盈亏比特征。
  if (
    mae != null &&
    mfe != null &&
    mae > 0 &&
    mfe > 0 &&
    Math.abs(mfe - mae) / Math.max(mfe, mae) > 0.05
  ) {
    const rr = mfe / mae;
    if (rr >= 2.5) score += 20;
    else if (rr >= 1.8) score += 12;
    else if (rr <= 1.1) score -= 12;

    if (order.etd != null && order.profit != null && order.profit > 0 && order.etd / mfe >= 0.3 && durMin >= 8) {
      score += 10;
    }
  }

  if (context.distinctExitTimes >= 2) {
    if (exitMs > context.firstExitMs && moveR >= 1.6 && orderDurationMin >= 5) score += 12;
    else if (exitMs === context.firstExitMs && orderDurationMin < 5 && moveR < 1.5) score -= 8;
  }
  if (context.legCount >= 2 && context.positionDurationMin >= 15) {
    score += 8;
  }

  if (context.localBurstPositions >= 5) score -= 10;
  else if (context.localBurstPositions <= 2 && durMin >= 10) score += 8;

  return {
    style: score >= 15 ? "swing" : "scalp",
    score,
  };
}

export function classifyTradeStyle(orders: Order[]): Order[] {
  if (orders.length === 0) return orders;

  const byPosition = new Map<string, Order[]>();
  for (const order of orders) {
    const key = order.positionId || order.id;
    const list = byPosition.get(key);
    if (list) list.push(order);
    else byPosition.set(key, [order]);
  }

  const posInfo = new Map<
    string,
    {
      account: string;
      symbol: string;
      minEntryMs: number;
      maxExitMs: number;
      positionDurationMin: number;
      distinctExitTimes: number;
      firstExitMs: number;
      legCount: number;
    }
  >();
  const sessionPositions = new Map<string, number[]>();

  for (const [posKey, legs] of byPosition.entries()) {
    const first = legs[0];
    let minEntryMs = Infinity;
    let maxExitMs = -Infinity;
    let firstExitMs = Infinity;
    const exitTimes = new Set<number>();

    for (const leg of legs) {
      const entryMs = parseEpochMs(leg.entryTime);
      const exitMs = parseEpochMs(leg.exitTime);
      if (entryMs < minEntryMs) minEntryMs = entryMs;
      if (exitMs > maxExitMs) maxExitMs = exitMs;
      if (exitMs < firstExitMs) firstExitMs = exitMs;
      exitTimes.add(exitMs);
    }

    const positionDurationMin = Math.max(0, (maxExitMs - minEntryMs) / 60000);
    posInfo.set(posKey, {
      account: first.account,
      symbol: first.symbol,
      minEntryMs,
      maxExitMs,
      positionDurationMin,
      distinctExitTimes: exitTimes.size,
      firstExitMs,
      legCount: legs.length,
    });

    const sessionKey = `${first.account}\0${first.symbol}`;
    const times = sessionPositions.get(sessionKey);
    if (times) times.push(minEntryMs);
    else sessionPositions.set(sessionKey, [minEntryMs]);
  }

  const windowMs = 30 * 60 * 1000;
  return orders.map((order) => {
    const posKey = order.positionId || order.id;
    const info = posInfo.get(posKey)!;
    const sessionTimes = sessionPositions.get(`${info.account}\0${info.symbol}`) ?? [];
    let localBurstPositions = 0;
    for (const entryMs of sessionTimes) {
      if (Math.abs(entryMs - info.minEntryMs) <= windowMs) {
        localBurstPositions += 1;
      }
    }
    const { style } = scoreTradeStyle(order, {
      legCount: info.legCount,
      positionDurationMin: info.positionDurationMin,
      distinctExitTimes: info.distinctExitTimes,
      firstExitMs: info.firstExitMs,
      localBurstPositions,
    });
    return {
      ...order,
      tradeStyle: style,
    };
  });
}
