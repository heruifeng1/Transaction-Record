import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { commitOrderImport, importOrders, listOrders, openDatabase } from "../lib/db";
import { planOrderImport } from "../lib/importDiff";
import { linkPositions } from "../lib/linkPositions";
import { mergeSplitFills } from "../lib/mergeSplitFills";
import { buildOrders } from "../lib/orders";
import { defaultOrderSourceFields, orderId, type Order } from "../lib/types";

const NINJA_SPLIT_CSV = `交易编号,品种,帐户,策略,市场仓位,数量,入场价格,出场价格,入场时间,出场时间,入场名称,出场名称,盈利,累计净利润,佣金,清算费,交易所费,IP 费,NFA 费,MAE,MFE,ETD,以 K 线的数量计算
75,MNQ 12-26,LFE05079295290004,,多头,4,26076.5,26063.75,2026-12-11 22:23:34,2026-12-11 22:25:01,,,$-106.00,$1460.95,$4.00,$0.00,$0.00,$0.00,$0.00,$102.00,$102.00,$208.00,0
76,MNQ 12-26,LFE05079295290004,,多头,1,26076.25,26063.75,2026-12-11 22:23:34,2026-12-11 22:25:01,,,$-26.00,$1434.95,$1.00,$0.00,$0.00,$0.00,$0.00,$25.00,$25.00,$51.00,0
77,MNQ 12-26,LFE05079295290004,,空头,1,26066.25,26076.75,2026-12-11 22:25:03,2026-12-11 22:25:48,,,$-22.00,$1412.95,$1.00,$0.00,$0.00,$0.00,$0.00,$21.00,$21.00,$43.00,0
78,MNQ 12-26,LFE05079295290004,,空头,2,26066.5,26076.75,2026-12-11 22:25:03,2026-12-11 22:25:48,,,$-43.00,$1369.95,$2.00,$0.00,$0.00,$0.00,$0.00,$41.00,$41.00,$84.00,0
79,MNQ 12-26,LFE05079295290004,,空头,2,26066.75,26076.75,2026-12-11 22:25:03,2026-12-11 22:25:48,,,$-42.00,$1327.95,$2.00,$0.00,$0.00,$0.00,$0.00,$40.00,$40.00,$82.00,0
80,MNQ 12-26,LFE05079295290004,,空头,1,26066.5,26076.75,2026-12-11 22:25:04,2026-12-11 22:25:48,,,$-21.50,$1306.45,$1.00,$0.00,$0.00,$0.00,$0.00,$20.50,$20.50,$42.00,0
81,MNQ 12-26,LFE05079295290004,,空头,4,26066.75,26076.75,2026-12-11 22:25:04,2026-12-11 22:25:48,,,$-84.00,$1222.45,$4.00,$0.00,$0.00,$0.00,$0.00,$80.00,$80.00,$164.00,0
82,MNQ 12-26,LFE05079295290004,,空头,1,26066.5,26076.75,2026-12-11 22:25:04,2026-12-11 22:25:48,,,$-21.50,$1200.95,$1.00,$0.00,$0.00,$0.00,$0.00,$20.50,$20.50,$42.00,0
83,MNQ 12-26,LFE05079295290004,,空头,4,26066.75,26076.75,2026-12-11 22:25:04,2026-12-11 22:25:48,,,$-84.00,$1116.95,$4.00,$0.00,$0.00,$0.00,$0.00,$80.00,$80.00,$164.00,0
84,MNQ 12-26,LFE05079295290004,,空头,3,26066.75,26076.5,2026-12-11 22:25:04,2026-12-11 22:25:48,,,$-61.50,$1055.45,$3.00,$0.00,$0.00,$0.00,$0.00,$58.50,$57.00,$118.50,0
85,MNQ 12-26,LFE05079295290004,,空头,1,26066.75,26076.25,2026-12-11 22:25:04,2026-12-11 22:25:48,,,$-20.00,$1035.45,$1.00,$0.00,$0.00,$0.00,$0.00,$19.50,$19.00,$39.00,0
86,MNQ 12-26,LFE05079295290004,,空头,1,26067,26076.25,2026-12-11 22:25:04,2026-12-11 22:25:48,,,$-19.50,$1015.95,$1.00,$0.00,$0.00,$0.00,$0.00,$18.50,$18.50,$38.00,0`;

