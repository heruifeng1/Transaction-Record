import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyTradeStyle } from "../lib/classifyTradeStyle";
import { commitOrderImport, getVisibleColumns, importOrders, listOrders, openDatabase, setVisibleColumns, updateNotes, updateOrder } from "../lib/db";
import { groupOrdersIntoSessions } from "../lib/groupSessions";
import { planOrderImport } from "../lib/importDiff";
import { linkPositions } from "../lib/linkPositions";
import { parseMoney, parseNinjaGrid } from "../lib/parseNinja";
import { buildOrders } from "../lib/orders";
import type { Order } from "../lib/types";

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
    description: "",
    improvement: "",
    role: "open",
    tradeStyle: "scalp",
    positionId: "",
    linkedOrderId: null,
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
});
