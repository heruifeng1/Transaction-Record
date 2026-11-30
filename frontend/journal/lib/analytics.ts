import { analyzeOrderEfficiency } from "./efficiency";
import { BREAKEVEN_PROFIT_THRESHOLD, rootSymbol, summarizeWinRate } from "./groupSessions";
import { computeSetupProficiency, proficiencyFromCount, type SetupProficiency } from "./proficiency";
import { ENTRY_SETUP_GROUP_ID, type DictGroup, type Order, type ProficiencyTone } from "./types";

export interface BucketStat {
  key: string;
  label: string;
  count: number;
  winCount: number;
  lossCount: number;
  breakevenCount: number;
  winRate: number | null;
  netProfit: number;
  avgProfit: number;
  grossProfit: number;
  grossLoss: number;
  profitFactor: number | null;
  proficiency?: ProficiencyTone;
  proficiencyCount?: number;
}

export interface DictGroupAnalytics {
  groupId: string;
  groupName: string;
  trigger: string;
  buckets: BucketStat[];
  taggedOrderCount: number;
}

export interface EquityPoint {
  index: number;
  orderId: string;
  tradeNumber: string;
  symbol: string;
  time: string;
  profit: number;
  cumulative: number;
}

export interface JournalAnalyticsOptions {
  onlyReviewed?: boolean;
  account?: string;
  symbol?: string;
  from?: string;
  to?: string;
}

