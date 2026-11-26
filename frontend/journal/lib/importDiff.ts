import { createHash } from "node:crypto";
import type { Order } from "./types";

export type ImportItemStatus = "new" | "duplicate" | "conflict";
export type ImportBlockStatus = "new" | "partial" | "duplicate" | "conflict";
export type NewItemAction = "import" | "skip";
export type ConflictItemAction = "skip" | "update_keep_notes" | "overwrite_all" | "insert_as_new";
export type BlockConflictAction = "skip" | "update_keep_notes" | "overwrite_all";

export interface FieldDiff {
  field: string;
  label: string;
  existing: string | number | null;
  incoming: string | number | null;
}

export interface ImportOrderItem {
  itemKey: string;
  status: ImportItemStatus;
  incoming: Order;
  existingId: string | null;
  existing: Order | null;
  diffs: FieldDiff[];
}

export interface OrderTimeBlock {
  blockId: string;
  startTime: string;
  endTime: string;
  symbols: string[];
  accounts: string[];
  counts: {
    total: number;
    newCount: number;
    duplicateCount: number;
    conflictCount: number;
  };
  status: ImportBlockStatus;
  existingOverlapRange: {
    startTime: string;
    endTime: string;
    count: number;
  } | null;
  items: ImportOrderItem[];
}

export interface OrderImportPreview {
  summary: {
    total: number;
    blocks: number;
    newCount: number;
    duplicateCount: number;
    conflictCount: number;
  };
  blocks: OrderTimeBlock[];
}

export interface OrderBlockDecision {
  importNew?: boolean;
  conflictAction?: BlockConflictAction;
}

export interface OrderImportDecisions {
  blockDecisions?: Record<string, OrderBlockDecision>;
  itemDecisions?: Record<string, NewItemAction | ConflictItemAction>;
}

const TIME_BLOCK_GAP_MS = 2 * 60 * 60 * 1000;
const NUMERIC_TOLERANCE = 0.005;

const CORE_DIFF_FIELDS: { field: keyof Order; label: string; numeric: boolean }[] = [
  { field: "profit", label: "盈利", numeric: true },
  { field: "commission", label: "佣金", numeric: true },
  { field: "clearingFee", label: "清算费", numeric: true },
  { field: "exchangeFee", label: "交易所费", numeric: true },
  { field: "ipFee", label: "IP费", numeric: true },
  { field: "nfaFee", label: "NFA费", numeric: true },
  { field: "mae", label: "MAE", numeric: true },
  { field: "mfe", label: "MFE", numeric: true },
  { field: "etd", label: "ETD", numeric: true },
  { field: "bars", label: "K线数", numeric: true },
  { field: "strategy", label: "策略", numeric: false },
  { field: "entryName", label: "入场名称", numeric: false },
  { field: "exitName", label: "出场名称", numeric: false },
];

const TIME_MATCH_EXTRA_FIELDS: { field: keyof Order; label: string; numeric: boolean }[] = [
  { field: "quantity", label: "数量", numeric: true },
  { field: "entryPrice", label: "入场价", numeric: true },
  { field: "exitPrice", label: "出场价", numeric: true },
];

export function parseOrderEpochMs(value: string): number {
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isFinite(ms) ? ms : 0;
}

function fmtNum(value: number | null): string {
  return value == null || !Number.isFinite(value) ? "" : value.toFixed(4);
}

export function executionCoreKey(order: Order): string {
  return [
    order.account,
    order.symbol,
    order.side,
    order.entryTime,
    order.exitTime,
    fmtNum(order.entryPrice),
    fmtNum(order.exitPrice),
    fmtNum(order.quantity),
  ].join("\0");
}

export function executionTimeKey(order: Order): string {
  return [order.account, order.symbol, order.side, order.entryTime, order.exitTime].join("\0");
}

function valuesEqual(a: unknown, b: unknown, numeric: boolean): boolean {
  if (numeric) {
    const na = a == null ? null : Number(a);
    const nb = b == null ? null : Number(b);
    if (na == null && nb == null) return true;
    if (na == null || nb == null) return false;
    return Math.abs(na - nb) <= NUMERIC_TOLERANCE;
  }
  return String(a ?? "").trim() === String(b ?? "").trim();
}

