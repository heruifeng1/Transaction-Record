import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { classifyTradeStyle } from "./classifyTradeStyle";
import { normalizeVisibleColumns, type JournalColumnId } from "./columns";
import {
  mintNonCollidingId,
  planOrderImport,
  resolveItemAction,
  type OrderImportDecisions,
} from "./importDiff";
import { isAccountStatus } from "./accounts";
import { BREAKEVEN_PROFIT_THRESHOLD } from "./groupSessions";
import { linkPositions } from "./linkPositions";
import { mergeSplitFillsDetailed } from "./mergeSplitFills";
import { normalizeTrigger } from "./slashDict";
import type {
  AccountProfile,
  AccountStatus,
  DictGroup,
  DictItem,
  MistakeKind,
  Order,
  OrderRole,
  OrderSource,
  ReviewGrade,
  ReviewWindow,
  ReviewWindowOrderLink,
  ReviewWindowOrderMark,
  ReviewWindowSummary,
  ReviewMistake,
  Side,
  TradeStyle,
  TrendAlignment,
} from "./types";

const VISIBLE_COLUMNS_KEY = "visible_columns";
const DICT_SEEDED_KEY = "dict_seeded_v1";
const DICT_PA_SEEDED_V2_KEY = "dict_pa_seeded_v2";
const ROLE_REVERSE_BACKFILLED_V1_KEY = "role_reverse_backfilled_v1";
const SPLIT_FILLS_MERGED_V1_KEY = "split_fills_merged_v1";
const DICT_PHASE_MULTI_V3_KEY = "dict_phase_multi_v3";

const PRICE_ACTION_DICT_SEEDS = [
  {
    id: "market_phase",
    name: "市场阶段",
    trigger: "阶段",
    multiSelect: true,
    showAsColumn: true,
    sortOrder: 0,
    items: [
      "强多头趋势",
      "强空头趋势",
      "趋势末端 / 抛售(买入)高潮",
      "交易区间",
      "反转初期 / 宽通道",
    ],
  },
  {
    id: "entry_setup",
    name: "入场形态",
    trigger: "形态",
    multiSelect: true,
    showAsColumn: true,
    sortOrder: 1,
    items: [
      "首次触碰EMA",
      "高2 / 低2（第二入场点）",
      "突破回踩",
      "双顶 / 双底",
      "楔形顶 / 楔形底",
      "强信号K突破",
    ],
  },
  {
    id: "failure_reason",
    name: "失败原因",
    trigger: "失败原因",
    multiSelect: true,
    showAsColumn: true,
    sortOrder: 2,
    items: [
      "死于扛单 / 未带止损",
      "第一入场点过早（未等二次入场）",
      "趋势末端追单",
      "忽视大周期目标位（MM）",
      "忽视强反向K线",
      "逆势交易",
      "追高/追空",
      "过早入场（未等信号K收线）",
      "未按计划拿住 / 提前平仓",
      "情绪化 / 报复性做单",
      "区间中部开仓",
    ],
  },
] as const;

const COLUMNS = [
  "id",
  "trade_number",
  "symbol",
  "account",
  "strategy",
  "side",
  "quantity",
  "entry_price",
  "exit_price",
  "entry_time",
  "exit_time",
  "entry_name",
  "exit_name",
  "profit",
  "cumulative_net",
  "commission",
  "clearing_fee",
  "exchange_fee",
  "ip_fee",
  "nfa_fee",
  "mae",
  "mfe",
  "etd",
  "bars",
  "background",
  "description",
  "improvement",
  "role",
  "trade_style",
  "trend_alignment",
  "reviewed",
  "review_grade",
  "screenshots",
  "custom_fields",
  "position_id",
  "linked_order_id",
  "source",
  "stop_price",
  "take_profit_price",
  "profit_inferred",
  "time_is_approximate",
  "updated_at",
] as const;

export interface ImportResult {
  imported: number;
  inserted: number;
  updated: number;
  skipped?: number;
  positions: number;
}

let singleton: DatabaseSync | null = null;

export function defaultDbPath(): string {
  return process.env.JOURNAL_DB || path.resolve(process.cwd(), "../../backend/journal/data/journal.db");
}