export interface JournalAnalytics {
  filteredOrders: Order[];
  summary: {
    totalOrders: number;
    reviewedCount: number;
    pendingCount: number;
    netProfit: number;
    grossProfit: number;
    grossLoss: number;
    profitFactor: number | null;
    winCount: number;
    lossCount: number;
    breakevenCount: number;
    winRate: number | null;
    avgWin: number | null;
    avgLoss: number | null;
    expectancy: number;
    aPlusCount: number;
    redFlagCount: number;
    skipBeCount: number;
  };
  byTrend: BucketStat[];
  byStyle: BucketStat[];
  bySymbol: BucketStat[];
  byTimePeriod: BucketStat[];
  byDictGroup: DictGroupAnalytics[];
  setupProficiency: SetupProficiency[];
  topBleedingFailures: {
    groupName: string;
    buckets: BucketStat[];
    uniqueOrderCount: number;
    recoverableLoss: number;
  } | null;
  efficiency: {
    sampleCount: number;
    avgMae: number | null;
    avgMfe: number | null;
    avgWinCapturePct: number | null;
    heldThroughLossCount: number;
    profitGivebackCount: number;
    cleanExecCount: number;
  };
  equityCurve: EquityPoint[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function buildBucketStat(key: string, label: string, orders: Order[]): BucketStat {
  const winSummary = summarizeWinRate(orders);
  let netProfit = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  for (const order of orders) {
    const p = order.profit ?? 0;
    netProfit += p;
    if (p > 0) grossProfit += p;
    else if (p < 0) grossLoss += Math.abs(p);
  }
  return {
    key,
    label,
    count: orders.length,
    winCount: winSummary.winCount,
    lossCount: winSummary.lossCount,
    breakevenCount: winSummary.breakevenCount,
    winRate: winSummary.winRate,
    netProfit: round2(netProfit),
    avgProfit: orders.length > 0 ? round2(netProfit / orders.length) : 0,
    grossProfit: round2(grossProfit),
    grossLoss: round2(grossLoss),
    profitFactor: grossLoss > 0 ? round2(grossProfit / grossLoss) : null,
  };
}

function timePeriodBucket(isoTime: string): { key: string; label: string; sort: number } {
  const hh = Number(isoTime.slice(11, 13)) || 0;
  if (hh >= 6 && hh < 12) return { key: "morning", label: "早盘 06:00-12:00", sort: 0 };
  if (hh >= 12 && hh < 18) return { key: "afternoon", label: "午盘 12:00-18:00", sort: 1 };
  if (hh >= 18 && hh < 22) return { key: "premarket", label: "盘前/欧尾 18:00-22:00", sort: 2 };
  if (hh >= 22 || hh < 2) return { key: "us_prime", label: "美盘主时段 22:00-02:00", sort: 3 };
  return { key: "late_night", label: "美盘后段 02:00-06:00", sort: 4 };
}

export function filterOrdersForAnalytics(orders: Order[], options: JournalAnalyticsOptions = {}): Order[] {
  return orders.filter((order) => {
    if (order.source === "benchmark") return false;
    if (options.onlyReviewed && !order.reviewed) return false;
    if (options.account && order.account !== options.account) return false;
    if (options.symbol && rootSymbol(order.symbol) !== options.symbol) return false;
    const day = order.entryTime.slice(0, 10);
    if (options.from && day < options.from) return false;
    if (options.to && day > options.to) return false;
    return true;
  });
}

export function computeJournalAnalytics(
  orders: Order[],
  dictGroups: DictGroup[],
  options: JournalAnalyticsOptions = {},
): JournalAnalytics {
  const filteredOrders = filterOrdersForAnalytics(orders, options);

  let reviewedCount = 0;
  let netProfit = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let aPlusCount = 0;
  let redFlagCount = 0;
  let skipBeCount = 0;

  let winProfitSum = 0;
  let winProfitCount = 0;
  let lossProfitSum = 0;
  let lossProfitCount = 0;

  for (const order of filteredOrders) {
    if (order.reviewed) reviewedCount += 1;
    if (order.reviewGrade === "a_plus") aPlusCount += 1;
    else if (order.reviewGrade === "red_flag") redFlagCount += 1;
    else if (order.reviewGrade === "skip_be") skipBeCount += 1;

    const p = order.profit ?? 0;
    netProfit += p;
    if (p > 0) grossProfit += p;
    else if (p < 0) grossLoss += Math.abs(p);

    if (order.profit != null) {
      if (order.profit >= BREAKEVEN_PROFIT_THRESHOLD) {
        winProfitSum += order.profit;
        winProfitCount += 1;
      } else if (order.profit <= -BREAKEVEN_PROFIT_THRESHOLD) {
        lossProfitSum += Math.abs(order.profit);
        lossProfitCount += 1;
      }
    }
  }

  const winSummary = summarizeWinRate(filteredOrders);

  const trendMap = new Map<string, Order[]>([
    ["with_trend", []],
    ["counter_trend", []],
    ["unset", []],
  ]);
  for (const order of filteredOrders) {
    const key = order.trendAlignment ?? "unset";
    trendMap.get(key)!.push(order);
  }
  const byTrend: BucketStat[] = [
    buildBucketStat("with_trend", "顺势", trendMap.get("with_trend")!),
    buildBucketStat("counter_trend", "逆势", trendMap.get("counter_trend")!),
    buildBucketStat("unset", "未标记顺/逆势", trendMap.get("unset")!),
  ].filter((b) => b.count > 0);

  const byStyle: BucketStat[] = [
    buildBucketStat("scalp", "Scalp", filteredOrders.filter((o) => o.tradeStyle !== "swing")),
    buildBucketStat("swing", "波段", filteredOrders.filter((o) => o.tradeStyle === "swing")),
  ].filter((b) => b.count > 0);

  const symMap = new Map<string, Order[]>();
  for (const order of filteredOrders) {
    const root = rootSymbol(order.symbol);
    const list = symMap.get(root) ?? [];
    list.push(order);
    symMap.set(root, list);
  }
  const bySymbol: BucketStat[] = [...symMap.entries()]
    .map(([sym, list]) => buildBucketStat(sym, sym, list))
    .sort((a, b) => b.netProfit - a.netProfit);

  const periodMap = new Map<string, { label: string; sort: number; orders: Order[] }>();
  for (const order of filteredOrders) {
    const meta = timePeriodBucket(order.entryTime);
    const entry = periodMap.get(meta.key) ?? { label: meta.label, sort: meta.sort, orders: [] };
    entry.orders.push(order);
    periodMap.set(meta.key, entry);
  }
  const byTimePeriod: BucketStat[] = [...periodMap.entries()]
    .sort((a, b) => a[1].sort - b[1].sort)
    .map(([key, entry]) => buildBucketStat(key, entry.label, entry.orders));

  const byDictGroup: DictGroupAnalytics[] = dictGroups.map((group) => {
    const labelMap = new Map<string, Order[]>();
    const taggedIds = new Set<string>();
    for (const order of filteredOrders) {
      const tags = (order.customFields ?? {})[group.id] ?? [];
      if (tags.length === 0) continue;
      taggedIds.add(order.id);
      for (const tag of tags) {
        const list = labelMap.get(tag) ?? [];
        list.push(order);
        labelMap.set(tag, list);
      }
    }
    const isFailure = group.id === "failure_reason" || group.name.includes("失败");
    const buckets = [...labelMap.entries()]
      .map(([tag, list]) => {
        const stat = buildBucketStat(tag, tag, list);
        if (group.id === ENTRY_SETUP_GROUP_ID) {
          const allTagged = orders.filter((order) => ((order.customFields ?? {})[ENTRY_SETUP_GROUP_ID] ?? []).includes(tag));
          stat.proficiencyCount = allTagged.length;
          stat.proficiency = proficiencyFromCount(allTagged.length);
        }
        return stat;
      })
      .sort((a, b) => (isFailure ? a.netProfit - b.netProfit : b.netProfit - a.netProfit));

    return {
      groupId: group.id,
      groupName: group.name,
      trigger: group.trigger,
      buckets,
      taggedOrderCount: taggedIds.size,
    };
  });

  const failureGroup = byDictGroup.find((g) => g.groupId === "failure_reason" || g.groupName.includes("失败")) ?? null;
  let topBleedingFailures: JournalAnalytics["topBleedingFailures"] = null;
  if (failureGroup) {
    const bleedingBuckets = failureGroup.buckets.filter((b) => b.netProfit < 0);
    if (bleedingBuckets.length > 0) {
      const bleedingLabels = new Set(bleedingBuckets.map((b) => b.label));
      const matchedOrders = filteredOrders.filter((order) => {
        const tags = (order.customFields ?? {})[failureGroup.groupId] ?? [];
        return tags.some((t) => bleedingLabels.has(t));
      });
      const uniqueNet = matchedOrders.reduce((sum, o) => sum + (o.profit ?? 0), 0);
      topBleedingFailures = {
        groupName: failureGroup.groupName,
        buckets: bleedingBuckets,
        uniqueOrderCount: matchedOrders.length,
        recoverableLoss: uniqueNet < 0 ? round2(Math.abs(uniqueNet)) : 0,
      };
    }
  }

  let maeSum = 0;
  let maeCount = 0;
  let mfeSum = 0;
  let mfeCount = 0;
  let capSum = 0;
  let capCount = 0;
  let heldThroughLossCount = 0;
  let profitGivebackCount = 0;
  let cleanExecCount = 0;

  for (const order of filteredOrders) {
    const eff = analyzeOrderEfficiency(order);
    if (eff.maeMag != null) {
      maeSum += eff.maeMag;
      maeCount += 1;
    }
    if (eff.mfeMag != null) {
      mfeSum += eff.mfeMag;
      mfeCount += 1;
    }
    if (eff.capturePct != null) {
      capSum += eff.capturePct;
      capCount += 1;
    }
    for (const alert of eff.alerts) {
      if (alert.label === "扛单翻红" || alert.label === "重度浮亏") heldThroughLossCount += 1;
      if (alert.label === "利润回吐" || alert.label === "浮盈转亏") profitGivebackCount += 1;
      if (alert.label === "执行干净") cleanExecCount += 1;
    }
  }

  const chronological = [...filteredOrders].sort((a, b) => {
    const byEntry = a.entryTime.localeCompare(b.entryTime);
    if (byEntry !== 0) return byEntry;
    return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
  });
  let running = 0;
  const equityCurve: EquityPoint[] = chronological.map((order, idx) => {
    const p = order.profit ?? 0;
    running += p;
    return {
      index: idx + 1,
      orderId: order.id,
      tradeNumber: order.tradeNumber,
      symbol: rootSymbol(order.symbol),
      time: order.entryTime,
      profit: round2(p),
      cumulative: round2(running),
    };
  });

  return {
    filteredOrders,
    summary: {
      totalOrders: filteredOrders.length,
      reviewedCount,
      pendingCount: filteredOrders.length - reviewedCount,
      netProfit: round2(netProfit),
      grossProfit: round2(grossProfit),
      grossLoss: round2(grossLoss),
      profitFactor: grossLoss > 0 ? round2(grossProfit / grossLoss) : null,
      winCount: winSummary.winCount,
      lossCount: winSummary.lossCount,
      breakevenCount: winSummary.breakevenCount,
      winRate: winSummary.winRate,
      avgWin: winProfitCount > 0 ? round2(winProfitSum / winProfitCount) : null,
      avgLoss: lossProfitCount > 0 ? round2(lossProfitSum / lossProfitCount) : null,
      expectancy: filteredOrders.length > 0 ? round2(netProfit / filteredOrders.length) : 0,
      aPlusCount,
      redFlagCount,
      skipBeCount,
    },
    byTrend,
    byStyle,
    bySymbol,
    byTimePeriod,
    byDictGroup,
    topBleedingFailures,
    efficiency: {
      sampleCount: maeCount || mfeCount,
      avgMae: maeCount > 0 ? round2(maeSum / maeCount) : null,
      avgMfe: mfeCount > 0 ? round2(mfeSum / mfeCount) : null,
      avgWinCapturePct: capCount > 0 ? Math.round(capSum / capCount) : null,
      heldThroughLossCount,
      profitGivebackCount,
      cleanExecCount,
    },
    equityCurve,
    setupProficiency: computeSetupProficiency(orders),
  };
}
