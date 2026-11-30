import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyTradeStyle } from "../lib/classifyTradeStyle";
import {
  batchSkipBreakevenOrders,
  commitOrderImport,
  createDictGroup,
  createDictItem,
  deleteDictGroup,
  deleteDictItem,
  getVisibleColumns,
  importOrders,
  listDictGroups,
  listOrders,
  openDatabase,
  setVisibleColumns,
  updateDictGroup,
  updateDictItem,
  updateNotes,
  updateOrder,
  updatePositionOrders,
} from "../lib/db";
import {
  applySlashSelection,
  detectSlashCommand,
  mergeCustomFieldValue,
  removeCustomFieldValue,
  toggleCustomFieldValue,
} from "../lib/slashDict";
import { groupOrdersIntoSessions, sortOrdersByPnl, summarizeWinRate } from "../lib/groupSessions";
import { planOrderImport } from "../lib/importDiff";
import { linkPositions } from "../lib/linkPositions";
import { parseMoney, parseNinjaGrid } from "../lib/parseNinja";
import { buildOrders } from "../lib/orders";
import { defaultOrderSourceFields, type Order } from "../lib/types";

const SAMPLE = path.resolve(
  "/Users/heruifeng18512824682/learn/indicator/NinjaTrader Grid 2026-11-25 06-38 下午.xlsx",
);

function byTrade(orders: Order[], tradeNumber: string): Order {
  const found = orders.filter((order) => order.tradeNumber === tradeNumber);
  expect(found).toHaveLength(1);
  return found[0];
}

function draft(
  partial: Pick<Order, "tradeNumber" | "account" | "symbol" | "side" | "entryTime" | "exitTime"> & Partial<Order>,
): Order {
  return {
    id: `${partial.account}::${partial.tradeNumber}::${partial.symbol}`,
    strategy: "",
    quantity: 1,
    entryPrice: 1,
    exitPrice: 1,
    entryName: "",
    exitName: "",
    profit: 0,
    cumulativeNet: 0,
    commission: 0,
    clearingFee: 0,
    exchangeFee: 0,
    ipFee: 0,
    nfaFee: 0,
    mae: 0,
    mfe: 0,
    etd: 0,
    bars: 0,
    background: "",
    description: "",
    improvement: "",
    role: "open",
    tradeStyle: "scalp",
    trendAlignment: null,
    reviewed: false,
    reviewGrade: null,
    screenshots: [],
    customFields: {},
    positionId: "",
    linkedOrderId: null,
    ...defaultOrderSourceFields(),
    ...partial,
  };
}

describe("parseMoney", () => {
  it("reads NinjaTrader currency text", () => {
    expect(parseMoney("$19.37")).toBe(19.37);
    expect(parseMoney("$-105.63")).toBe(-105.63);
    expect(parseMoney("($12.50)")).toBe(-12.5);
  });
});

describe("sample workbook", () => {
  const orders = buildOrders(fs.readFileSync(SAMPLE));

  it("reads 69 round trips", () => {
    expect(orders).toHaveLength(69);
    expect(parseNinjaGrid(fs.readFileSync(SAMPLE))).toHaveLength(69);
    const first = byTrade(orders, "1");
    expect(first.profit).toBe(19.37);
    expect(first.cumulativeNet).toBe(19.37);
    expect(first.etd).toBe(1.88);
    expect(first.role).toBe("open");
  });

  it("links same-direction adds while the position is open", () => {
    const open2 = byTrade(orders, "2");
    const add3 = byTrade(orders, "3");
    expect(open2.role).toBe("open");
    expect(open2.linkedOrderId).toBeNull();
    expect(add3.role).toBe("add");
    expect(add3.positionId).toBe(open2.positionId);
    expect(add3.linkedOrderId).toBe(open2.id);

    const open4 = byTrade(orders, "4");
    const add5 = byTrade(orders, "5");
    expect(add5.role).toBe("add");
    expect(add5.positionId).toBe(open4.positionId);
    expect(add5.symbol).not.toBe(open2.symbol);
    expect(add5.positionId).not.toBe(open2.positionId);

    const open16 = byTrade(orders, "16");
    const add17 = byTrade(orders, "17");
    const add18 = byTrade(orders, "18");
    expect(open16.role).toBe("open");
    expect(add17.role).toBe("add");
    expect(add18.role).toBe("add");
    expect(add17.positionId).toBe(open16.positionId);
    expect(add18.positionId).toBe(open16.positionId);
    expect(add17.linkedOrderId).toBe(open16.id);
    expect(add18.linkedOrderId).toBe(open16.id);
  });
});

