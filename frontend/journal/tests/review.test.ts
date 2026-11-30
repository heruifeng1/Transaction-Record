import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { computeJournalAnalytics, filterOrdersForAnalytics } from "../lib/analytics";
import { inferBenchmarkAmounts } from "../lib/benchmark";
import {
  addReviewMistake,
  createBenchmarkOrder,
  createReviewWindow,
  importOrders,
  listOrders,
  listReviewWindows,
  openDatabase,
} from "../lib/db";
import { proficiencyFromCount } from "../lib/proficiency";
import { defaultOrderSourceFields, type DictGroup, type Order } from "../lib/types";

function liveOrder(partial: Partial<Order> & { tradeNumber: string; profit: number; entryPrice: number; exitPrice: number }): Order {
  const account = partial.account ?? "Sim101";
  const symbol = partial.symbol ?? "MES 12-26";
  return {
    id: `${account}::${partial.tradeNumber}::${symbol}`,
    symbol,
    account,
    strategy: "",
    side: "long",
    quantity: 1,
    entryTime: "2026-11-24T22:00:00",
    exitTime: "2026-11-24T22:05:00",
    entryName: "",
    exitName: "",
    cumulativeNet: partial.profit,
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
    trendAlignment: "with_trend",
    reviewed: true,
    reviewGrade: null,
    screenshots: [],
    customFields: {},
    positionId: `pos:${partial.tradeNumber}`,
    linkedOrderId: null,
    ...defaultOrderSourceFields(),
    ...partial,
  };
}

const EMPTY_DICTS: DictGroup[] = [];

describe("benchmark amount inference", () => {
  it("uses median dollar-per-point from same-root live orders", () => {
    const lives = [
      liveOrder({ tradeNumber: "1", profit: 50, entryPrice: 7000, exitPrice: 7010 }),
      liveOrder({ tradeNumber: "2", profit: 40, entryPrice: 7000, exitPrice: 7010 }),
      liveOrder({ tradeNumber: "3", profit: 60, entryPrice: 7000, exitPrice: 7010 }),
    ];
    const inferred = inferBenchmarkAmounts({
      symbol: "MES 03-27",
      side: "long",
      entryPrice: 7000,
      takeProfitPrice: 7020,
      stopPrice: 6990,
      liveOrders: lives,
    });
    expect(inferred.sampleCount).toBe(3);
    expect(inferred.pointValue).toBe(5);
    expect(inferred.takeProfitAmount).toBe(100);
    expect(inferred.stopAmount).toBe(50);
    expect(inferred.profitInferred).toBe(100);
  });

  it("leaves amounts empty when live samples are fewer than 3", () => {
    const lives = [
      liveOrder({ tradeNumber: "1", profit: 50, entryPrice: 7000, exitPrice: 7010 }),
      liveOrder({ tradeNumber: "2", profit: 40, entryPrice: 7000, exitPrice: 7010 }),
    ];
    const inferred = inferBenchmarkAmounts({
      symbol: "MES",
      side: "long",
      entryPrice: 7000,
      takeProfitPrice: 7020,
      stopPrice: 6990,
      liveOrders: lives,
    });
    expect(inferred.sampleCount).toBe(2);
    expect(inferred.takeProfitAmount).toBeNull();
    expect(inferred.profitInferred).toBeNull();
  });
});

describe("setup proficiency buckets", () => {
  it("maps 0/3/5 samples to white/gray/black", () => {
    expect(proficiencyFromCount(0)).toBe("white");
    expect(proficiencyFromCount(3)).toBe("gray");
    expect(proficiencyFromCount(4)).toBe("gray");
    expect(proficiencyFromCount(5)).toBe("black");
  });
});

describe("analytics excludes benchmark profit", () => {
  it("does not count inferred benchmark P&L in expectancy", () => {
    const orders = [
      liveOrder({ tradeNumber: "1", profit: 50, entryPrice: 7000, exitPrice: 7010 }),
      liveOrder({
        tradeNumber: "B1",
        profit: 999,
        profitInferred: 999,
        entryPrice: 7000,
        exitPrice: 7020,
        source: "benchmark",
        account: "benchmark",
      }),
    ];
    const filtered = filterOrdersForAnalytics(orders);
    expect(filtered).toHaveLength(1);
    const stats = computeJournalAnalytics(orders, EMPTY_DICTS);
    expect(stats.summary.totalOrders).toBe(1);
    expect(stats.summary.netProfit).toBe(50);
    expect(stats.summary.expectancy).toBe(50);
  });
});

describe("review windows", () => {
  it("links live orders, stores technical/psychology mistakes, and marks ideal benchmarks", () => {
    const tmpDir = fs.mkdtempSync("/tmp/journal-review-");
    const db = openDatabase(`${tmpDir}/journal.db`);
    const live = liveOrder({
      tradeNumber: "8",
      profit: 12,
      entryPrice: 5000,
      exitPrice: 5002,
      entryTime: "2026-11-30T10:00:00",
      exitTime: "2026-11-30T10:05:00",
    });
    importOrders(db, [live]);

    const window = createReviewWindow(db, {
      title: "夜盘密集",
      startTime: "2026-11-30T09:00:00",
      endTime: "2026-11-30T12:00:00",
      liveOrderIds: [live.id],
    });
    expect(window.orderLinks).toHaveLength(1);
    expect(window.orderLinks[0].mark).toBe("in_window");

    const tech = addReviewMistake(db, window.id, "technical", "没等信号K");
    const psy = addReviewMistake(db, window.id, "psychology", "连亏后追单");
    expect(tech?.kind).toBe("technical");
    expect(psy?.kind).toBe("psychology");

    const bench = createBenchmarkOrder(db, {
      symbol: "MES 12-26",
      side: "long",
      entryTime: "2026-11-30T10:12:00",
      entryPrice: 5001,
      takeProfitPrice: 5011,
      stopPrice: 4996,
      windowId: window.id,
      ideal: true,
    });
    expect(bench.source).toBe("benchmark");
    expect(bench.timeIsApproximate).toBe(true);
    expect(bench.profit).toBeNull();

    const summaries = listReviewWindows(db);
    expect(summaries[0].liveCount).toBe(1);
    expect(summaries[0].benchmarkCount).toBe(1);
    expect(summaries[0].idealCount).toBe(1);
    expect(summaries[0].technicalCount).toBe(1);
    expect(summaries[0].psychologyCount).toBe(1);

    const stored = listOrders(db);
    expect(stored.some((o) => o.source === "benchmark")).toBe(true);
    const stats = computeJournalAnalytics(stored, EMPTY_DICTS);
    expect(stats.summary.totalOrders).toBe(1);
    db.close();
  });
});