export function openDatabase(filename = defaultDbPath()): DatabaseSync {
  if (filename !== ":memory:") fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      trade_number TEXT NOT NULL,
      symbol TEXT NOT NULL,
      account TEXT NOT NULL,
      strategy TEXT NOT NULL DEFAULT '',
      side TEXT NOT NULL,
      quantity REAL,
      entry_price REAL,
      exit_price REAL,
      entry_time TEXT NOT NULL,
      exit_time TEXT NOT NULL,
      entry_name TEXT NOT NULL DEFAULT '',
      exit_name TEXT NOT NULL DEFAULT '',
      profit REAL,
      cumulative_net REAL,
      commission REAL,
      clearing_fee REAL,
      exchange_fee REAL,
      ip_fee REAL,
      nfa_fee REAL,
      mae REAL,
      mfe REAL,
      etd REAL,
      bars REAL,
      background TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      improvement TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL,
      trade_style TEXT NOT NULL DEFAULT 'scalp',
      trend_alignment TEXT,
      reviewed INTEGER NOT NULL DEFAULT 0,
      review_grade TEXT,
      screenshots TEXT NOT NULL DEFAULT '[]',
      custom_fields TEXT NOT NULL DEFAULT '{}',
      position_id TEXT NOT NULL,
      linked_order_id TEXT,
      source TEXT NOT NULL DEFAULT 'live',
      stop_price REAL,
      take_profit_price REAL,
      profit_inferred REAL,
      time_is_approximate INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_windows (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      market_narrative TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS review_mistakes (
      id TEXT PRIMARY KEY,
      window_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (window_id) REFERENCES review_windows(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS review_window_orders (
      window_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      mark TEXT NOT NULL,
      PRIMARY KEY (window_id, order_id),
      FOREIGN KEY (window_id) REFERENCES review_windows(id) ON DELETE CASCADE,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS account_profiles (
      account TEXT PRIMARY KEY,
      platform TEXT NOT NULL DEFAULT '',
      account_type TEXT NOT NULL DEFAULT '',
      account_size TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      note TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS dict_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      trigger TEXT NOT NULL UNIQUE,
      multi_select INTEGER NOT NULL DEFAULT 1,
      show_as_column INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dict_items (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      label TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES dict_groups(id) ON DELETE CASCADE
    );
  `);
  const tableColumns = db.prepare("PRAGMA table_info(orders)").all() as { name: string }[];
  if (!tableColumns.some((column) => column.name === "trade_style")) {
    db.exec("ALTER TABLE orders ADD COLUMN trade_style TEXT NOT NULL DEFAULT 'scalp'");
    const classified = classifyTradeStyle(listOrders(db));
    const backfill = db.prepare("UPDATE orders SET trade_style = ? WHERE id = ?");
    db.exec("BEGIN");
    try {
      for (const order of classified) {
        backfill.run(order.tradeStyle, order.id);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    const savedColumns = getVisibleColumns(db);
    if (savedColumns && !savedColumns.includes("tradeStyle")) {
      const roleIndex = savedColumns.indexOf("role");
      const nextColumns = [...savedColumns];
      nextColumns.splice(roleIndex >= 0 ? roleIndex + 1 : 0, 0, "tradeStyle");
      setVisibleColumns(db, nextColumns);
    }
  }
  if (!tableColumns.some((column) => column.name === "reviewed")) {
    db.exec("ALTER TABLE orders ADD COLUMN reviewed INTEGER NOT NULL DEFAULT 0");
  }
  if (!tableColumns.some((column) => column.name === "background")) {
    db.exec("ALTER TABLE orders ADD COLUMN background TEXT NOT NULL DEFAULT ''");
    const savedColumns = getVisibleColumns(db);
    if (savedColumns && savedColumns.includes("description") && !savedColumns.includes("background")) {
      const descIndex = savedColumns.indexOf("description");
      const nextColumns = [...savedColumns];
      nextColumns.splice(descIndex >= 0 ? descIndex : nextColumns.length, 0, "background");
      setVisibleColumns(db, nextColumns);
    }
  }
  if (!tableColumns.some((column) => column.name === "custom_fields")) {
    db.exec("ALTER TABLE orders ADD COLUMN custom_fields TEXT NOT NULL DEFAULT '{}'");
  }
  if (!tableColumns.some((column) => column.name === "trend_alignment")) {
    db.exec("ALTER TABLE orders ADD COLUMN trend_alignment TEXT");
    const savedColumns = getVisibleColumns(db);
    if (savedColumns && savedColumns.includes("description") && !savedColumns.includes("trendAlignment")) {
      const styleIndex = savedColumns.indexOf("tradeStyle");
      const nextColumns = [...savedColumns];
      nextColumns.splice(styleIndex >= 0 ? styleIndex + 1 : 0, 0, "trendAlignment");
      setVisibleColumns(db, nextColumns);
    }
  }
  if (!tableColumns.some((column) => column.name === "review_grade")) {
    db.exec("ALTER TABLE orders ADD COLUMN review_grade TEXT");
  }
  if (!tableColumns.some((column) => column.name === "screenshots")) {
    db.exec("ALTER TABLE orders ADD COLUMN screenshots TEXT NOT NULL DEFAULT '[]'");
  }
  if (!tableColumns.some((column) => column.name === "source")) {
    db.exec("ALTER TABLE orders ADD COLUMN source TEXT NOT NULL DEFAULT 'live'");
  }
  if (!tableColumns.some((column) => column.name === "stop_price")) {
    db.exec("ALTER TABLE orders ADD COLUMN stop_price REAL");
  }
  if (!tableColumns.some((column) => column.name === "take_profit_price")) {
    db.exec("ALTER TABLE orders ADD COLUMN take_profit_price REAL");
  }
  if (!tableColumns.some((column) => column.name === "profit_inferred")) {
    db.exec("ALTER TABLE orders ADD COLUMN profit_inferred REAL");
  }
  if (!tableColumns.some((column) => column.name === "time_is_approximate")) {
    db.exec("ALTER TABLE orders ADD COLUMN time_is_approximate INTEGER NOT NULL DEFAULT 0");
  }
  const paSeeded = db.prepare("SELECT value FROM settings WHERE key = ?").get(DICT_PA_SEEDED_V2_KEY) as
    | { value: string }
    | undefined;
  if (!paSeeded) {
    const now = new Date().toISOString();
    const findGroupStmt = db.prepare("SELECT id, sort_order FROM dict_groups WHERE id = ? OR trigger = ? LIMIT 1");
    const insertGroupStmt = db.prepare(
      "INSERT INTO dict_groups (id, name, trigger, multi_select, show_as_column, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const updateGroupOrderStmt = db.prepare("UPDATE dict_groups SET sort_order = ? WHERE id = ?");
    const listGroupItemsStmt = db.prepare(
      "SELECT label, sort_order FROM dict_items WHERE group_id = ?",
    );
    const insertItemStmt = db.prepare(
      "INSERT INTO dict_items (id, group_id, label, sort_order, updated_at) VALUES (?, ?, ?, ?, ?)",
    );
    const upsertSettingStmt = db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );

    db.exec("BEGIN");
    try {
      for (const seed of PRICE_ACTION_DICT_SEEDS) {
        const existingGroup = findGroupStmt.get(seed.id, seed.trigger) as
          | { id: string; sort_order: number }
          | undefined;
        let targetGroupId = existingGroup?.id ?? seed.id;
        if (!existingGroup) {
          insertGroupStmt.run(
            seed.id,
            seed.name,
            seed.trigger,
            seed.multiSelect ? 1 : 0,
            seed.showAsColumn ? 1 : 0,
            seed.sortOrder,
            now,
          );
          targetGroupId = seed.id;
        } else if (seed.id === "failure_reason" && Number(existingGroup.sort_order ?? 0) === 0) {
          updateGroupOrderStmt.run(seed.sortOrder, existingGroup.id);
        }

        const existingItems = listGroupItemsStmt.all(targetGroupId) as { label: string; sort_order: number }[];
        const existingLabels = new Set(existingItems.map((it) => it.label));
        let nextSort = existingItems.reduce((max, it) => Math.max(max, Number(it.sort_order ?? -1)), -1) + 1;
        for (const label of seed.items) {
          if (existingLabels.has(label)) continue;
          const itemId = `di_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
          insertItemStmt.run(itemId, targetGroupId, label, nextSort, now);
          existingLabels.add(label);
          nextSort += 1;
        }
      }
      upsertSettingStmt.run(DICT_SEEDED_KEY, "1");
      upsertSettingStmt.run(DICT_PA_SEEDED_V2_KEY, "1");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const phaseMultiV3 = db.prepare("SELECT value FROM settings WHERE key = ?").get(DICT_PHASE_MULTI_V3_KEY) as
    | { value: string }
    | undefined;
  if (!phaseMultiV3) {
    db.prepare("UPDATE dict_groups SET multi_select = 1 WHERE id = ?").run("market_phase");
    db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(DICT_PHASE_MULTI_V3_KEY, "1");
  }
  const reverseBackfilled = db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(ROLE_REVERSE_BACKFILLED_V1_KEY) as { value: string } | undefined;
  if (!reverseBackfilled) {
    const existingRows = listOrders(db).filter((o) => o.source !== "benchmark");
    const relinked = linkPositions(existingRows);
    const byId = new Map(existingRows.map((o) => [o.id, o]));
    const updateReverseStmt = db.prepare(
      "UPDATE orders SET role = 'reverse', linked_order_id = ? WHERE id = ? AND role = 'open'",
    );
    db.exec("BEGIN");
    try {
      for (const order of relinked) {
        if (order.role !== "reverse" || !order.linkedOrderId) continue;
        const prev = byId.get(order.id);
        if (prev && prev.role === "open") {
          updateReverseStmt.run(order.linkedOrderId, order.id);
        }
      }
      db.prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(ROLE_REVERSE_BACKFILLED_V1_KEY, "1");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const splitFillsMerged = db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(SPLIT_FILLS_MERGED_V1_KEY) as { value: string } | undefined;
  if (!splitFillsMerged) {
    const nonBenchmark = listOrders(db).filter((o) => o.source !== "benchmark");
    const byId = new Map(nonBenchmark.map((o) => [o.id, o]));
    const { orders: merged, mergedGroups } = mergeSplitFillsDetailed(nonBenchmark);
    const relinked = mergedGroups.length > 0 ? linkPositions(merged) : [];
    const mergedKeptIds = new Set(mergedGroups.map((g) => g.keptId));
    const now = new Date().toISOString();

    db.exec("BEGIN");
    try {
      if (mergedGroups.length > 0) {
        const migrateWindowLinkStmt = db.prepare(
          "INSERT OR IGNORE INTO review_window_orders (window_id, order_id, mark) SELECT window_id, ?, mark FROM review_window_orders WHERE order_id = ?",
        );
        const deleteOrderStmt = db.prepare("DELETE FROM orders WHERE id = ?");
        const updateMergedStmt = db.prepare(
          `UPDATE orders SET
            quantity = ?, entry_price = ?, exit_price = ?, entry_time = ?, exit_time = ?,
            entry_name = ?, exit_name = ?, strategy = ?, profit = ?, cumulative_net = ?,
            commission = ?, clearing_fee = ?, exchange_fee = ?, ip_fee = ?, nfa_fee = ?,
            mae = ?, mfe = ?, etd = ?, bars = ?, background = ?, description = ?, improvement = ?,
            role = ?, trade_style = ?, trend_alignment = ?, reviewed = ?, review_grade = ?,
            screenshots = ?, custom_fields = ?, position_id = ?, linked_order_id = ?,
            time_is_approximate = ?, updated_at = ?
           WHERE id = ?`,
        );
        const updateLinkStmt = db.prepare(
          "UPDATE orders SET role = ?, position_id = ?, linked_order_id = ?, updated_at = ? WHERE id = ?",
        );

        for (const group of mergedGroups) {
          for (const removedId of group.removedIds) {
            migrateWindowLinkStmt.run(group.keptId, removedId);
            deleteOrderStmt.run(removedId);
          }
        }

        for (const order of relinked) {
          if (mergedKeptIds.has(order.id)) {
            updateMergedStmt.run(
              order.quantity,
              order.entryPrice,
              order.exitPrice,
              order.entryTime,
              order.exitTime,
              order.entryName,
              order.exitName,
              order.strategy,
              order.profit,
              order.cumulativeNet,
              order.commission,
              order.clearingFee,
              order.exchangeFee,
              order.ipFee,
              order.nfaFee,
              order.mae,
              order.mfe,
              order.etd,
              order.bars,
              order.background,
              order.description,
              order.improvement,
              order.role,
              order.tradeStyle,
              order.trendAlignment,
              order.reviewed ? 1 : 0,
              order.reviewGrade ?? null,
              JSON.stringify(order.screenshots ?? []),
              JSON.stringify(order.customFields ?? {}),
              order.positionId,
              order.linkedOrderId,
              order.timeIsApproximate ? 1 : 0,
              now,
              order.id,
            );
          } else {
            const prev = byId.get(order.id);
            if (
              prev &&
              (prev.role !== order.role ||
                prev.positionId !== order.positionId ||
                prev.linkedOrderId !== order.linkedOrderId)
            ) {
              updateLinkStmt.run(order.role, order.positionId, order.linkedOrderId, now, order.id);
            }
          }
        }
      }

      db.prepare(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      ).run(SPLIT_FILLS_MERGED_V1_KEY, "1");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return db;
}

export function getDb(): DatabaseSync {
  if (!singleton) singleton = openDatabase();
  return singleton;
}

function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
}

function parseCustomFields(raw: unknown): Record<string, string[]> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (!Array.isArray(val)) continue;
      const items = [...new Set(val.map((item) => String(item ?? "").trim()).filter(Boolean))];
      if (items.length > 0) out[key] = items;
    }
    return out;
  } catch {
    return {};
  }
}

function parseScreenshots(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.map((item) => String(item ?? "").trim()).filter(Boolean))];
  } catch {
    return [];
  }
}