describe("linkPositions", () => {
  it("does not link a different account or a trade that starts at the previous exit", () => {
    const orders = linkPositions([
      draft({
        tradeNumber: "1",
        account: "A",
        symbol: "MES",
        side: "long",
        entryTime: "2026-11-23T23:00:00",
        exitTime: "2026-11-23T23:10:00",
      }),
      draft({
        tradeNumber: "2",
        account: "B",
        symbol: "MES",
        side: "long",
        entryTime: "2026-11-23T23:05:00",
        exitTime: "2026-11-23T23:12:00",
      }),
      draft({
        tradeNumber: "3",
        account: "A",
        symbol: "MES",
        side: "long",
        entryTime: "2026-11-23T23:10:00",
        exitTime: "2026-11-23T23:20:00",
      }),
      draft({
        tradeNumber: "4",
        account: "A",
        symbol: "MES",
        side: "long",
        entryTime: "2026-11-23T23:00:00",
        exitTime: "2026-11-23T23:08:00",
      }),
    ]);
    const one = orders.find((order) => order.tradeNumber === "1")!;
    const two = orders.find((order) => order.tradeNumber === "2")!;
    const three = orders.find((order) => order.tradeNumber === "3")!;
    const four = orders.find((order) => order.tradeNumber === "4")!;
    expect(two.positionId).not.toBe(one.positionId);
    expect(two.role).toBe("open");
    expect(three.role).toBe("open");
    expect(three.positionId).not.toBe(one.positionId);
    expect(four.role).toBe("add");
    expect(four.linkedOrderId).toBe(one.id);
  });
});

describe("importOrders", () => {
  it("keeps description and improvement when the same trade is imported again", () => {
    const db = openDatabase(":memory:");
    const [first] = buildOrders(fs.readFileSync(SAMPLE));
    importOrders(db, [first]);
    const saved = updateNotes(db, first.id, "当时顺着缺口做", "出场可以再晚一根");
    expect(saved?.description).toBe("当时顺着缺口做");

    const again = { ...first, profit: (first.profit ?? 0) + 1, description: "应丢弃", improvement: "应丢弃" };
    const result = importOrders(db, [again]);
    expect(result.updated).toBe(1);
    expect(result.inserted).toBe(0);

    const stored = listOrders(db)[0];
    expect(stored.description).toBe("当时顺着缺口做");
    expect(stored.improvement).toBe("出场可以再晚一根");
    expect(stored.profit).toBe((first.profit ?? 0) + 1);
  });
});

describe("visible columns", () => {
  it("keeps the chosen columns in the database and drops unknown ids", () => {
    const db = openDatabase(":memory:");
    expect(getVisibleColumns(db)).toBeNull();
    const saved = setVisibleColumns(db, ["profit", "strategy", "role", "entryName"]);
    expect(saved).toEqual(["role", "profit"]);
    expect(getVisibleColumns(db)).toEqual(["role", "profit"]);
    expect(setVisibleColumns(db, [])).toBeNull();
    expect(getVisibleColumns(db)).toEqual(["role", "profit"]);
  });
});

describe("classifyTradeStyle", () => {
  it("distinguishes short-hold small-target scalps from multi-leg/large-excursion swings", () => {
    const orders = classifyTradeStyle([
      draft({
        tradeNumber: "101",
        account: "A",
        symbol: "MES 12-26",
        side: "long",
        entryPrice: 7200,
        exitPrice: 7202.5,
        entryTime: "2026-11-24T20:00:00",
        exitTime: "2026-11-24T20:02:00",
        mae: 10,
        mfe: 12.5,
        positionId: "pos:101",
      }),
      draft({
        tradeNumber: "102",
        account: "A",
        symbol: "MES 12-26",
        side: "long",
        entryPrice: 7200,
        exitPrice: 7216,
        entryTime: "2026-11-24T21:00:00",
        exitTime: "2026-11-24T21:24:00",
        mae: 10,
        mfe: 80,
        etd: 28,
        profit: 52,
        bars: 12,
        positionId: "pos:102",
      }),
    ]);
    expect(orders[0].tradeStyle).toBe("scalp");
    expect(orders[1].tradeStyle).toBe("swing");
  });

  it("classifies the sample workbook with realistic scalp and swing results", () => {
    const orders = buildOrders(fs.readFileSync(SAMPLE));
    expect(byTrade(orders, "1").tradeStyle).toBe("scalp");
    expect(byTrade(orders, "19").tradeStyle).toBe("swing");
    expect(byTrade(orders, "25").tradeStyle).toBe("swing");
  });
});

