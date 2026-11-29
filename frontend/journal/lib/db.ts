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
import { BREAKEVEN_PROFIT_THRESHOLD } from "./groupSessions";
import { normalizeTrigger } from "./slashDict";
import type {
  DictGroup,
  DictItem,
  Order,
  OrderRole,
  ReviewGrade,
  Side,
  TradeStyle,
  TrendAlignment,
} from "./types";

const VISIBLE_COLUMNS_KEY = "visible_columns";
const DICT_SEEDED_KEY = "dict_seeded_v1";
const DICT_PA_SEEDED_V2_KEY = "dict_pa_seeded_v2";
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
      updated_at TEXT NOT NULL
    )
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
  if (raw === "a_plus" || raw === "red_flag" || raw === "skip_be") return raw;
  return null;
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
  };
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
      column !== "custom_fields",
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
      statement.run(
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
        now,
      );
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
        meta.id,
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
        inc.background,
        inc.description,
        inc.improvement,
        role,
        inc.tradeStyle,
        inc.trendAlignment,
        inc.reviewed ? 1 : 0,
        inc.reviewGrade ?? null,
        JSON.stringify(inc.screenshots ?? []),
        JSON.stringify(inc.customFields ?? {}),
        positionId,
        linkedOrderId,
        now,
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