function collectDiffs(
  existing: Order,
  incoming: Order,
  includePriceAndQty: boolean,
): FieldDiff[] {
  const fields = includePriceAndQty
    ? [...TIME_MATCH_EXTRA_FIELDS, ...CORE_DIFF_FIELDS]
    : CORE_DIFF_FIELDS;
  const diffs: FieldDiff[] = [];
  for (const spec of fields) {
    const oldVal = existing[spec.field] as string | number | null;
    const newVal = incoming[spec.field] as string | number | null;
    if (!valuesEqual(oldVal, newVal, spec.numeric)) {
      diffs.push({
        field: spec.field,
        label: spec.label,
        existing: oldVal,
        incoming: newVal,
      });
    }
  }
  return diffs;
}

function sortOrdersChrono(orders: Order[]): Order[] {
  return [...orders].sort((a, b) => {
    const byEntry = a.entryTime.localeCompare(b.entryTime);
    if (byEntry !== 0) return byEntry;
    const byExit = a.exitTime.localeCompare(b.exitTime);
    if (byExit !== 0) return byExit;
    return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
  });
}

function indexByKey(
  orders: Order[],
  keyFn: (order: Order) => string,
): Map<string, Order> {
  const counts = new Map<string, number>();
  const map = new Map<string, Order>();
  for (const order of orders) {
    const base = keyFn(order);
    const occ = counts.get(base) ?? 0;
    counts.set(base, occ + 1);
    map.set(`${base}#${occ}`, order);
  }
  return map;
}