describe("tradeStyle persistence and migration", () => {
  it("preserves manual tradeStyle verification across re-imports", () => {
    const db = openDatabase(":memory:");
    const [first] = buildOrders(fs.readFileSync(SAMPLE));
    expect(first.tradeStyle).toBe("scalp");
    importOrders(db, [first]);

    const updated = updateOrder(db, first.id, { tradeStyle: "swing" });
    expect(updated?.tradeStyle).toBe("swing");

    importOrders(db, [{ ...first, tradeStyle: "scalp" }]);
    const stored = listOrders(db)[0];
    expect(stored.tradeStyle).toBe("swing");
  });

  it("migrates legacy orders tables without trade_style and adds tradeStyle to visible columns", () => {
    const tmpDir = fs.mkdtempSync("/tmp/journal-migrate-");
    const dbPath = path.join(tmpDir, "legacy.db");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE orders (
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
        position_id TEXT NOT NULL,
        linked_order_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings (key, value) VALUES ('visible_columns', '["role","profit"]');
      INSERT INTO orders (
        id, trade_number, symbol, account, side, entry_price, exit_price,
        entry_time, exit_time, profit, mae, mfe, etd, bars, role, position_id, updated_at
      ) VALUES (
        'A::1::MES 12-26', '1', 'MES 12-26', 'A', 'long', 7200, 7220,
        '2026-11-24T21:00:00', '2026-11-24T21:30:00', 98, 10, 100, 35, 12, 'open', 'pos:1', '2026-11-24T21:30:00Z'
      );
    `);
    legacy.close();

    const migrated = openDatabase(dbPath);
    const stored = listOrders(migrated);
    expect(stored).toHaveLength(1);
    expect(stored[0].tradeStyle).toBe("swing");
    expect(getVisibleColumns(migrated)).toEqual(["role", "tradeStyle", "profit"]);
    migrated.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe("incremental import time blocks and conflicts", () => {
  it("groups sample workbook into 3 time blocks separated by >= 2 hours and detects new/dup/conflict", () => {
    const db = openDatabase(":memory:");
    const sample = buildOrders(fs.readFileSync(SAMPLE));
    // First import only the first 21 orders (block 1: Nov 23 23:24 ~ Nov 24 01:45)
    const initial = sample.slice(0, 21);
    commitOrderImport(db, initial);
    updateOrder(db, initial[0].id, { description: "保留我的笔记", tradeStyle: "swing" });

    // Re-export full sample where order #1 has a conflicting profit, #2..21 are duplicates, #22..69 are new
    const modified = sample.map((order, idx) =>
      idx === 0 ? { ...order, profit: 99.99 } : order,
    );
    const preview = planOrderImport(listOrders(db), modified);
    expect(preview.summary.blocks).toBe(3);
    expect(preview.summary.conflictCount).toBe(1);
    expect(preview.summary.duplicateCount).toBe(20);
    expect(preview.summary.newCount).toBe(48);
    expect(preview.blocks[0].status).toBe("conflict");
    expect(preview.blocks[0].items[0].diffs.some((d) => d.field === "profit")).toBe(true);
    expect(preview.blocks[1].status).toBe("new");
    expect(preview.blocks[2].status).toBe("new");

    // Safe incremental commit skips conflict #1 and duplicates, inserts only 48 new orders
    const res1 = commitOrderImport(db, modified);
    expect(res1.inserted).toBe(48);
    expect(res1.updated).toBe(0);
    expect(res1.skipped).toBe(21);
    expect(listOrders(db)).toHaveLength(69);
    const firstAfterSafe = listOrders(db).find((o) => o.id === initial[0].id)!;
    expect(firstAfterSafe.profit).toBe(19.37);
    expect(firstAfterSafe.description).toBe("保留我的笔记");
    expect(firstAfterSafe.tradeStyle).toBe("swing");

    // Updating conflict keeps notes and manual tradeStyle
    const res2 = commitOrderImport(db, modified, {
      blockDecisions: { [preview.blocks[0].blockId]: { importNew: true, conflictAction: "update_keep_notes" } },
    });
    expect(res2.updated).toBe(21);
    const firstAfterUpdate = listOrders(db).find((o) => o.id === initial[0].id)!;
    expect(firstAfterUpdate.profit).toBe(99.99);
    expect(firstAfterUpdate.description).toBe("保留我的笔记");
    expect(firstAfterUpdate.tradeStyle).toBe("swing");
  });

  it("does not overwrite existing orders when NinjaTrader resets tradeNumber to 1 in a later session", () => {
    const db = openDatabase(":memory:");
    const oldOrder = draft({
      tradeNumber: "1",
      account: "Acc1",
      symbol: "MES 12-26",
      side: "long",
      entryTime: "2026-11-23T23:24:47",
      exitTime: "2026-11-23T23:26:27",
      entryPrice: 7297.25,
      exitPrice: 7301.5,
      profit: 19.37,
    });
    commitOrderImport(db, [oldOrder]);

    const laterSessionOrder = draft({
      tradeNumber: "1",
      account: "Acc1",
      symbol: "MES 12-26",
      side: "short",
      entryTime: "2026-11-26T22:10:00",
      exitTime: "2026-11-26T22:15:00",
      entryPrice: 7310,
      exitPrice: 7302,
      profit: 38.12,
    });
    const res = commitOrderImport(db, [laterSessionOrder]);
    expect(res.inserted).toBe(1);
    const all = listOrders(db);
    expect(all).toHaveLength(2);
    expect(all[0].profit).toBe(19.37);
    expect(all[1].profit).toBe(38.12);
    expect(all[1].id).not.toBe(all[0].id);
  });
});

describe("groupOrdersIntoSessions", () => {
  it("groups sample workbook into 3 chronological sessions (newest first) with position metadata", () => {
    const orders = buildOrders(fs.readFileSync(SAMPLE));
    const sessions = groupOrdersIntoSessions(orders);
    expect(sessions).toHaveLength(3);

    // Newest first: Session 3 (Nov 24 23:00 ~ Nov 25 02:06, 45 orders), Session 2 (Nov 24 20:11, 3 orders), Session 1 (Nov 23 23:24, 21 orders)
    expect(sessions[0].orderCount).toBe(45);
    expect(sessions[0].positionCount).toBe(27);
    expect(sessions[0].densityTag).toBe("密集");
    expect(sessions[0].symbols).toEqual(["MES", "MNQ"]);

    expect(sessions[1].orderCount).toBe(3);
    expect(sessions[1].positionCount).toBe(1);
    expect(sessions[1].densityTag).toBe("零散");
    expect(sessions[1].rows[0].isPositionStart).toBe(true);
    expect(sessions[1].rows[0].isMultiLeg).toBe(true);
    expect(sessions[1].rows[0].positionLegCount).toBe(3);
    expect(sessions[1].rows[1].isPositionStart).toBe(false);

    expect(sessions[2].orderCount).toBe(21);
    expect(sessions[2].positionCount).toBe(12);
  });

  it("treats |profit| < $5 as breakeven in win-rate summaries while keeping full netProfit", () => {
    const sampleTrades = [
      draft({ tradeNumber: "1", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-26T20:00:00", exitTime: "2026-11-26T20:01:00", profit: 4.99 }),
      draft({ tradeNumber: "2", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-26T20:02:00", exitTime: "2026-11-26T20:03:00", profit: -4.99 }),
      draft({ tradeNumber: "3", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-26T20:04:00", exitTime: "2026-11-26T20:05:00", profit: -1.88 }),
      draft({ tradeNumber: "4", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-26T20:06:00", exitTime: "2026-11-26T20:07:00", profit: 0 }),
      draft({ tradeNumber: "5", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-26T20:08:00", exitTime: "2026-11-26T20:09:00", profit: 2.5 }),
      draft({ tradeNumber: "6", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-26T20:10:00", exitTime: "2026-11-26T20:11:00", profit: 5 }),
      draft({ tradeNumber: "7", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-26T20:12:00", exitTime: "2026-11-26T20:13:00", profit: -5 }),
      draft({ tradeNumber: "8", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-26T20:14:00", exitTime: "2026-11-26T20:15:00", profit: 25 }),
      draft({ tradeNumber: "9", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-26T20:16:00", exitTime: "2026-11-26T20:17:00", profit: null }),
    ];

    const summary = summarizeWinRate(sampleTrades);
    expect(summary).toEqual({ winCount: 2, lossCount: 1, breakevenCount: 5, winRate: 67 });

    const [session] = groupOrdersIntoSessions(sampleTrades);
    expect(session.winCount).toBe(2);
    expect(session.lossCount).toBe(1);
    expect(session.breakevenCount).toBe(5);
    expect(session.winRate).toBe(67);
    expect(session.netProfit).toBe(25.62);

    const allFlat = summarizeWinRate([{ profit: 2 }, { profit: -3.5 }, { profit: 0 }]);
    expect(allFlat).toEqual({ winCount: 0, lossCount: 0, breakevenCount: 3, winRate: null });
  });

  it("sorts orders globally by profit_desc and loss_desc with null profits last and position leg metadata", () => {
    const trades = [
      draft({ tradeNumber: "1", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-24T20:00:00", exitTime: "2026-11-24T20:05:00", profit: 40, positionId: "pos-win" }),
      draft({ tradeNumber: "2", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-24T20:01:00", exitTime: "2026-11-24T20:08:00", profit: 140, positionId: "pos-win" }),
      draft({ tradeNumber: "3", account: "A", symbol: "MNQ 12-26", side: "short", entryTime: "2026-11-25T21:00:00", exitTime: "2026-11-25T21:10:00", profit: -296, positionId: "pos-big-loss" }),
      draft({ tradeNumber: "4", account: "A", symbol: "MNQ 12-26", side: "short", entryTime: "2026-11-26T22:00:00", exitTime: "2026-11-26T22:02:00", profit: 40, positionId: "pos-tie" }),
      draft({ tradeNumber: "5", account: "A", symbol: "MES 12-26", side: "long", entryTime: "2026-11-26T23:00:00", exitTime: "2026-11-26T23:05:00", profit: null, positionId: "pos-null" }),
    ];

    const profitSorted = sortOrdersByPnl(trades, "profit_desc");
    expect(profitSorted.map((r) => r.order.tradeNumber)).toEqual(["2", "4", "1", "3", "5"]);
    expect(profitSorted[0]).toMatchObject({
      isPositionStart: true,
      isMultiLeg: true,
      positionLegIndex: 2,
      positionLegCount: 2,
      positionProfit: 180,
    });
    expect(profitSorted[2]).toMatchObject({
      isMultiLeg: true,
      positionLegIndex: 1,
      positionLegCount: 2,
      positionProfit: 180,
    });

    const lossSorted = sortOrdersByPnl(trades, "loss_desc");
    expect(lossSorted.map((r) => r.order.tradeNumber)).toEqual(["3", "4", "1", "2", "5"]);
  });
});

describe("review archive persistence and migration", () => {
  it("persists reviewed state across updates, re-imports, and reopening", () => {
    const db = openDatabase(":memory:");
    const [first, second] = buildOrders(fs.readFileSync(SAMPLE));
    expect(first.reviewed).toBe(false);
    commitOrderImport(db, [first, second]);

    const confirmed = updateOrder(db, first.id, { reviewed: true, description: "进场果断" });
    expect(confirmed?.reviewed).toBe(true);
    expect(confirmed?.description).toBe("进场果断");

    importOrders(db, [{ ...first, reviewed: false }, second]);
    const modifiedBatch = [{ ...first, reviewed: false, profit: (first.profit ?? 0) + 1 }, second];
    const preview = planOrderImport(listOrders(db), modifiedBatch);
    commitOrderImport(db, modifiedBatch, {
      blockDecisions: { [preview.blocks[0].blockId]: { importNew: true, conflictAction: "overwrite_all" } },
    });

    const afterImport = listOrders(db).find((order) => order.id === first.id)!;
    expect(afterImport.reviewed).toBe(true);
    expect(afterImport.description).toBe("进场果断");

    const reopened = updateOrder(db, first.id, { reviewed: false });
    expect(reopened?.reviewed).toBe(false);
  });

  it("migrates legacy orders tables without reviewed column", () => {
    const tmpDir = fs.mkdtempSync("/tmp/journal-reviewed-");
    const dbPath = path.join(tmpDir, "legacy.db");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE orders (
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
      );
      INSERT INTO orders (
        id, trade_number, symbol, account, side, entry_price, exit_price,
        entry_time, exit_time, profit, role, trade_style, position_id, updated_at
      ) VALUES (
        'A::1::MES 12-26', '1', 'MES 12-26', 'A', 'long', 7200, 7205,
        '2026-11-24T21:00:00', '2026-11-24T21:10:00', 25, 'open', 'scalp', 'pos:1', '2026-11-24T21:10:00Z'
      );
    `);
    legacy.close();

    const migrated = openDatabase(dbPath);
    const stored = listOrders(migrated);
    expect(stored).toHaveLength(1);
    expect(stored[0].reviewed).toBe(false);
    expect(stored[0].background).toBe("");
    migrated.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persists background field across updates and re-imports, and inserts background column before description on migration", () => {
    const tmpDir = fs.mkdtempSync("/tmp/journal-bg-");
    const dbPath = path.join(tmpDir, "legacy-bg.db");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE orders (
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
        reviewed INTEGER NOT NULL DEFAULT 0,
        position_id TEXT NOT NULL,
        linked_order_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings (key, value) VALUES ('visible_columns', '["role","profit","description","improvement"]');
      INSERT INTO orders (
        id, trade_number, symbol, account, side, entry_price, exit_price,
        entry_time, exit_time, profit, role, trade_style, reviewed, position_id, updated_at
      ) VALUES (
        'A::1::MES 12-26', '1', 'MES 12-26', 'A', 'long', 7200, 7205,
        '2026-11-24T21:00:00', '2026-11-24T21:10:00', 25, 'open', 'scalp', 0, 'pos:1', '2026-11-24T21:10:00Z'
      );
    `);
    legacy.close();

    const db = openDatabase(dbPath);
    expect(getVisibleColumns(db)).toEqual(["role", "trendAlignment", "profit", "background", "description", "improvement"]);
    const updated = updateOrder(db, "A::1::MES 12-26", { background: "早盘顺势多头通道" });
    expect(updated?.background).toBe("早盘顺势多头通道");

    importOrders(db, [{ ...updated!, background: "应丢弃" }]);
    const afterImport = listOrders(db)[0];
    expect(afterImport.background).toBe("早盘顺势多头通道");
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

describe("dictionary groups, slash commands, and customFields storage", () => {
  it("seeds Price Action dictionaries (market_phase, entry_setup, failure_reason) and supports group & item CRUD", () => {
    const db = openDatabase(":memory:");
    const seeded = listDictGroups(db);
    expect(seeded.map((g) => g.id)).toEqual(["market_phase", "entry_setup", "failure_reason"]);
    expect(seeded[0].trigger).toBe("阶段");
    expect(seeded[0].multiSelect).toBe(true);
    expect(seeded[1].trigger).toBe("形态");
    expect(seeded[2].trigger).toBe("失败原因");
    expect(seeded[2].items.some((it) => it.label === "死于扛单 / 未带止损")).toBe(true);

    const createdGroup = createDictGroup(db, { name: "持仓心态", trigger: "/心态", multiSelect: false });
    expect(createdGroup.trigger).toBe("心态");
    expect(createdGroup.multiSelect).toBe(false);

    const addedItem = createDictItem(db, createdGroup.id, "耐心持仓等待目标位")!;
    expect(addedItem.label).toBe("耐心持仓等待目标位");
    const renamedItem = updateDictItem(db, addedItem.id, { label: "分批止盈留底仓" })!;
    expect(renamedItem.label).toBe("分批止盈留底仓");

    const renamedGroup = updateDictGroup(db, createdGroup.id, { trigger: "执行", showAsColumn: false })!;
    expect(renamedGroup.trigger).toBe("执行");
    expect(renamedGroup.showAsColumn).toBe(false);

    expect(deleteDictItem(db, addedItem.id)).toBe(true);
    expect(deleteDictGroup(db, createdGroup.id)).toBe(true);
    expect(listDictGroups(db)).toHaveLength(3);
  });

  it("idempotently upgrades v1 failure_reason dictionaries without duplicating or overwriting user deletions", () => {
    const tmpDir = fs.mkdtempSync("/tmp/journal-dict-v2-");
    const dbPath = path.join(tmpDir, "v1-dict.db");
    const v1 = new DatabaseSync(dbPath);
    v1.exec(`
      CREATE TABLE orders (
        id TEXT PRIMARY KEY, trade_number TEXT NOT NULL, symbol TEXT NOT NULL, account TEXT NOT NULL,
        strategy TEXT NOT NULL DEFAULT '', side TEXT NOT NULL, quantity REAL, entry_price REAL, exit_price REAL,
        entry_time TEXT NOT NULL, exit_time TEXT NOT NULL, entry_name TEXT NOT NULL DEFAULT '', exit_name TEXT NOT NULL DEFAULT '',
        profit REAL, cumulative_net REAL, commission REAL, clearing_fee REAL, exchange_fee REAL, ip_fee REAL, nfa_fee REAL,
        mae REAL, mfe REAL, etd REAL, bars REAL, background TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '', improvement TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL, trade_style TEXT NOT NULL DEFAULT 'scalp', reviewed INTEGER NOT NULL DEFAULT 0,
        custom_fields TEXT NOT NULL DEFAULT '{}', position_id TEXT NOT NULL, linked_order_id TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE dict_groups (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, trigger TEXT NOT NULL UNIQUE,
        multi_select INTEGER NOT NULL DEFAULT 1, show_as_column INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
      );
      CREATE TABLE dict_items (
        id TEXT PRIMARY KEY, group_id TEXT NOT NULL, label TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
      );
      INSERT INTO settings (key, value) VALUES ('dict_seeded_v1', '1');
      INSERT INTO dict_groups VALUES ('failure_reason', '失败原因', '失败原因', 1, 1, 0, '2026-11-26T00:00:00Z');
      INSERT INTO dict_items VALUES ('u1', 'failure_reason', '逆势交易', 0, '2026-11-26T00:00:00Z');
      INSERT INTO dict_items VALUES ('u2', 'failure_reason', '自定义错误词条', 1, '2026-11-26T00:00:00Z');
    `);
    v1.close();

    const upgraded = openDatabase(dbPath);
    const groups = listDictGroups(upgraded);
    expect(groups.map((g) => g.id)).toEqual(["market_phase", "entry_setup", "failure_reason"]);
    const failureLabels = groups[2].items.map((it) => it.label);
    expect(failureLabels.filter((l) => l === "逆势交易")).toHaveLength(1);
    expect(failureLabels).toContain("自定义错误词条");
    expect(failureLabels).toContain("死于扛单 / 未带止损");

    // User deletes market_phase; reopening must keep it deleted
    expect(deleteDictGroup(upgraded, "market_phase")).toBe(true);
    upgraded.close();

    const reopened = openDatabase(dbPath);
    expect(listDictGroups(reopened).map((g) => g.id)).toEqual(["entry_setup", "failure_reason"]);
    reopened.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persists customFields separately and preserves them across re-imports and legacy migrations", () => {
    const tmpDir = fs.mkdtempSync("/tmp/journal-custom-");
    const dbPath = path.join(tmpDir, "legacy-custom.db");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE orders (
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
        reviewed INTEGER NOT NULL DEFAULT 0,
        position_id TEXT NOT NULL,
        linked_order_id TEXT,
        updated_at TEXT NOT NULL
      );
      INSERT INTO orders (
        id, trade_number, symbol, account, side, entry_price, exit_price,
        entry_time, exit_time, profit, role, trade_style, reviewed, position_id, updated_at
      ) VALUES (
        'A::1::MES 12-26', '1', 'MES 12-26', 'A', 'long', 7200, 7205,
        '2026-11-24T21:00:00', '2026-11-24T21:10:00', -25, 'open', 'scalp', 0, 'pos:1', '2026-11-24T21:10:00Z'
      );
    `);
    legacy.close();

    const db = openDatabase(dbPath);
    expect(listOrders(db)[0].customFields).toEqual({});

    const updated = updateOrder(db, "A::1::MES 12-26", {
      description: "逆势交易",
      customFields: { failure_reason: ["逆势交易", "止损设置不当"] },
    });
    expect(updated?.customFields).toEqual({ failure_reason: ["逆势交易", "止损设置不当"] });

    importOrders(db, [{ ...updated!, customFields: {} }]);
    expect(listOrders(db)[0].customFields).toEqual({ failure_reason: ["逆势交易", "止损设置不当"] });
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("detects slash commands and merges/removes structured custom fields accurately", () => {
    const groups = [
      {
        id: "failure_reason",
        name: "失败原因",
        trigger: "失败原因",
        multiSelect: true,
        showAsColumn: true,
        sortOrder: 0,
        items: [
          { id: "1", groupId: "failure_reason", label: "逆势交易", sortOrder: 0 },
          { id: "2", groupId: "failure_reason", label: "追高/追空", sortOrder: 1 },
        ],
      },
      {
        id: "setup_type",
        name: "入场形态",
        trigger: "形态",
        multiSelect: false,
        showAsColumn: true,
        sortOrder: 1,
        items: [
          { id: "3", groupId: "setup_type", label: "高2", sortOrder: 0 },
          { id: "4", groupId: "setup_type", label: "双底", sortOrder: 1 },
        ],
      },
    ];

    const rootMatch = detectSlashCommand("当时心态急 /", "当时心态急 /".length, groups)!;
    expect(rootMatch.mode).toBe("groups");
    expect(rootMatch.groups).toHaveLength(2);

    const exactGroupMatch = detectSlashCommand("入场问题 /失败原因", "入场问题 /失败原因".length, groups)!;
    expect(exactGroupMatch.mode).toBe("items");
    expect(exactGroupMatch.activeGroup?.id).toBe("failure_reason");
    expect(exactGroupMatch.items).toHaveLength(2);

    const filteredItemsMatch = detectSlashCommand("／失败原因 逆势", "／失败原因 逆势".length, groups)!;
    expect(filteredItemsMatch.mode).toBe("items");
    expect(filteredItemsMatch.items.map((i) => i.label)).toEqual(["逆势交易"]);

    expect(detectSlashCommand("参考 http://example.com/path", "参考 http://example.com/path".length, groups)).toBeNull();

    const applied = applySlashSelection("入场问题 /失败原因 逆势 后果不好", 5, 13, "逆势交易");
    expect(applied.nextText).toBe("入场问题 逆势交易 后果不好");

    let custom = mergeCustomFieldValue({}, groups[0], "逆势交易");
    custom = mergeCustomFieldValue(custom, groups[0], "追高/追空");
    custom = mergeCustomFieldValue(custom, groups[0], "逆势交易");
    expect(custom.failure_reason).toEqual(["逆势交易", "追高/追空"]);

    custom = mergeCustomFieldValue(custom, groups[1], "高2");
    custom = mergeCustomFieldValue(custom, groups[1], "双底");
    expect(custom.setup_type).toEqual(["双底"]);

    custom = removeCustomFieldValue(custom, "setup_type", "双底");
    expect(custom.setup_type).toBeUndefined();

    const toggled1 = toggleCustomFieldValue({}, groups[0], "逆势交易");
    expect(toggled1.added).toBe(true);
    const toggled2 = toggleCustomFieldValue(toggled1.next, groups[0], "追高/追空");
    expect(toggled2.added).toBe(true);
    expect(toggled2.next.failure_reason).toEqual(["逆势交易", "追高/追空"]);
    const toggled3 = toggleCustomFieldValue(toggled2.next, groups[0], "逆势交易");
    expect(toggled3.added).toBe(false);
    expect(toggled3.next.failure_reason).toEqual(["追高/追空"]);
  });

  it("persists trendAlignment across re-imports and inserts trendAlignment column after tradeStyle on migration", () => {
    const tmpDir = fs.mkdtempSync("/tmp/journal-trend-");
    const dbPath = path.join(tmpDir, "legacy-trend.db");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE orders (
        id TEXT PRIMARY KEY, trade_number TEXT NOT NULL, symbol TEXT NOT NULL, account TEXT NOT NULL,
        strategy TEXT NOT NULL DEFAULT '', side TEXT NOT NULL, quantity REAL, entry_price REAL, exit_price REAL,
        entry_time TEXT NOT NULL, exit_time TEXT NOT NULL, entry_name TEXT NOT NULL DEFAULT '', exit_name TEXT NOT NULL DEFAULT '',
        profit REAL, cumulative_net REAL, commission REAL, clearing_fee REAL, exchange_fee REAL, ip_fee REAL, nfa_fee REAL,
        mae REAL, mfe REAL, etd REAL, bars REAL, background TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '', improvement TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL, trade_style TEXT NOT NULL DEFAULT 'scalp', reviewed INTEGER NOT NULL DEFAULT 0,
        custom_fields TEXT NOT NULL DEFAULT '{}', position_id TEXT NOT NULL, linked_order_id TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO settings (key, value) VALUES ('visible_columns', '["role","tradeStyle","profit","description"]');
      INSERT INTO orders (
        id, trade_number, symbol, account, side, entry_price, exit_price,
        entry_time, exit_time, profit, role, trade_style, reviewed, position_id, updated_at
      ) VALUES (
        'A::1::MES 12-26', '1', 'MES 12-26', 'A', 'long', 7200, 7205,
        '2026-11-24T21:00:00', '2026-11-24T21:10:00', 25, 'open', 'scalp', 0, 'pos:1', '2026-11-24T21:10:00Z'
      );
    `);
    legacy.close();

    const db = openDatabase(dbPath);
    expect(getVisibleColumns(db)).toEqual(["role", "tradeStyle", "trendAlignment", "profit", "description"]);
    expect(listOrders(db)[0].trendAlignment).toBeNull();

    const updated = updateOrder(db, "A::1::MES 12-26", { trendAlignment: "with_trend" });
    expect(updated?.trendAlignment).toBe("with_trend");

    importOrders(db, [{ ...updated!, trendAlignment: null }]);
    expect(listOrders(db)[0].trendAlignment).toBe("with_trend");
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persists reviewGrade & screenshots, supports position sync and batch breakeven skip", () => {
    const db = openDatabase(":memory:");
    const trades = [
      draft({
        tradeNumber: "1",
        account: "A",
        symbol: "MES 12-26",
        side: "long",
        entryTime: "2026-11-24T20:00:00",
        exitTime: "2026-11-24T20:05:00",
        profit: 45,
        positionId: "pos:multi",
      }),
      draft({
        tradeNumber: "2",
        account: "A",
        symbol: "MES 12-26",
        side: "long",
        entryTime: "2026-11-24T20:02:00",
        exitTime: "2026-11-24T20:07:00",
        profit: 65,
        positionId: "pos:multi",
        role: "add",
      }),
      draft({
        tradeNumber: "3",
        account: "A",
        symbol: "MES 12-26",
        side: "short",
        entryTime: "2026-11-24T21:00:00",
        exitTime: "2026-11-24T21:01:00",
        profit: -1.88,
        positionId: "pos:be",
      }),
      draft({
        tradeNumber: "4",
        account: "A",
        symbol: "MES 12-26",
        side: "short",
        entryTime: "2026-11-24T21:10:00",
        exitTime: "2026-11-24T21:15:00",
        profit: -120,
        positionId: "pos:loss",
      }),
    ];
    importOrders(db, trades);

    const synced = updatePositionOrders(db, "pos:multi", {
      trendAlignment: "with_trend",
      reviewGrade: "a_plus",
      screenshots: ["shot_1.png"],
      description: "强趋势回调高2加仓",
      reviewed: true,
    });
    expect(synced).toHaveLength(2);
    expect(synced.every((o) => o.reviewGrade === "a_plus" && o.reviewed)).toBe(true);
    expect(synced[1].screenshots).toEqual(["shot_1.png"]);

    // Re-importing raw rows preserves reviewGrade and screenshots
    importOrders(db, trades);
    const reloaded = listOrders(db);
    expect(reloaded[0].reviewGrade).toBe("a_plus");
    expect(reloaded[0].screenshots).toEqual(["shot_1.png"]);

    // batchSkipBreakevenOrders only archives |profit| < $5
    const skipped = batchSkipBreakevenOrders(db, ["A::3::MES 12-26", "A::4::MES 12-26"]);
    expect(skipped.map((o) => o.tradeNumber)).toEqual(["3"]);
    expect(skipped[0].reviewed).toBe(true);
    expect(skipped[0].reviewGrade).toBe("skip_be");

    const lossOrder = listOrders(db).find((o) => o.tradeNumber === "4")!;
    expect(lossOrder.reviewed).toBe(false);
    db.close();
  });
});
