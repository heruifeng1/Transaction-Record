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
import type { Order, OrderRole, Side, TradeStyle } from "./types";

const VISIBLE_COLUMNS_KEY = "visible_columns";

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
  "description",
  "improvement",
  "role",
  "trade_style",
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
      description TEXT NOT NULL DEFAULT '',
      improvement TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL,
      trade_style TEXT NOT NULL DEFAULT 'scalp',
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
  return db;
}

export function getDb(): DatabaseSync {
  if (!singleton) singleton = openDatabase();
  return singleton;
}

function placeholders(count: number): string {
  return new Array(count).fill("?").join(", ");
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
    description: String(row.description ?? ""),
    improvement: String(row.improvement ?? ""),
    role: row.role as OrderRole,
    tradeStyle: row.trade_style === "swing" ? "swing" : "scalp",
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
    (column) => column !== "id" && column !== "description" && column !== "improvement" && column !== "trade_style",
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
        order.description,
        order.improvement,
        order.role,
        order.tradeStyle,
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
        inc.description,
        inc.improvement,
        role,
        inc.tradeStyle,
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

export interface OrderPatch {
  description?: string;
  improvement?: string;
  tradeStyle?: TradeStyle;
}

export function updateOrder(db: DatabaseSync, id: string, patch: OrderPatch): Order | null {
  const sets: string[] = [];
  const values: string[] = [];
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
  if (sets.length === 0) return null;
  sets.push("updated_at = ?");
  values.push(new Date().toISOString());
  values.push(id);

  const result = db.prepare(`UPDATE orders SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  if (Number(result.changes) === 0) return null;
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as Record<string, unknown> | undefined;
  return row ? rowToOrder(row) : null;
}

export function updateNotes(db: DatabaseSync, id: string, description: string, improvement: string): Order | null {
  return updateOrder(db, id, { description, improvement });
}