export function planOrderImport(
  existingOrders: Order[],
  incomingOrders: Order[],
): OrderImportPreview {
  const sortedExisting = sortOrdersChrono(existingOrders);
  const sortedIncoming = sortOrdersChrono(incomingOrders);

  const existingCore = indexByKey(sortedExisting, executionCoreKey);
  const incomingCore = indexByKey(sortedIncoming, executionCoreKey);

  const matchedExistingIds = new Set<string>();
  const itemByIncomingOrder = new Map<Order, { status: ImportItemStatus; existing: Order | null; diffs: FieldDiff[]; itemKey: string }>();
  const unmatchedIncoming: Order[] = [];

  for (const [keyWithOcc, inc] of incomingCore.entries()) {
    const ex = existingCore.get(keyWithOcc);
    if (ex) {
      matchedExistingIds.add(ex.id);
      const diffs = collectDiffs(ex, inc, false);
      itemByIncomingOrder.set(inc, {
        status: diffs.length === 0 ? "duplicate" : "conflict",
        existing: ex,
        diffs,
        itemKey: `core:${createHash("sha1").update(keyWithOcc).digest("hex").slice(0, 12)}`,
      });
    } else {
      unmatchedIncoming.push(inc);
    }
  }

  const remainingExisting = sortedExisting.filter((order) => !matchedExistingIds.has(order.id));
  const existingTime = indexByKey(remainingExisting, executionTimeKey);
  const incomingTime = indexByKey(unmatchedIncoming, executionTimeKey);

  for (const [keyWithOcc, inc] of incomingTime.entries()) {
    const ex = existingTime.get(keyWithOcc);
    if (ex && !matchedExistingIds.has(ex.id)) {
      matchedExistingIds.add(ex.id);
      const diffs = collectDiffs(ex, inc, true);
      itemByIncomingOrder.set(inc, {
        status: "conflict",
        existing: ex,
        diffs,
        itemKey: `time:${createHash("sha1").update(keyWithOcc).digest("hex").slice(0, 12)}`,
      });
    } else {
      itemByIncomingOrder.set(inc, {
        status: "new",
        existing: null,
        diffs: [],
        itemKey: `new:${createHash("sha1").update(`${executionCoreKey(inc)}#${keyWithOcc}#${inc.tradeNumber}`).digest("hex").slice(0, 12)}`,
      });
    }
  }

  // 确保 itemKey 在同一次预览中唯一
  const seenItemKeys = new Map<string, number>();
  const allItems: ImportOrderItem[] = sortedIncoming.map((inc) => {
    const entry = itemByIncomingOrder.get(inc)!;
    const n = seenItemKeys.get(entry.itemKey) ?? 0;
    seenItemKeys.set(entry.itemKey, n + 1);
    const uniqueKey = n === 0 ? entry.itemKey : `${entry.itemKey}-${n}`;
    return {
      itemKey: uniqueKey,
      status: entry.status,
      incoming: inc,
      existingId: entry.existing?.id ?? null,
      existing: entry.existing,
      diffs: entry.diffs,
    };
  });

  // 按 >= 2 小时间隔聚合为时间块
  const blocks: OrderTimeBlock[] = [];
  let currentItems: ImportOrderItem[] = [];
  let blockStart = "";
  let blockEnd = "";
  let blockMaxExitMs = -Infinity;

  const flushBlock = () => {
    if (currentItems.length === 0) return;
    const blockId = `blk-${blocks.length + 1}`;
    const newCount = currentItems.filter((item) => item.status === "new").length;
    const duplicateCount = currentItems.filter((item) => item.status === "duplicate").length;
    const conflictCount = currentItems.filter((item) => item.status === "conflict").length;
    const total = currentItems.length;
    let status: ImportBlockStatus = "partial";
    if (conflictCount > 0) status = "conflict";
    else if (newCount === total) status = "new";
    else if (duplicateCount === total) status = "duplicate";

    const winStartMs = parseOrderEpochMs(blockStart);
    const winEndMs = parseOrderEpochMs(blockEnd);
    const overlapping = sortedExisting.filter((ex) => {
      const exEntry = parseOrderEpochMs(ex.entryTime);
      const exExit = parseOrderEpochMs(ex.exitTime);
      return exEntry <= winEndMs && exExit >= winStartMs;
    });
    let existingOverlapRange: OrderTimeBlock["existingOverlapRange"] = null;
    if (overlapping.length > 0) {
      let minEx = overlapping[0].entryTime;
      let maxEx = overlapping[0].exitTime;
      for (const ex of overlapping) {
        if (ex.entryTime < minEx) minEx = ex.entryTime;
        if (ex.exitTime > maxEx) maxEx = ex.exitTime;
      }
      existingOverlapRange = { startTime: minEx, endTime: maxEx, count: overlapping.length };
    }

    blocks.push({
      blockId,
      startTime: blockStart,
      endTime: blockEnd,
      symbols: [...new Set(currentItems.map((item) => item.incoming.symbol))],
      accounts: [...new Set(currentItems.map((item) => item.incoming.account || "未填账户"))],
      counts: { total, newCount, duplicateCount, conflictCount },
      status,
      existingOverlapRange,
      items: currentItems,
    });
  };

  for (const item of allItems) {
    const entryMs = parseOrderEpochMs(item.incoming.entryTime);
    const exitMs = parseOrderEpochMs(item.incoming.exitTime);
    if (currentItems.length > 0 && entryMs - blockMaxExitMs >= TIME_BLOCK_GAP_MS) {
      flushBlock();
      currentItems = [];
      blockStart = "";
      blockEnd = "";
      blockMaxExitMs = -Infinity;
    }
    if (!blockStart || item.incoming.entryTime < blockStart) blockStart = item.incoming.entryTime;
    if (!blockEnd || item.incoming.exitTime > blockEnd) blockEnd = item.incoming.exitTime;
    if (exitMs > blockMaxExitMs) blockMaxExitMs = exitMs;
    currentItems.push(item);
  }
  flushBlock();

  return {
    summary: {
      total: allItems.length,
      blocks: blocks.length,
      newCount: allItems.filter((item) => item.status === "new").length,
      duplicateCount: allItems.filter((item) => item.status === "duplicate").length,
      conflictCount: allItems.filter((item) => item.status === "conflict").length,
    },
    blocks,
  };
}

export function resolveItemAction(
  blockId: string,
  item: ImportOrderItem,
  decisions?: OrderImportDecisions,
): NewItemAction | ConflictItemAction {
  const override = decisions?.itemDecisions?.[item.itemKey];
  if (override) return override;
  const blockDecision = decisions?.blockDecisions?.[blockId];
  if (item.status === "new") {
    return blockDecision?.importNew === false ? "skip" : "import";
  }
  if (item.status === "duplicate") {
    if (blockDecision?.conflictAction === "update_keep_notes" || blockDecision?.conflictAction === "overwrite_all") {
      return blockDecision.conflictAction;
    }
    return "skip";
  }
  return blockDecision?.conflictAction ?? "skip";
}

export function mintNonCollidingId(baseKey: string, usedIds: Set<string>): string {
  let suffix = 0;
  while (true) {
    const raw = suffix === 0 ? baseKey : `${baseKey}#${suffix}`;
    const candidate = `fp:${createHash("sha1").update(raw).digest("hex").slice(0, 16)}`;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
    suffix += 1;
  }
}