function parseReviewGrade(raw: unknown): ReviewGrade | null {
  if (raw === "a_plus" || raw === "red_flag" || raw === "skip_be" || raw === "skip") return raw;
  return null;
}

function parseOrderSource(raw: unknown): OrderSource {
  if (raw === "backtest" || raw === "benchmark") return raw;
  return "live";
}

function parseWindowMark(raw: unknown): ReviewWindowOrderMark {
  if (raw === "benchmark" || raw === "ideal") return raw;
  return "in_window";
}

function parseMistakeKind(raw: unknown): MistakeKind {
  return raw === "psychology" ? "psychology" : "technical";
}

function rowToOrder(row: Record<string, unknown>): Order {
  return {
    id: String(row.id),
    tradeNumber: String(row.trade_number),
    symbol: String(row.symbol),
    account: String(row.account),
    strategy: String(row.strategy ?? ""),
    side: row.side as Side,
    quantity: numberOrNull(row.quantity),
    entryPrice: numberOrNull(row.entry_price),
    exitPrice: numberOrNull(row.exit_price),
    entryTime: String(row.entry_time),
    exitTime: String(row.exit_time),
    entryName: String(row.entry_name ?? ""),
    exitName: String(row.exit_name ?? ""),
    profit: numberOrNull(row.profit),
    cumulativeNet: numberOrNull(row.cumulative_net),
    commission: numberOrNull(row.commission),
    clearingFee: numberOrNull(row.clearing_fee),
    exchangeFee: numberOrNull(row.exchange_fee),
    ipFee: numberOrNull(row.ip_fee),
    nfaFee: numberOrNull(row.nfa_fee),
    mae: numberOrNull(row.mae),
    mfe: numberOrNull(row.mfe),
    etd: numberOrNull(row.etd),
    bars: numberOrNull(row.bars),
    background: String(row.background ?? ""),
    description: String(row.description ?? ""),
    improvement: String(row.improvement ?? ""),
    role: row.role as OrderRole,
    tradeStyle: row.trade_style === "swing" ? "swing" : "scalp",
    trendAlignment:
      row.trend_alignment === "with_trend" || row.trend_alignment === "counter_trend"
        ? row.trend_alignment
        : null,
    reviewed: Boolean(Number(row.reviewed ?? 0)),
    reviewGrade: parseReviewGrade(row.review_grade),
    screenshots: parseScreenshots(row.screenshots),
    customFields: parseCustomFields(row.custom_fields),
    positionId: String(row.position_id),
    linkedOrderId: row.linked_order_id == null ? null : String(row.linked_order_id),
    source: parseOrderSource(row.source),
    stopPrice: numberOrNull(row.stop_price),
    takeProfitPrice: numberOrNull(row.take_profit_price),
    profitInferred: numberOrNull(row.profit_inferred),
    timeIsApproximate: Boolean(Number(row.time_is_approximate ?? 0)),
  };
}

