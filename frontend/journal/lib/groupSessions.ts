import type { Order } from "./types";

export interface SessionOrderRow {
  order: Order;
  isPositionStart: boolean;
  isMultiLeg: boolean;
  positionLegIndex: number;
  positionLegCount: number;
  positionProfit: number;
  positionStripe: 0 | 1;
}

export interface TradingSession {
  sessionId: string;
  label: string;
  shortLabel: string;
  startTime: string;
  endTime: string;
  startDate: string;
  durationMinutes: number;
  durationText: string;
  timeRangeText: string;
  densityTag: "零散" | "密集" | null;
  symbols: string[];
  accounts: string[];
  orderCount: number;
  positionCount: number;
  winCount: number;
  lossCount: number;
  breakevenCount: number;
  winRate: number | null;
  scalpCount: number;
  swingCount: number;
  netProfit: number;
  rows: SessionOrderRow[];
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function parseEpochMs(value: string): number {
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isFinite(ms) ? ms : 0;
}

export const BREAKEVEN_PROFIT_THRESHOLD = 5;

export interface WinRateSummary {
  winCount: number;
  lossCount: number;
  breakevenCount: number;
  winRate: number | null;
}

/**
 * 统计胜率：|profit| < breakevenThreshold 视作打平，不计入胜负样本。
 */
export function summarizeWinRate(
  orders: Pick<Order, "profit">[],
  breakevenThreshold = BREAKEVEN_PROFIT_THRESHOLD,
): WinRateSummary {
  let winCount = 0;
  let lossCount = 0;
  let breakevenCount = 0;
  for (const order of orders) {
    if (order.profit == null) continue;
    if (Math.abs(order.profit) < breakevenThreshold) {
      breakevenCount += 1;
    } else if (order.profit > 0) {
      winCount += 1;
    } else {
      lossCount += 1;
    }
  }
  const decided = winCount + lossCount;
  return {
    winCount,
    lossCount,
    breakevenCount,
    winRate: decided > 0 ? Math.round((winCount / decided) * 100) : null,
  };
}

export function rootSymbol(symbol: string): string {
  return symbol.trim().split(/[\s./:-]+/)[0]?.toUpperCase() || symbol;
}

function sessionPeriod(isoTime: string): { full: string; short: string } {
  const hh = Number(isoTime.slice(11, 13)) || 0;
  const mm = Number(isoTime.slice(14, 16)) || 0;
  const mins = hh * 60 + mm;
  if (mins >= 360 && mins < 720) return { full: "早盘", short: "早盘" };
  if (mins >= 720 && mins < 1080) return { full: "午盘", short: "午盘" };
  if (mins >= 1080 && mins < 1290) return { full: "傍晚/盘前", short: "傍晚" };
  return { full: "晚盘", short: "晚盘" };
}

function weekdayLabel(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  if (!y || !m || !d) return "";
  const day = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return WEEKDAYS[day] ?? "";
}

function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes}分钟`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}小时${m}分` : `${h}小时`;
}

function formatSessionRange(startTime: string, endTime: string): string {
  const sDate = startTime.slice(0, 10);
  const eDate = endTime.slice(0, 10);
  const sHM = startTime.slice(11, 16);
  const eHM = endTime.slice(11, 16);
  if (sDate === eDate) return `${sHM} ~ ${eHM}`;
  const sMs = Date.parse(`${sDate}T00:00:00Z`);
  const eMs = Date.parse(`${eDate}T00:00:00Z`);
  const dayDiff = Math.round((eMs - sMs) / 86400000);
  if (dayDiff === 1) return `${sHM} ~ 次日 ${eHM}`;
  return `${sHM} ~ ${eDate.slice(5)} ${eHM}`;
}

/**
 * 将按时间散落的成交记录按 >= gapHours 小时空档聚合为连续交易时段（时间块），
 * 默认按最新时段在前返回，并在时段内部保持时间正序与同头寸连续条纹标识。
 */
