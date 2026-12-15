import type { Order } from "./types";

export const SPLIT_FILL_MAX_GAP_SECONDS = 2;

export interface MergedSplitGroup {
  keptId: string;
  removedIds: string[];
}

export interface MergeSplitFillsResult {
  orders: Order[];
  mergedGroups: MergedSplitGroup[];
}

interface SplitBucket {
  firstEntryMs: number;
  minExitMs: number;
  items: Order[];
}

function parseEpochMs(value: string): number {
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function roundTo(n: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

function sumNullable(values: (number | null)[], digits = 2): number | null {
  let hasValue = false;
  let sum = 0;
  for (const val of values) {
    if (val != null && Number.isFinite(val)) {
      sum += val;
      hasValue = true;
    }
  }
  return hasValue ? roundTo(sum, digits) : null;
}

function maxNullable(values: (number | null)[]): number | null {
  let max: number | null = null;
  for (const val of values) {
    if (val != null && Number.isFinite(val)) {
      max = max == null ? val : Math.max(max, val);
    }
  }
  return max;
}

function weightedAvg(items: Order[], pick: (o: Order) => number | null): number | null {
  let totalWeight = 0;
  let totalValue = 0;
  for (const item of items) {
    const val = pick(item);
    if (val == null || !Number.isFinite(val)) continue;
    const weight = item.quantity != null && item.quantity > 0 ? Math.abs(item.quantity) : 1;
    totalValue += val * weight;
    totalWeight += weight;
  }
  return totalWeight > 0 ? roundTo(totalValue / totalWeight, 4) : null;
}

function joinUniqueText(values: string[], separator: string): string {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    parts.push(trimmed);
  }
  return parts.join(separator);
}

function mergeCustomFields(items: Order[]): Record<string, string[]> {
  const merged: Record<string, string[]> = {};
  for (const item of items) {
    for (const [key, values] of Object.entries(item.customFields ?? {})) {
      if (!Array.isArray(values)) continue;
      const existing = merged[key] ?? [];
      const next = [...new Set([...existing, ...values.map((v) => v.trim()).filter(Boolean)])];
      if (next.length > 0) merged[key] = next;
    }
  }
  return merged;
}

function mergeBucket(items: Order[]): Order {
  const first = items[0];
  let earliestEntryTime = first.entryTime;
  let latestExitTime = first.exitTime;
  for (const item of items) {
    if (item.entryTime < earliestEntryTime) earliestEntryTime = item.entryTime;
    if (item.exitTime > latestExitTime) latestExitTime = item.exitTime;
  }

  const byExit = [...items].sort((a, b) => {
    const byExitTime = a.exitTime.localeCompare(b.exitTime);
    if (byExitTime !== 0) return byExitTime;
    return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
  });
  let cumulativeNet: number | null = null;
  for (let i = byExit.length - 1; i >= 0; i -= 1) {
    const val = byExit[i].cumulativeNet;
    if (val != null && Number.isFinite(val)) {
      cumulativeNet = val;
      break;
    }
  }

  return {
    ...first,
    id: first.id,
    tradeNumber: first.tradeNumber,
    account: first.account,
    symbol: first.symbol,
    side: first.side,
    source: first.source,
    strategy: joinUniqueText(
      items.map((o) => o.strategy),
      ", ",
    ),
    quantity: sumNullable(
      items.map((o) => o.quantity),
      4,
    ),
    entryPrice: weightedAvg(items, (o) => o.entryPrice),
    exitPrice: weightedAvg(items, (o) => o.exitPrice),
    entryTime: earliestEntryTime,
    exitTime: latestExitTime,
    entryName: joinUniqueText(
      items.map((o) => o.entryName),
      ", ",
    ),
    exitName: joinUniqueText(
      items.map((o) => o.exitName),
      ", ",
    ),
    profit: sumNullable(
      items.map((o) => o.profit),
      2,
    ),
    cumulativeNet,
    commission: sumNullable(
      items.map((o) => o.commission),
      2,
    ),
    clearingFee: sumNullable(
      items.map((o) => o.clearingFee),
      2,
    ),
    exchangeFee: sumNullable(
      items.map((o) => o.exchangeFee),
      2,
    ),
    ipFee: sumNullable(
      items.map((o) => o.ipFee),
      2,
    ),
    nfaFee: sumNullable(
      items.map((o) => o.nfaFee),
      2,
    ),
    mae: sumNullable(
      items.map((o) => o.mae),
      2,
    ),
    mfe: sumNullable(
      items.map((o) => o.mfe),
      2,
    ),
    etd: sumNullable(
      items.map((o) => o.etd),
      2,
    ),
    bars: maxNullable(items.map((o) => o.bars)),
    background: joinUniqueText(
      items.map((o) => o.background),
      "\n",
    ),
    description: joinUniqueText(
      items.map((o) => o.description),
      "\n",
    ),
    improvement: joinUniqueText(
      items.map((o) => o.improvement),
      "\n",
    ),
    reviewed: items.some((o) => o.reviewed),
    reviewGrade: items.find((o) => o.reviewGrade != null)?.reviewGrade ?? null,
    trendAlignment: items.find((o) => o.trendAlignment != null)?.trendAlignment ?? null,
    tradeStyle: items.some((o) => o.tradeStyle === "swing") ? "swing" : "scalp",
    screenshots: [...new Set(items.flatMap((o) => o.screenshots ?? []).map((s) => s.trim()).filter(Boolean))],
    customFields: mergeCustomFields(items),
    stopPrice: items.find((o) => o.stopPrice != null)?.stopPrice ?? null,
    takeProfitPrice: items.find((o) => o.takeProfitPrice != null)?.takeProfitPrice ?? null,
    profitInferred: items.find((o) => o.profitInferred != null)?.profitInferred ?? null,
    timeIsApproximate: items.some((o) => o.timeIsApproximate),
  };
}

/**
 * 将同一账户、品种、方向下在入场瞬间被平台拆单成交的多条记录（同秒或跨秒 <= 2s 且仍在持仓内）
 * 合并为一笔逻辑订单，数量与盈亏费用累加，价格按手数加权平均，出场取最晚时间。
 */
export function mergeSplitFillsDetailed(orders: Order[]): MergeSplitFillsResult {
  const output: Order[] = [];
  const mergedGroups: MergedSplitGroup[] = [];
  const groups = new Map<string, Order[]>();

  for (const order of orders) {
    if (order.source === "benchmark") {
      output.push(order);
      continue;
    }
    const key = `${order.account}\0${order.symbol}\0${order.side}`;
    const list = groups.get(key);
    if (list) list.push(order);
    else groups.set(key, [order]);
  }

  const maxGapMs = SPLIT_FILL_MAX_GAP_SECONDS * 1000;

  for (const list of groups.values()) {
    list.sort((a, b) => {
      const byEntry = a.entryTime.localeCompare(b.entryTime);
      if (byEntry !== 0) return byEntry;
      const byNum = a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
      if (byNum !== 0) return byNum;
      return a.exitTime.localeCompare(b.exitTime);
    });

    const buckets: SplitBucket[] = [];
    for (const order of list) {
      const entryMs = parseEpochMs(order.entryTime);
      const exitMs = parseEpochMs(order.exitTime);
      const latest = buckets[buckets.length - 1];
      if (latest && Number.isFinite(entryMs) && Number.isFinite(latest.firstEntryMs)) {
        const gapMs = entryMs - latest.firstEntryMs;
        const stillOpen =
          entryMs === latest.firstEntryMs ||
          (Number.isFinite(latest.minExitMs) && entryMs < latest.minExitMs);
        if (gapMs >= 0 && gapMs <= maxGapMs && stillOpen) {
          latest.items.push(order);
          if (Number.isFinite(exitMs)) {
            latest.minExitMs = Number.isFinite(latest.minExitMs)
              ? Math.min(latest.minExitMs, exitMs)
              : exitMs;
          }
          continue;
        }
      }
      buckets.push({
        firstEntryMs: entryMs,
        minExitMs: exitMs,
        items: [order],
      });
    }

    for (const bucket of buckets) {
      if (bucket.items.length === 1) {
        output.push(bucket.items[0]);
      } else {
        const merged = mergeBucket(bucket.items);
        output.push(merged);
        mergedGroups.push({
          keptId: merged.id,
          removedIds: bucket.items.slice(1).map((o) => o.id),
        });
      }
    }
  }

  output.sort((a, b) => {
    const byEntry = a.entryTime.localeCompare(b.entryTime);
    if (byEntry !== 0) return byEntry;
    const byExit = a.exitTime.localeCompare(b.exitTime);
    if (byExit !== 0) return byExit;
    return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
  });

  return { orders: output, mergedGroups };
}

export function mergeSplitFills(orders: Order[]): Order[] {
  return mergeSplitFillsDetailed(orders).orders;
}