function orderBindValues(order: Order, now: string): (string | number | bigint | null)[] {
  return [
    order.id,
    order.tradeNumber,
    order.symbol,
    order.account,
    order.strategy,
    order.side,
    order.quantity,
    order.entryPrice,
    order.exitPrice,
    order.entryTime,
    order.exitTime,
    order.entryName,
    order.exitName,
    order.profit,
    order.cumulativeNet,
    order.commission,
    order.clearingFee,
    order.exchangeFee,
    order.ipFee,
    order.nfaFee,
    order.mae,
    order.mfe,
    order.etd,
    order.bars,
    order.background,
    order.description,
    order.improvement,
    order.role,
    order.tradeStyle,
    order.trendAlignment,
    order.reviewed ? 1 : 0,
    order.reviewGrade ?? null,
    JSON.stringify(order.screenshots ?? []),
    JSON.stringify(order.customFields ?? {}),
    order.positionId,
    order.linkedOrderId,
    order.source ?? "live",
    order.stopPrice ?? null,
    order.takeProfitPrice ?? null,
    order.profitInferred ?? null,
    order.timeIsApproximate ? 1 : 0,
    now,
  ];
}

function numberOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function listOrders(db = getDb()): Order[] {
  const rows = db.prepare(
    "SELECT * FROM orders ORDER BY entry_time, trade_number",
  ).all() as Record<string, unknown>[];
  return rows.map(rowToOrder);
}