export function groupOrdersIntoSessions(orders: Order[], gapHours = 2): TradingSession[] {
  if (orders.length === 0) return [];

  const sorted = [...orders].sort((a, b) => {
    const byEntry = a.entryTime.localeCompare(b.entryTime);
    if (byEntry !== 0) return byEntry;
    const byExit = a.exitTime.localeCompare(b.exitTime);
    if (byExit !== 0) return byExit;
    return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
  });

  const gapMs = gapHours * 60 * 60 * 1000;
  const buckets: { orders: Order[]; startTime: string; endTime: string; maxExitMs: number }[] = [];
  let current: Order[] = [];
  let startTime = "";
  let endTime = "";
  let maxExitMs = -Infinity;

  const flush = () => {
    if (current.length === 0) return;
    buckets.push({ orders: current, startTime, endTime, maxExitMs });
  };

  for (const order of sorted) {
    const entryMs = parseEpochMs(order.entryTime);
    const exitMs = parseEpochMs(order.exitTime);
    if (current.length > 0 && entryMs - maxExitMs >= gapMs) {
      flush();
      current = [];
      startTime = "";
      endTime = "";
      maxExitMs = -Infinity;
    }
    if (!startTime || order.entryTime < startTime) startTime = order.entryTime;
    if (!endTime || order.exitTime > endTime) endTime = order.exitTime;
    if (exitMs > maxExitMs) maxExitMs = exitMs;
    current.push(order);
  }
  flush();

  const sessions: TradingSession[] = buckets.map((bucket) => {
    const posStats = new Map<string, { count: number; profit: number }>();
    let scalpCount = 0;
    let swingCount = 0;
    let netProfit = 0;

    for (const order of bucket.orders) {
      const p = order.profit ?? 0;
      netProfit += p;
      if (order.tradeStyle === "swing") swingCount += 1;
      else scalpCount += 1;

      const stat = posStats.get(order.positionId);
      if (stat) {
        stat.count += 1;
        stat.profit += p;
      } else {
        posStats.set(order.positionId, { count: 1, profit: p });
      }
    }
    const winStats = summarizeWinRate(bucket.orders);

    const seenPos = new Map<string, number>();
    let prevPositionId = "";
    let stripe: 0 | 1 = 1;
    const rows: SessionOrderRow[] = bucket.orders.map((order) => {
      const stat = posStats.get(order.positionId)!;
      const legIdx = (seenPos.get(order.positionId) ?? 0) + 1;
      seenPos.set(order.positionId, legIdx);
      const isPositionStart = order.positionId !== prevPositionId;
      if (isPositionStart) {
        stripe = stripe === 0 ? 1 : 0;
        prevPositionId = order.positionId;
      }
      return {
        order,
        isPositionStart,
        isMultiLeg: stat.count > 1,
        positionLegIndex: legIdx,
        positionLegCount: stat.count,
        positionProfit: Math.round(stat.profit * 100) / 100,
        positionStripe: stripe,
      };
    });

    const startMs = parseEpochMs(bucket.startTime);
    const endMs = parseEpochMs(bucket.endTime);
    const durationMinutes = Math.max(1, Math.round((endMs - startMs) / 60000));
    const startDate = bucket.startTime.slice(0, 10);
    const period = sessionPeriod(bucket.startTime);
    const weekday = weekdayLabel(startDate);
    const positionCount = posStats.size;

    let densityTag: TradingSession["densityTag"] = null;
    if (positionCount <= 2 && durationMinutes <= 30) densityTag = "零散";
    else if (bucket.orders.length >= 10) densityTag = "密集";

    const safeId = `sess-${bucket.startTime.replace(/[^0-9]/g, "")}`;
    return {
      sessionId: safeId,
      label: `${startDate}${weekday ? ` ${weekday}` : ""} · ${period.full}`,
      shortLabel: `${startDate.slice(5)} ${period.short}`,
      startTime: bucket.startTime,
      endTime: bucket.endTime,
      startDate,
      durationMinutes,
      durationText: formatDuration(durationMinutes),
      timeRangeText: formatSessionRange(bucket.startTime, bucket.endTime),
      densityTag,
      symbols: [...new Set(bucket.orders.map((order) => rootSymbol(order.symbol)))],
      accounts: [...new Set(bucket.orders.map((order) => order.account || "未填账户"))],
      orderCount: bucket.orders.length,
      positionCount,
      winCount: winStats.winCount,
      lossCount: winStats.lossCount,
      breakevenCount: winStats.breakevenCount,
      winRate: winStats.winRate,
      scalpCount,
      swingCount,
      netProfit: Math.round(netProfit * 100) / 100,
      rows,
    };
  });

  // 默认最新时段在前，便于优先复盘最近交易
  return sessions.reverse();
}
