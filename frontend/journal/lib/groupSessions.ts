import type { Order, ReviewGrade, Side, TradeStyle, TrendAlignment } from "./types";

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

const FUTURES_ROOTS = new Set([
  "MES",
  "MNQ",
  "MYM",
  "M2K",
  "MGC",
  "MCL",
  "ES",
  "NQ",
  "YM",
  "RTY",
  "GC",
  "CL",
]);

export function rootSymbol(symbol: string): string {
  const token = symbol.trim().split(/[\s./:-]+/)[0]?.toUpperCase() || symbol;
  const stripped = token.replace(/[FGHJKMNQUVXZ]\d{1,2}$/, "");
  if (stripped && FUTURES_ROOTS.has(stripped)) return stripped;
  return token;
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

export type ReviewPnlSort = "profit_desc" | "loss_desc";

/**
 * 在复盘模式下跨时段统一按单笔盈亏排序，便于优先复盘盈利最多或亏损最多的成交。
 */
export function sortOrdersByPnl(orders: Order[], sort: ReviewPnlSort): SessionOrderRow[] {
  if (orders.length === 0) return [];

  const chronological = [...orders].sort((a, b) => {
    const byEntry = a.entryTime.localeCompare(b.entryTime);
    if (byEntry !== 0) return byEntry;
    const byExit = a.exitTime.localeCompare(b.exitTime);
    if (byExit !== 0) return byExit;
    return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
  });

  const posStats = new Map<string, { count: number; profit: number }>();
  const legIndexById = new Map<string, number>();
  for (const order of chronological) {
    const stat = posStats.get(order.positionId);
    if (stat) {
      stat.count += 1;
      stat.profit += order.profit ?? 0;
      legIndexById.set(order.id, stat.count);
    } else {
      posStats.set(order.positionId, { count: 1, profit: order.profit ?? 0 });
      legIndexById.set(order.id, 1);
    }
  }

  const sorted = [...orders].sort((a, b) => {
    if (a.profit != null || b.profit != null) {
      if (a.profit == null) return 1;
      if (b.profit == null) return -1;
      const diff = sort === "profit_desc" ? b.profit - a.profit : a.profit - b.profit;
      if (diff !== 0) return diff;
    }
    const byEntry = b.entryTime.localeCompare(a.entryTime);
    if (byEntry !== 0) return byEntry;
    return b.tradeNumber.localeCompare(a.tradeNumber, undefined, { numeric: true });
  });

  return sorted.map((order, idx) => {
    const stat = posStats.get(order.positionId)!;
    return {
      order,
      isPositionStart: true,
      isMultiLeg: stat.count > 1,
      positionLegIndex: legIndexById.get(order.id) ?? 1,
      positionLegCount: stat.count,
      positionProfit: Math.round(stat.profit * 100) / 100,
      positionStripe: (idx % 2) as 0 | 1,
    };
  });
}

export interface PositionSummaryRow {
  positionId: string;
  primaryOrder: Order;
  legs: Order[];
  legCount: number;
  symbol: string;
  account: string;
  side: Side;
  totalQuantity: number | null;
  avgEntryPrice: number | null;
  avgExitPrice: number | null;
  entryTime: string;
  exitTime: string;
  totalProfit: number | null;
  maxMae: number | null;
  maxMfe: number | null;
  tradeStyle: TradeStyle;
  trendAlignment: TrendAlignment | null;
  reviewed: boolean;
  reviewGrade: ReviewGrade | null;
  background: string;
  description: string;
  improvement: string;
  customFields: Record<string, string[]>;
  screenshots: string[];
}

function mergeCustomFieldDicts(legs: Order[]): Record<string, string[]> {
  const out: Record<string, Set<string>> = {};
  for (const leg of legs) {
    for (const [groupId, tags] of Object.entries(leg.customFields ?? {})) {
      if (!tags?.length) continue;
      const set = out[groupId] ?? new Set<string>();
      for (const t of tags) set.add(t);
      out[groupId] = set;
    }
  }
  const normalized: Record<string, string[]> = {};
  for (const [groupId, set] of Object.entries(out)) {
    const items = [...set];
    if (items.length > 0) normalized[groupId] = items;
  }
  return normalized;
}

function weightedAverage(legs: Order[], picker: (leg: Order) => number | null): number | null {
  let weightSum = 0;
  let weighted = 0;
  let rawSum = 0;
  let rawCount = 0;
  for (const leg of legs) {
    const val = picker(leg);
    if (val == null || !Number.isFinite(val)) continue;
    const qty = leg.quantity != null && leg.quantity > 0 ? leg.quantity : 1;
    weighted += val * qty;
    weightSum += qty;
    rawSum += val;
    rawCount += 1;
  }
  if (weightSum > 0) return Math.round((weighted / weightSum) * 100) / 100;
  if (rawCount > 0) return Math.round((rawSum / rawCount) * 100) / 100;
  return null;
}

/**
 * 将同一头寸（positionId）下的多腿加仓/分批止盈合并成一条完整头寸记录，便于一次复盘覆盖整波思路。
 */
export function groupOrdersByPosition(
  orders: Order[],
  pnlSort: ReviewPnlSort | null = null,
): PositionSummaryRow[] {
  if (orders.length === 0) return [];

  const buckets = new Map<string, Order[]>();
  for (const order of orders) {
    const key = order.positionId || `single:${order.id}`;
    const list = buckets.get(key) ?? [];
    list.push(order);
    buckets.set(key, list);
  }

  const summaries: PositionSummaryRow[] = [];
  for (const [positionId, rawLegs] of buckets.entries()) {
    const legs = [...rawLegs].sort((a, b) => {
      const byEntry = a.entryTime.localeCompare(b.entryTime);
      if (byEntry !== 0) return byEntry;
      const byExit = a.exitTime.localeCompare(b.exitTime);
      if (byExit !== 0) return byExit;
      return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
    });
    const primaryOrder = legs.find((l) => l.role === "open" || l.role === "reverse") ?? legs[0];
    let profitSum = 0;
    let hasProfit = false;
    let qtySum = 0;
    let hasQty = false;
    let maxMae: number | null = null;
    let maxMfe: number | null = null;
    let entryTime = legs[0].entryTime;
    let exitTime = legs[0].exitTime;

    for (const leg of legs) {
      if (leg.profit != null) {
        profitSum += leg.profit;
        hasProfit = true;
      }
      if (leg.quantity != null) {
        qtySum += leg.quantity;
        hasQty = true;
      }
      if (leg.mae != null) {
        const mag = Math.abs(leg.mae);
        maxMae = maxMae == null ? mag : Math.max(maxMae, mag);
      }
      if (leg.mfe != null) {
        const mag = Math.abs(leg.mfe);
        maxMfe = maxMfe == null ? mag : Math.max(maxMfe, mag);
      }
      if (leg.entryTime < entryTime) entryTime = leg.entryTime;
      if (leg.exitTime > exitTime) exitTime = leg.exitTime;
    }

    const background = legs.find((l) => l.background.trim())?.background ?? "";
    const description = legs.find((l) => l.description.trim())?.description ?? "";
    const improvement = legs.find((l) => l.improvement.trim())?.improvement ?? "";
    const trendAlignment =
      legs.find((l) => l.trendAlignment != null)?.trendAlignment ?? null;
    const tradeStyle: TradeStyle = legs.some((l) => l.tradeStyle === "swing") ? "swing" : "scalp";
    const reviewGrade: ReviewGrade | null =
      legs.find((l) => l.reviewGrade === "red_flag")?.reviewGrade ??
      legs.find((l) => l.reviewGrade === "a_plus")?.reviewGrade ??
      legs.find((l) => l.reviewGrade === "skip_be")?.reviewGrade ??
      legs.find((l) => l.reviewGrade === "skip")?.reviewGrade ??
      null;
    const screenshots = [...new Set(legs.flatMap((l) => l.screenshots ?? []).filter(Boolean))];

    summaries.push({
      positionId,
      primaryOrder,
      legs,
      legCount: legs.length,
      symbol: primaryOrder.symbol,
      account: primaryOrder.account,
      side: primaryOrder.side,
      totalQuantity: hasQty ? Math.round(qtySum * 100) / 100 : null,
      avgEntryPrice: weightedAverage(legs, (l) => l.entryPrice),
      avgExitPrice: weightedAverage(legs, (l) => l.exitPrice),
      entryTime,
      exitTime,
      totalProfit: hasProfit ? Math.round(profitSum * 100) / 100 : null,
      maxMae,
      maxMfe,
      tradeStyle,
      trendAlignment,
      reviewed: legs.every((l) => l.reviewed),
      reviewGrade,
      background,
      description,
      improvement,
      customFields: mergeCustomFieldDicts(legs),
      screenshots,
    });
  }

  summaries.sort((a, b) => {
    if (pnlSort) {
      if (a.totalProfit != null || b.totalProfit != null) {
        if (a.totalProfit == null) return 1;
        if (b.totalProfit == null) return -1;
        const diff = pnlSort === "profit_desc" ? b.totalProfit - a.totalProfit : a.totalProfit - b.totalProfit;
        if (diff !== 0) return diff;
      }
    }
    const byEntry = b.entryTime.localeCompare(a.entryTime);
    if (byEntry !== 0) return byEntry;
    return b.primaryOrder.tradeNumber.localeCompare(a.primaryOrder.tradeNumber, undefined, { numeric: true });
  });

  return summaries;
}