export function importOrders(db: DatabaseSync, orders: Order[]): ImportResult {
  const existing = new Set(
    (db.prepare("SELECT id FROM orders").all() as { id: string }[]).map((row) => row.id),
  );
  const now = new Date().toISOString();
  const updateSet = COLUMNS.filter(
    (column) =>
      column !== "id" &&
      column !== "background" &&
      column !== "description" &&
      column !== "improvement" &&
      column !== "trade_style" &&
      column !== "trend_alignment" &&
      column !== "reviewed" &&
      column !== "review_grade" &&
      column !== "screenshots" &&
      column !== "custom_fields" &&
      column !== "source" &&
      column !== "stop_price" &&
      column !== "take_profit_price" &&
      column !== "profit_inferred" &&
      column !== "time_is_approximate",
  )
    .map((column) => `${column} = excluded.${column}`)
    .join(", ");
  const statement = db.prepare(
    `INSERT INTO orders (${COLUMNS.join(", ")}) VALUES (${placeholders(COLUMNS.length)})
     ON CONFLICT(id) DO UPDATE SET ${updateSet}`,
  );

  let inserted = 0;
  let updated = 0;
  db.exec("BEGIN");
  try {
    for (const order of orders) {
      if (existing.has(order.id)) updated += 1;
      else inserted += 1;
      statement.run(...orderBindValues(order, now));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  return {
    imported: orders.length,
    inserted,
    updated,
    positions: new Set(orders.map((order) => order.positionId)).size,
  };
}

export function commitOrderImport(
  db: DatabaseSync,
  incomingOrders: Order[],
  decisions: OrderImportDecisions = {},
): ImportResult {
  const existingOrders = listOrders(db);
  const preview = planOrderImport(existingOrders, incomingOrders);
  const usedIds = new Set(existingOrders.map((order) => order.id));
  const usedPositionIds = new Set(existingOrders.map((order) => order.positionId));
  const idRemap = new Map<string, string>();
  const posRemap = new Map<string, string>();

  const operations: {
    action: "insert" | "update_keep_notes" | "overwrite_all" | "skip";
    incoming: Order;
    existingId: string | null;
    insertAsNew: boolean;
  }[] = [];

  for (const block of preview.blocks) {
    for (const item of block.items) {
      const action = resolveItemAction(block.blockId, item, decisions);
      if (action === "skip") {
        if (item.existing) {
          idRemap.set(item.incoming.id, item.existing.id);
          posRemap.set(item.incoming.positionId, item.existing.positionId);
        }
        operations.push({ action: "skip", incoming: item.incoming, existingId: item.existingId, insertAsNew: false });
        continue;
      }
      if (action === "update_keep_notes" || action === "overwrite_all") {
        if (item.existingId && item.existing) {
          idRemap.set(item.incoming.id, item.existing.id);
          posRemap.set(item.incoming.positionId, item.existing.positionId);
          operations.push({ action, incoming: item.incoming, existingId: item.existingId, insertAsNew: false });
        } else {
          operations.push({ action: "insert", incoming: item.incoming, existingId: null, insertAsNew: false });
        }
        continue;
      }
      const insertAsNew = action === "insert_as_new";
      operations.push({ action: "insert", incoming: item.incoming, existingId: null, insertAsNew });
    }
  }

  // 预先为待插入行分配无冲突的 id 与 positionId，避免历史编号重置覆盖旧记录。
  const assignedInsertMeta = new Map<
    Order,
    { id: string; positionId: string; role: OrderRole; linkedOrderId: string | null }
  >();
  const insertedIncomingIds = new Set<string>();

  for (const op of operations) {
    if (op.action !== "insert") continue;
    const inc = op.incoming;
    const finalId = !usedIds.has(inc.id)
      ? (usedIds.add(inc.id), inc.id)
      : mintNonCollidingId(`${inc.account}::${inc.symbol}::${inc.entryTime}::${inc.exitTime}::${inc.tradeNumber}`, usedIds);
    if (!op.insertAsNew) {
      idRemap.set(inc.id, finalId);
      insertedIncomingIds.add(inc.id);
    }
    let finalPosId = `pos:${finalId}`;
    if (!op.insertAsNew) {
      const mappedPos = posRemap.get(inc.positionId);
      if (mappedPos) {
        finalPosId = mappedPos;
      } else if (!usedPositionIds.has(inc.positionId)) {
        usedPositionIds.add(inc.positionId);
        posRemap.set(inc.positionId, inc.positionId);
        finalPosId = inc.positionId;
      } else {
        usedPositionIds.add(finalPosId);
        posRemap.set(inc.positionId, finalPosId);
      }
    } else {
      usedPositionIds.add(finalPosId);
    }
    assignedInsertMeta.set(inc, {
      id: finalId,
      positionId: finalPosId,
      role: op.insertAsNew ? "open" : inc.role,
      linkedOrderId: op.insertAsNew ? null : inc.linkedOrderId,
    });
  }

  const now = new Date().toISOString();
  const insertStmt = db.prepare(
    `INSERT INTO orders (${COLUMNS.join(", ")}) VALUES (${placeholders(COLUMNS.length)})`,
  );
  const updateKeepNotesStmt = db.prepare(
    `UPDATE orders SET
      trade_number = ?, symbol = ?, account = ?, strategy = ?, side = ?,
      quantity = ?, entry_price = ?, exit_price = ?, entry_time = ?, exit_time = ?,
      entry_name = ?, exit_name = ?, profit = ?, cumulative_net = ?,
      commission = ?, clearing_fee = ?, exchange_fee = ?, ip_fee = ?, nfa_fee = ?,
      mae = ?, mfe = ?, etd = ?, bars = ?, updated_at = ?
     WHERE id = ?`,
  );
  const updateOverwriteAllStmt = db.prepare(
    `UPDATE orders SET
      trade_number = ?, symbol = ?, account = ?, strategy = ?, side = ?,
      quantity = ?, entry_price = ?, exit_price = ?, entry_time = ?, exit_time = ?,
      entry_name = ?, exit_name = ?, profit = ?, cumulative_net = ?,
      commission = ?, clearing_fee = ?, exchange_fee = ?, ip_fee = ?, nfa_fee = ?,
      mae = ?, mfe = ?, etd = ?, bars = ?, trade_style = ?, updated_at = ?
     WHERE id = ?`,
  );

  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  const touchedPositions = new Set<string>();

  db.exec("BEGIN");
  try {
    for (const op of operations) {
      const inc = op.incoming;
      if (op.action === "skip") {
        skipped += 1;
        continue;
      }
      if (op.action === "update_keep_notes" && op.existingId) {
        updateKeepNotesStmt.run(
          inc.tradeNumber,
          inc.symbol,
          inc.account,
          inc.strategy,
          inc.side,
          inc.quantity,
          inc.entryPrice,
          inc.exitPrice,
          inc.entryTime,
          inc.exitTime,
          inc.entryName,
          inc.exitName,
          inc.profit,
          inc.cumulativeNet,
          inc.commission,
          inc.clearingFee,
          inc.exchangeFee,
          inc.ipFee,
          inc.nfaFee,
          inc.mae,
          inc.mfe,
          inc.etd,
          inc.bars,
          now,
          op.existingId,
        );
        updated += 1;
        touchedPositions.add(posRemap.get(inc.positionId) ?? inc.positionId);
        continue;
      }
      if (op.action === "overwrite_all" && op.existingId) {
        updateOverwriteAllStmt.run(
          inc.tradeNumber,
          inc.symbol,
          inc.account,
          inc.strategy,
          inc.side,
          inc.quantity,
          inc.entryPrice,
          inc.exitPrice,
          inc.entryTime,
          inc.exitTime,
          inc.entryName,
          inc.exitName,
          inc.profit,
          inc.cumulativeNet,
          inc.commission,
          inc.clearingFee,
          inc.exchangeFee,
          inc.ipFee,
          inc.nfaFee,
          inc.mae,
          inc.mfe,
          inc.etd,
          inc.bars,
          inc.tradeStyle,
          now,
          op.existingId,
        );
        updated += 1;
        touchedPositions.add(posRemap.get(inc.positionId) ?? inc.positionId);
        continue;
      }

      const meta = assignedInsertMeta.get(inc)!;
      let role = meta.role;
      let linkedOrderId = meta.linkedOrderId;
      let positionId = meta.positionId;
      if (linkedOrderId) {
        const remappedParent = idRemap.get(linkedOrderId);
        if (remappedParent && (insertedIncomingIds.has(linkedOrderId) || usedIds.has(remappedParent))) {
          linkedOrderId = remappedParent;
        } else {
          // 若开仓主单被跳过且库中不存在，则把当前加仓单提升为独立开仓单，防止悬空引用。
          role = "open";
          linkedOrderId = null;
          positionId = `pos:${meta.id}`;
        }
      }
      insertStmt.run(
        ...orderBindValues(
          {
            ...inc,
            id: meta.id,
            role,
            positionId,
            linkedOrderId,
          },
          now,
        ),
      );
      inserted += 1;
      touchedPositions.add(positionId);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  return {
    imported: inserted + updated,
    inserted,
    updated,
    skipped,
    positions: touchedPositions.size,
  };
}

export function getVisibleColumns(db = getDb()): JournalColumnId[] | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(VISIBLE_COLUMNS_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    return normalizeVisibleColumns(JSON.parse(row.value));
  } catch {
    return null;
  }
}

export function setVisibleColumns(db: DatabaseSync, columns: unknown): JournalColumnId[] | null {
  const normalized = normalizeVisibleColumns(columns);
  if (!normalized) return null;
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(VISIBLE_COLUMNS_KEY, JSON.stringify(normalized));
  return normalized;
}

export function getOrderById(db: DatabaseSync, id: string): Order | null {
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return row ? rowToOrder(row) : null;
}

export interface OrderPatch {
  background?: string;
  description?: string;
  improvement?: string;
  tradeStyle?: TradeStyle;
  trendAlignment?: TrendAlignment | null;
  reviewed?: boolean;
  reviewGrade?: ReviewGrade | null;
  screenshots?: string[];
  customFields?: Record<string, string[]>;
}

function buildOrderPatchSql(patch: OrderPatch): { sets: string[]; values: (string | number | null)[] } | null {
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  if (patch.background !== undefined) {
    sets.push("background = ?");
    values.push(patch.background);
  }
  if (patch.description !== undefined) {
    sets.push("description = ?");
    values.push(patch.description);
  }
  if (patch.improvement !== undefined) {
    sets.push("improvement = ?");
    values.push(patch.improvement);
  }
  if (patch.tradeStyle !== undefined) {
    sets.push("trade_style = ?");
    values.push(patch.tradeStyle);
  }
  if (patch.trendAlignment !== undefined) {
    sets.push("trend_alignment = ?");
    values.push(patch.trendAlignment);
  }
  if (patch.reviewed !== undefined) {
    sets.push("reviewed = ?");
    values.push(patch.reviewed ? 1 : 0);
  }
  if (patch.reviewGrade !== undefined) {
    sets.push("review_grade = ?");
    values.push(patch.reviewGrade);
  }
  if (patch.screenshots !== undefined) {
    sets.push("screenshots = ?");
    values.push(JSON.stringify([...new Set(patch.screenshots.map((s) => s.trim()).filter(Boolean))]));
  }
  if (patch.customFields !== undefined) {
    sets.push("custom_fields = ?");
    values.push(JSON.stringify(patch.customFields));
  }
  if (sets.length === 0) return null;
  sets.push("updated_at = ?");
  values.push(new Date().toISOString());
  return { sets, values };
}

export function updateOrder(db: DatabaseSync, id: string, patch: OrderPatch): Order | null {
  const built = buildOrderPatchSql(patch);
  if (!built) return null;
  const result = db.prepare(`UPDATE orders SET ${built.sets.join(", ")} WHERE id = ?`).run(...built.values, id);
  if (Number(result.changes) === 0) return null;
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return row ? rowToOrder(row) : null;
}

export function listOrdersByPositionId(db: DatabaseSync, positionId: string): Order[] {
  const rows = db.prepare(
    "SELECT * FROM orders WHERE position_id = ? ORDER BY entry_time, trade_number",
  ).all(positionId) as Record<string, unknown>[];
  return rows.map(rowToOrder);
}

export function updatePositionOrders(db: DatabaseSync, positionId: string, patch: OrderPatch): Order[] {
  const built = buildOrderPatchSql(patch);
  if (!built) return [];
  db.exec("BEGIN");
  try {
    const result = db.prepare(`UPDATE orders SET ${built.sets.join(", ")} WHERE position_id = ?`).run(
      ...built.values,
      positionId,
    );
    db.exec("COMMIT");
    if (Number(result.changes) === 0) return [];
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return listOrdersByPositionId(db, positionId);
}

export function batchSkipBreakevenOrders(
  db: DatabaseSync,
  ids: string[],
  note = "微幅打平快速归档跳过",
): Order[] {
  const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const now = new Date().toISOString();
  const selectStmt = db.prepare("SELECT * FROM orders WHERE id = ?");
  const updateStmt = db.prepare(
    `UPDATE orders
     SET reviewed = 1,
         review_grade = 'skip_be',
         improvement = CASE WHEN TRIM(improvement) = '' THEN ? ELSE improvement END,
         updated_at = ?
     WHERE id = ?`,
  );
  const updated: Order[] = [];
  db.exec("BEGIN");
  try {
    for (const id of uniqueIds) {
      const row = selectStmt.get(id) as Record<string, unknown> | undefined;
      if (!row) continue;
      const order = rowToOrder(row);
      if (order.reviewed) continue;
      if (order.profit == null || Math.abs(order.profit) >= BREAKEVEN_PROFIT_THRESHOLD) continue;
      updateStmt.run(note, now, id);
      const refreshed = selectStmt.get(id) as Record<string, unknown> | undefined;
      if (refreshed) updated.push(rowToOrder(refreshed));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return updated;
}

export function updateNotes(db: DatabaseSync, id: string, description: string, improvement: string): Order | null {
  return updateOrder(db, id, { description, improvement });
}

export function listDictGroups(db = getDb()): DictGroup[] {
  const groupRows = db.prepare(
    "SELECT id, name, trigger, multi_select, show_as_column, sort_order FROM dict_groups ORDER BY sort_order, rowid",
  ).all() as Record<string, unknown>[];
  const itemRows = db.prepare(
    "SELECT id, group_id, label, sort_order FROM dict_items ORDER BY sort_order, rowid",
  ).all() as Record<string, unknown>[];
  const byGroup = new Map<string, DictItem[]>();
  for (const row of itemRows) {
    const groupId = String(row.group_id);
    const list = byGroup.get(groupId) ?? [];
    list.push({
      id: String(row.id),
      groupId,
      label: String(row.label),
      sortOrder: Number(row.sort_order ?? 0),
    });
    byGroup.set(groupId, list);
  }
  return groupRows.map((row) => {
    const id = String(row.id);
    return {
      id,
      name: String(row.name),
      trigger: String(row.trigger),
      multiSelect: Boolean(Number(row.multi_select ?? 1)),
      showAsColumn: Boolean(Number(row.show_as_column ?? 1)),
      sortOrder: Number(row.sort_order ?? 0),
      items: byGroup.get(id) ?? [],
    };
  });
}

export function createDictGroup(
  db: DatabaseSync,
  input: { name: string; trigger?: string; multiSelect?: boolean; showAsColumn?: boolean },
): DictGroup {
  const name = input.name.trim();
  const trigger = normalizeTrigger(input.trigger || name) || name;
  const id = `dg_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const maxRow = db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM dict_groups").get() as { m: number };
  const sortOrder = Number(maxRow?.m ?? -1) + 1;
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO dict_groups (id, name, trigger, multi_select, show_as_column, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    name,
    trigger,
    input.multiSelect === false ? 0 : 1,
    input.showAsColumn === false ? 0 : 1,
    sortOrder,
    now,
  );
  return {
    id,
    name,
    trigger,
    multiSelect: input.multiSelect !== false,
    showAsColumn: input.showAsColumn !== false,
    sortOrder,
    items: [],
  };
}

export function updateDictGroup(
  db: DatabaseSync,
  id: string,
  patch: {
    name?: string;
    trigger?: string;
    multiSelect?: boolean;
    showAsColumn?: boolean;
    sortOrder?: number;
  },
): DictGroup | null {
  const sets: string[] = [];
  const values: (string | number)[] = [];
  if (patch.name !== undefined) {
    sets.push("name = ?");
    values.push(patch.name.trim());
  }
  if (patch.trigger !== undefined) {
    sets.push("trigger = ?");
    values.push(normalizeTrigger(patch.trigger));
  }
  if (patch.multiSelect !== undefined) {
    sets.push("multi_select = ?");
    values.push(patch.multiSelect ? 1 : 0);
  }
  if (patch.showAsColumn !== undefined) {
    sets.push("show_as_column = ?");
    values.push(patch.showAsColumn ? 1 : 0);
  }
  if (patch.sortOrder !== undefined) {
    sets.push("sort_order = ?");
    values.push(patch.sortOrder);
  }
  if (sets.length === 0) return null;
  sets.push("updated_at = ?");
  values.push(new Date().toISOString());
  values.push(id);

  const result = db.prepare(`UPDATE dict_groups SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  if (Number(result.changes) === 0) return null;
  return listDictGroups(db).find((group) => group.id === id) ?? null;
}

export function deleteDictGroup(db: DatabaseSync, id: string): boolean {
  db.prepare("DELETE FROM dict_items WHERE group_id = ?").run(id);
  const result = db.prepare("DELETE FROM dict_groups WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

export function createDictItem(db: DatabaseSync, groupId: string, label: string): DictItem | null {
  const group = db.prepare("SELECT id FROM dict_groups WHERE id = ?").get(groupId) as { id: string } | undefined;
  if (!group) return null;
  const cleanLabel = label.trim();
  if (!cleanLabel) return null;
  const maxRow = db.prepare(
    "SELECT COALESCE(MAX(sort_order), -1) AS m FROM dict_items WHERE group_id = ?",
  ).get(groupId) as { m: number };
  const sortOrder = Number(maxRow?.m ?? -1) + 1;
  const id = `di_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO dict_items (id, group_id, label, sort_order, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, groupId, cleanLabel, sortOrder, now);
  return { id, groupId, label: cleanLabel, sortOrder };
}

export function updateDictItem(
  db: DatabaseSync,
  id: string,
  patch: { label?: string; sortOrder?: number },
): DictItem | null {
  const sets: string[] = [];
  const values: (string | number)[] = [];
  if (patch.label !== undefined) {
    sets.push("label = ?");
    values.push(patch.label.trim());
  }
  if (patch.sortOrder !== undefined) {
    sets.push("sort_order = ?");
    values.push(patch.sortOrder);
  }
  if (sets.length === 0) return null;
  sets.push("updated_at = ?");
  values.push(new Date().toISOString());
  values.push(id);

  const result = db.prepare(`UPDATE dict_items SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  if (Number(result.changes) === 0) return null;
  const row = db.prepare("SELECT id, group_id, label, sort_order FROM dict_items WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    groupId: String(row.group_id),
    label: String(row.label),
    sortOrder: Number(row.sort_order ?? 0),
  };
}

export function deleteDictItem(db: DatabaseSync, id: string): boolean {
  const result = db.prepare("DELETE FROM dict_items WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

export function insertOrder(db: DatabaseSync, order: Order): Order {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO orders (${COLUMNS.join(", ")}) VALUES (${placeholders(COLUMNS.length)})`,
  ).run(...orderBindValues(order, now));
  const stored = getOrderById(db, order.id);
  if (!stored) throw new Error("写入订单失败");
  return stored;
}

function loadReviewMistakes(db: DatabaseSync, windowId: string): ReviewMistake[] {
  const rows = db.prepare(
    "SELECT id, window_id, kind, text, sort_order FROM review_mistakes WHERE window_id = ? ORDER BY sort_order, rowid",
  ).all(windowId) as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    windowId: String(row.window_id),
    kind: parseMistakeKind(row.kind),
    text: String(row.text ?? ""),
    sortOrder: Number(row.sort_order ?? 0),
  }));
}

function loadReviewOrderLinks(db: DatabaseSync, windowId: string): ReviewWindowOrderLink[] {
  const rows = db.prepare(
    "SELECT window_id, order_id, mark FROM review_window_orders WHERE window_id = ?",
  ).all(windowId) as Record<string, unknown>[];
  return rows.map((row) => ({
    windowId: String(row.window_id),
    orderId: String(row.order_id),
    mark: parseWindowMark(row.mark),
  }));
}

function rowToReviewWindow(db: DatabaseSync, row: Record<string, unknown>): ReviewWindow {
  const id = String(row.id);
  return {
    id,
    title: String(row.title ?? ""),
    startTime: String(row.start_time),
    endTime: String(row.end_time),
    marketNarrative: String(row.market_narrative ?? ""),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    mistakes: loadReviewMistakes(db, id),
    orderLinks: loadReviewOrderLinks(db, id),
  };
}

export function listReviewWindows(db = getDb()): ReviewWindowSummary[] {
  const rows = db.prepare(
    `SELECT
       w.id, w.title, w.start_time, w.end_time, w.market_narrative, w.created_at, w.updated_at,
       SUM(CASE WHEN o.mark = 'in_window' THEN 1 ELSE 0 END) AS live_count,
       SUM(CASE WHEN o.mark IN ('benchmark', 'ideal') THEN 1 ELSE 0 END) AS benchmark_count,
       SUM(CASE WHEN o.mark = 'ideal' THEN 1 ELSE 0 END) AS ideal_count,
       (SELECT COUNT(*) FROM review_mistakes m WHERE m.window_id = w.id AND m.kind = 'technical') AS technical_count,
       (SELECT COUNT(*) FROM review_mistakes m WHERE m.window_id = w.id AND m.kind = 'psychology') AS psychology_count
     FROM review_windows w
     LEFT JOIN review_window_orders o ON o.window_id = w.id
     GROUP BY w.id
     ORDER BY w.start_time DESC, w.created_at DESC`,
  ).all() as Record<string, unknown>[];
  return rows.map((row) => ({
    id: String(row.id),
    title: String(row.title ?? ""),
    startTime: String(row.start_time),
    endTime: String(row.end_time),
    marketNarrative: String(row.market_narrative ?? ""),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    liveCount: Number(row.live_count ?? 0),
    benchmarkCount: Number(row.benchmark_count ?? 0),
    idealCount: Number(row.ideal_count ?? 0),
    technicalCount: Number(row.technical_count ?? 0),
    psychologyCount: Number(row.psychology_count ?? 0),
  }));
}

export function getReviewWindow(db: DatabaseSync, id: string): ReviewWindow | null {
  const row = db.prepare("SELECT * FROM review_windows WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return row ? rowToReviewWindow(db, row) : null;
}

export function createReviewWindow(
  db: DatabaseSync,
  input: {
    title?: string;
    startTime: string;
    endTime: string;
    marketNarrative?: string;
    liveOrderIds?: string[];
  },
): ReviewWindow {
  const id = `rw_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const now = new Date().toISOString();
  const title = (input.title ?? "").trim() || `${input.startTime.slice(0, 16)} ~ ${input.endTime.slice(0, 16)}`;
  db.exec("BEGIN");
  try {
    db.prepare(
      "INSERT INTO review_windows (id, title, start_time, end_time, market_narrative, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(id, title, input.startTime, input.endTime, input.marketNarrative ?? "", now, now);
    const linkStmt = db.prepare(
      "INSERT INTO review_window_orders (window_id, order_id, mark) VALUES (?, ?, 'in_window')",
    );
    for (const orderId of input.liveOrderIds ?? []) {
      if (!getOrderById(db, orderId)) continue;
      linkStmt.run(id, orderId);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  const created = getReviewWindow(db, id);
  if (!created) throw new Error("创建复盘窗失败");
  return created;
}

export function updateReviewWindow(
  db: DatabaseSync,
  id: string,
  patch: { title?: string; startTime?: string; endTime?: string; marketNarrative?: string },
): ReviewWindow | null {
  const sets: string[] = [];
  const values: string[] = [];
  if (patch.title !== undefined) {
    sets.push("title = ?");
    values.push(patch.title);
  }
  if (patch.startTime !== undefined) {
    sets.push("start_time = ?");
    values.push(patch.startTime);
  }
  if (patch.endTime !== undefined) {
    sets.push("end_time = ?");
    values.push(patch.endTime);
  }
  if (patch.marketNarrative !== undefined) {
    sets.push("market_narrative = ?");
    values.push(patch.marketNarrative);
  }
  if (sets.length === 0) return getReviewWindow(db, id);
  sets.push("updated_at = ?");
  values.push(new Date().toISOString());
  const result = db.prepare(`UPDATE review_windows SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
  if (Number(result.changes) === 0) return null;
  return getReviewWindow(db, id);
}

export function deleteReviewWindow(db: DatabaseSync, id: string): boolean {
  db.prepare("DELETE FROM review_mistakes WHERE window_id = ?").run(id);
  db.prepare("DELETE FROM review_window_orders WHERE window_id = ?").run(id);
  const result = db.prepare("DELETE FROM review_windows WHERE id = ?").run(id);
  return Number(result.changes) > 0;
}

export function replaceReviewWindowLiveOrders(db: DatabaseSync, windowId: string, orderIds: string[]): ReviewWindow | null {
  if (!getReviewWindow(db, windowId)) return null;
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM review_window_orders WHERE window_id = ? AND mark = 'in_window'").run(windowId);
    const linkStmt = db.prepare(
      "INSERT INTO review_window_orders (window_id, order_id, mark) VALUES (?, ?, 'in_window')",
    );
    for (const orderId of [...new Set(orderIds)]) {
      if (!getOrderById(db, orderId)) continue;
      linkStmt.run(windowId, orderId);
    }
    db.prepare("UPDATE review_windows SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), windowId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return getReviewWindow(db, windowId);
}

export function addReviewMistake(
  db: DatabaseSync,
  windowId: string,
  kind: MistakeKind,
  text: string,
): ReviewMistake | null {
  if (!getReviewWindow(db, windowId)) return null;
  const clean = text.trim();
  if (!clean) return null;
  const maxRow = db.prepare(
    "SELECT COALESCE(MAX(sort_order), -1) AS m FROM review_mistakes WHERE window_id = ?",
  ).get(windowId) as { m: number };
  const id = `rm_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const sortOrder = Number(maxRow?.m ?? -1) + 1;
  db.prepare(
    "INSERT INTO review_mistakes (id, window_id, kind, text, sort_order) VALUES (?, ?, ?, ?, ?)",
  ).run(id, windowId, kind, clean, sortOrder);
  db.prepare("UPDATE review_windows SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), windowId);
  return { id, windowId, kind, text: clean, sortOrder };
}

export function deleteReviewMistake(db: DatabaseSync, mistakeId: string): boolean {
  const row = db.prepare("SELECT window_id FROM review_mistakes WHERE id = ?").get(mistakeId) as
    | { window_id: string }
    | undefined;
  const result = db.prepare("DELETE FROM review_mistakes WHERE id = ?").run(mistakeId);
  if (row && Number(result.changes) > 0) {
    db.prepare("UPDATE review_windows SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), row.window_id);
  }
  return Number(result.changes) > 0;
}

export function createBenchmarkOrder(
  db: DatabaseSync,
  input: {
    symbol: string;
    side: Side;
    entryTime: string;
    entryPrice: number;
    takeProfitPrice: number;
    stopPrice: number;
    quantity?: number | null;
    profitInferred?: number | null;
    customFields?: Record<string, string[]>;
    reviewGrade?: ReviewGrade | null;
    description?: string;
    windowId?: string;
    ideal?: boolean;
  },
): Order {
  const stamp = Date.now().toString(36);
  const id = `benchmark::${stamp}::${input.symbol}`;
  const order: Order = {
    id,
    tradeNumber: `B${stamp}`,
    symbol: input.symbol,
    account: "benchmark",
    strategy: "",
    side: input.side,
    quantity: input.quantity ?? null,
    entryPrice: input.entryPrice,
    exitPrice: input.takeProfitPrice,
    entryTime: input.entryTime,
    exitTime: input.entryTime,
    entryName: "标杆入场",
    exitName: "标杆止盈",
    profit: null,
    cumulativeNet: null,
    commission: null,
    clearingFee: null,
    exchangeFee: null,
    ipFee: null,
    nfaFee: null,
    mae: null,
    mfe: null,
    etd: null,
    bars: null,
    background: "",
    description: input.description ?? "",
    improvement: "",
    role: "open",
    tradeStyle: "scalp",
    trendAlignment: null,
    reviewed: true,
    reviewGrade: input.reviewGrade ?? "a_plus",
    screenshots: [],
    customFields: input.customFields ?? {},
    positionId: `pos:${id}`,
    linkedOrderId: null,
    source: "benchmark",
    stopPrice: input.stopPrice,
    takeProfitPrice: input.takeProfitPrice,
    profitInferred: input.profitInferred ?? null,
    timeIsApproximate: true,
  };
  db.exec("BEGIN");
  try {
    insertOrder(db, order);
    if (input.windowId) {
      db.prepare(
        "INSERT INTO review_window_orders (window_id, order_id, mark) VALUES (?, ?, ?)",
      ).run(input.windowId, order.id, input.ideal ? "ideal" : "benchmark");
      db.prepare("UPDATE review_windows SET updated_at = ? WHERE id = ?").run(
        new Date().toISOString(),
        input.windowId,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return getOrderById(db, order.id)!;
}

export function unlinkReviewWindowOrder(db: DatabaseSync, windowId: string, orderId: string): ReviewWindow | null {
  db.prepare("DELETE FROM review_window_orders WHERE window_id = ? AND order_id = ?").run(windowId, orderId);
  db.prepare("UPDATE review_windows SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), windowId);
  return getReviewWindow(db, windowId);
}

export function setReviewWindowOrderMark(
  db: DatabaseSync,
  windowId: string,
  orderId: string,
  mark: ReviewWindowOrderMark,
): ReviewWindow | null {
  const result = db.prepare(
    "UPDATE review_window_orders SET mark = ? WHERE window_id = ? AND order_id = ?",
  ).run(mark, windowId, orderId);
  if (Number(result.changes) === 0) return null;
  db.prepare("UPDATE review_windows SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), windowId);
  return getReviewWindow(db, windowId);
}


function rowToAccountProfile(row: Record<string, unknown>): AccountProfile {
  return {
    account: String(row.account),
    platform: String(row.platform ?? ""),
    accountType: String(row.account_type ?? ""),
    accountSize: String(row.account_size ?? ""),
    status: isAccountStatus(row.status) ? row.status : "active",
    note: String(row.note ?? ""),
    updatedAt: String(row.updated_at ?? ""),
  };
}

export function listAccountProfiles(db = getDb()): AccountProfile[] {
  const rows = db
    .prepare("SELECT * FROM account_profiles ORDER BY account")
    .all() as Record<string, unknown>[];
  return rows.map(rowToAccountProfile);
}

export function getAccountProfile(db: DatabaseSync, account: string): AccountProfile | null {
  const row = db
    .prepare("SELECT * FROM account_profiles WHERE account = ?")
    .get(account) as Record<string, unknown> | undefined;
  return row ? rowToAccountProfile(row) : null;
}

export function upsertAccountProfile(
  db: DatabaseSync,
  input: {
    account: string;
    platform?: string;
    accountType?: string;
    accountSize?: string;
    status?: AccountStatus;
    note?: string;
  },
): AccountProfile {
  const cleanAccount = input.account.trim();
  const existing = getAccountProfile(db, cleanAccount);
  const now = new Date().toISOString();
  const platform = input.platform !== undefined ? input.platform.trim() : (existing?.platform ?? "");
  const accountType =
    input.accountType !== undefined ? input.accountType.trim() : (existing?.accountType ?? "");
  const accountSize =
    input.accountSize !== undefined ? input.accountSize.trim() : (existing?.accountSize ?? "");
  const status: AccountStatus =
    input.status !== undefined && isAccountStatus(input.status)
      ? input.status
      : (existing?.status ?? "active");
  const note = input.note !== undefined ? input.note.trim() : (existing?.note ?? "");

  db.prepare(
    `INSERT INTO account_profiles (account, platform, account_type, account_size, status, note, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account) DO UPDATE SET
       platform = excluded.platform,
       account_type = excluded.account_type,
       account_size = excluded.account_size,
       status = excluded.status,
       note = excluded.note,
       updated_at = excluded.updated_at`,
  ).run(cleanAccount, platform, accountType, accountSize, status, note, now);

  return getAccountProfile(db, cleanAccount)!;
}

export function deleteAccountProfile(db: DatabaseSync, account: string): boolean {
  const result = db.prepare("DELETE FROM account_profiles WHERE account = ?").run(account);
  return Number(result.changes) > 0;
}