function draft(partial: Partial<Order>): Order {
  const account = partial.account ?? "ACC1";
  const tradeNumber = partial.tradeNumber ?? "1";
  const symbol = partial.symbol ?? "MNQ 12-26";
  return {
    id: orderId(account, tradeNumber, symbol),
    tradeNumber,
    symbol,
    account,
    strategy: "",
    side: "long",
    quantity: 1,
    entryPrice: 26000,
    exitPrice: 26010,
    entryTime: "2026-12-11T22:00:00",
    exitTime: "2026-12-11T22:05:00",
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

describe("mergeSplitFills", () => {
  it("merges NinjaTrader split fills (#75-#76 and #77-#86) and preserves reverse linking", () => {
    const orders = buildOrders(Buffer.from(NINJA_SPLIT_CSV, "utf8"));
    expect(orders).toHaveLength(2);

    const long75 = orders[0];
    const short77 = orders[1];

    expect(long75.tradeNumber).toBe("75");
    expect(long75.side).toBe("long");
    expect(long75.quantity).toBe(5);
    expect(long75.profit).toBe(-132);
    expect(long75.role).toBe("open");

    expect(short77.tradeNumber).toBe("77");
    expect(short77.side).toBe("short");
    expect(short77.quantity).toBe(20);
    expect(short77.entryPrice).toBe(26066.6875);
    expect(short77.exitPrice).toBe(26076.6625);
    expect(short77.profit).toBe(-419);
    expect(short77.commission).toBe(20);
    expect(short77.cumulativeNet).toBe(1015.95);
    expect(short77.entryTime).toBe("2026-12-11T22:25:03");
    expect(short77.exitTime).toBe("2026-12-11T22:25:48");
    expect(short77.role).toBe("reverse");
    expect(short77.linkedOrderId).toBe(long75.id);
  });

  it("merges same-second scale-out fills into a single open order with latest exitTime", () => {
    const linked = linkPositions(
      mergeSplitFills([
        draft({
          tradeNumber: "13",
          quantity: 1,
          entryPrice: 7257.75,
          exitPrice: 7261.5,
          entryTime: "2026-11-24T01:03:13",
          exitTime: "2026-11-24T01:03:59",
          profit: 15,
        }),
        draft({
          tradeNumber: "14",
          quantity: 2,
          entryPrice: 7257.75,
          exitPrice: 7262.25,
          entryTime: "2026-11-24T01:03:13",
          exitTime: "2026-11-24T01:04:07",
          profit: 35,
        }),
      ]),
    );

    expect(linked).toHaveLength(1);
    expect(linked[0].role).toBe("open");
    expect(linked[0].quantity).toBe(3);
    expect(linked[0].entryTime).toBe("2026-11-24T01:03:13");
    expect(linked[0].exitTime).toBe("2026-11-24T01:04:07");
    expect(linked[0].exitPrice).toBe(7262);
    expect(linked[0].profit).toBe(50);
  });

  it("keeps genuine adds >= 4s apart separate as role=add", () => {
    const linked = linkPositions(
      mergeSplitFills([
        draft({
          tradeNumber: "1",
          entryTime: "2026-12-11T22:00:00",
          exitTime: "2026-12-11T22:05:00",
        }),
        draft({
          tradeNumber: "2",
          entryTime: "2026-12-11T22:00:04",
          exitTime: "2026-12-11T22:05:00",
        }),
      ]),
    );

    expect(linked).toHaveLength(2);
    expect(linked[0].role).toBe("open");
    expect(linked[1].role).toBe("add");
    expect(linked[1].linkedOrderId).toBe(linked[0].id);
  });

  it("does not merge consecutive non-overlapping rapid scalps", () => {
    const linked = linkPositions(
      mergeSplitFills([
        draft({
          tradeNumber: "1",
          entryTime: "2026-12-11T10:00:00",
          exitTime: "2026-12-11T10:00:00",
        }),
        draft({
          tradeNumber: "2",
          entryTime: "2026-12-11T10:00:01",
          exitTime: "2026-12-11T10:00:05",
        }),
      ]),
    );

    expect(linked).toHaveLength(2);
    expect(linked[0].role).toBe("open");
    expect(linked[1].role).toBe("open");
  });

  it("treats re-importing the same CSV as duplicate without conflicts", () => {
    const db = openDatabase(":memory:");
    const incoming = buildOrders(Buffer.from(NINJA_SPLIT_CSV, "utf8"));
    const first = commitOrderImport(db, incoming);
    expect(first.inserted).toBe(2);

    const preview = planOrderImport(listOrders(db), incoming);
    expect(preview.summary.total).toBe(2);
    expect(preview.summary.duplicateCount).toBe(2);
    expect(preview.summary.conflictCount).toBe(0);
    expect(preview.summary.newCount).toBe(0);
  });

  it("migrates legacy split fills on openDatabase, keeps review_window_orders, and updates linked_order_id", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "split-fill-mig-"));
    const dbPath = path.join(tmpDir, "journal.db");
    try {
      const db1 = openDatabase(dbPath);
      const split1 = draft({
        tradeNumber: "10",
        account: "ACC_MIG",
        symbol: "MES 12-26",
        side: "long",
        quantity: 2,
        entryPrice: 7000,
        exitPrice: 7002,
        entryTime: "2026-12-11T21:00:00",
        exitTime: "2026-12-11T21:02:00",
        profit: 18,
        positionId: "pos:ACC_MIG::10::MES 12-26",
        role: "open",
      });
      const split2 = draft({
        tradeNumber: "11",
        account: "ACC_MIG",
        symbol: "MES 12-26",
        side: "long",
        quantity: 3,
        entryPrice: 7000.25,
        exitPrice: 7002,
        entryTime: "2026-12-11T21:00:01",
        exitTime: "2026-12-11T21:02:00",
        profit: 24,
        positionId: "pos:ACC_MIG::10::MES 12-26",
        role: "add",
        linkedOrderId: split1.id,
      });
      const rev12 = draft({
        tradeNumber: "12",
        account: "ACC_MIG",
        symbol: "MES 12-26",
        side: "short",
        quantity: 1,
        entryPrice: 7002,
        exitPrice: 6999,
        entryTime: "2026-12-11T21:02:05",
        exitTime: "2026-12-11T21:04:00",
        profit: 14,
        positionId: "pos:ACC_MIG::12::MES 12-26",
        role: "reverse",
        linkedOrderId: split2.id,
      });
      importOrders(db1, [split1, split2, rev12]);

      const now = new Date().toISOString();
      db1
        .prepare(
          "INSERT INTO review_windows (id, title, start_time, end_time, market_narrative, created_at, updated_at) VALUES (?, ?, ?, ?, '', ?, ?)",
        )
        .run("rw_test", "test", "2026-12-11T21:00:00", "2026-12-11T21:10:00", now, now);
      db1
        .prepare("INSERT INTO review_window_orders (window_id, order_id, mark) VALUES (?, ?, ?)")
        .run("rw_test", split2.id, "in_window");
      db1.prepare("DELETE FROM settings WHERE key = ?").run("split_fills_merged_v1");
      db1.close();

      const db2 = openDatabase(dbPath);
      const after = listOrders(db2);
      expect(after).toHaveLength(2);

      const kept = after.find((o) => o.tradeNumber === "10")!;
      const rev = after.find((o) => o.tradeNumber === "12")!;
      expect(kept.quantity).toBe(5);
      expect(kept.entryPrice).toBe(7000.15);
      expect(kept.profit).toBe(42);
      expect(kept.role).toBe("open");

      expect(rev.role).toBe("reverse");
      expect(rev.linkedOrderId).toBe(kept.id);

      const winLinks = db2
        .prepare("SELECT order_id, mark FROM review_window_orders WHERE window_id = ?")
        .all("rw_test") as { order_id: string; mark: string }[];
      expect(winLinks).toEqual([{ order_id: kept.id, mark: "in_window" }]);

      const flag = db2
        .prepare("SELECT value FROM settings WHERE key = ?")
        .get("split_fills_merged_v1") as { value: string } | undefined;
      expect(flag?.value).toBe("1");
      db2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
