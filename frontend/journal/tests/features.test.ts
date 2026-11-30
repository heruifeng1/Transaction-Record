import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { computeJournalAnalytics } from "../lib/analytics";
import { analyzeOrderEfficiency } from "../lib/efficiency";
import { groupOrdersByPosition } from "../lib/groupSessions";
import { resolveScreenshotPath, saveOrderScreenshot } from "../lib/screenshots";
import { defaultOrderSourceFields, type DictGroup, type Order } from "../lib/types";
import { generateWeeklyReportMarkdown, listAvailableWeeks } from "../lib/weeklyReport";

function makeOrder(partial: Partial<Order> & { tradeNumber: string }): Order {
  const account = partial.account ?? "Sim101";
  const symbol = partial.symbol ?? "MES 12-26";
  return {
    id: `${account}::${partial.tradeNumber}::${symbol}`,
    symbol,
    account,
    strategy: "",
    side: "long",
    quantity: 1,
    entryPrice: 7000,
    exitPrice: 7010,
    entryTime: "2026-11-24T22:00:00",
    exitTime: "2026-11-24T22:05:00",
    entryName: "",
    exitName: "",
    profit: 50,
    cumulativeNet: 50,
    commission: 0.78,
    clearingFee: 0,
    exchangeFee: 0,
    ipFee: 0,
    nfaFee: 0,
    mae: 10,
    mfe: 60,
    etd: 10,
    bars: 5,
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

const SAMPLE_DICTS: DictGroup[] = [
  {
    id: "market_phase",
    name: "市场阶段",
    trigger: "阶段",
    multiSelect: true,
    showAsColumn: true,
    sortOrder: 0,
    items: [],
  },
  {
    id: "entry_setup",
    name: "入场形态",
    trigger: "形态",
    multiSelect: true,
    showAsColumn: true,
    sortOrder: 1,
    items: [],
  },
  {
    id: "failure_reason",
    name: "失败原因",
    trigger: "失败原因",
    multiSelect: true,
    showAsColumn: true,
    sortOrder: 2,
    items: [],
  },
];

describe("MAE/MFE order efficiency analysis", () => {
  it("flags held-through-loss, profit giveback, clean execution, and NT mfe===mae guard", () => {
    const heldThrough = analyzeOrderEfficiency(
      makeOrder({ tradeNumber: "1", profit: 10, mae: 65, mfe: 20 }),
    );
    expect(heldThrough.alerts.map((a) => a.label)).toContain("扛单翻红");

    const giveback = analyzeOrderEfficiency(
      makeOrder({ tradeNumber: "2", profit: 20, mae: 5, mfe: 80 }),
    );
    expect(giveback.capturePct).toBe(25);
    expect(giveback.alerts.map((a) => a.label)).toContain("利润回吐");

    const clean = analyzeOrderEfficiency(
      makeOrder({ tradeNumber: "3", profit: 90, mae: 12, mfe: 100 }),
    );
    expect(clean.capturePct).toBe(90);
    expect(clean.alerts.map((a) => a.label)).toContain("执行干净");

    // NinjaTrader replay quirk: pure loser has mfe === mae
    const replayLoser = analyzeOrderEfficiency(
      makeOrder({ tradeNumber: "4", profit: -191.38, mae: 189.5, mfe: 189.5 }),
    );
    expect(replayLoser.alerts.map((a) => a.label)).toContain("重度浮亏");
    expect(replayLoser.alerts.map((a) => a.label)).not.toContain("浮盈转亏");
  });
});

describe("position grouping view", () => {
  it("merges multi-leg positions, calculates weighted prices, and sorts by totalProfit", () => {
    const orders = [
      makeOrder({
        tradeNumber: "10",
        positionId: "pos:A",
        role: "open",
        quantity: 1,
        entryPrice: 7000,
        exitPrice: 7020,
        entryTime: "2026-11-24T22:00:00",
        exitTime: "2026-11-24T22:06:00",
        profit: 100,
        customFields: { entry_setup: ["高2"] },
        screenshots: ["a.png"],
      }),
      makeOrder({
        tradeNumber: "11",
        positionId: "pos:A",
        role: "add",
        quantity: 2,
        entryPrice: 7006,
        exitPrice: 7020,
        entryTime: "2026-11-24T22:02:00",
        exitTime: "2026-11-24T22:08:00",
        profit: 140,
        tradeStyle: "swing",
        customFields: { entry_setup: ["突破回踩"] },
      }),
      makeOrder({
        tradeNumber: "12",
        positionId: "pos:B",
        entryTime: "2026-11-24T23:00:00",
        exitTime: "2026-11-24T23:04:00",
        profit: -220,
        trendAlignment: "counter_trend",
        reviewGrade: "red_flag",
      }),
    ];

    const byProfit = groupOrdersByPosition(orders, "profit_desc");
    expect(byProfit).toHaveLength(2);
    expect(byProfit[0].positionId).toBe("pos:A");
    expect(byProfit[0].legCount).toBe(2);
    expect(byProfit[0].totalQuantity).toBe(3);
    expect(byProfit[0].totalProfit).toBe(240);
    expect(byProfit[0].avgEntryPrice).toBe(7004);
    expect(byProfit[0].tradeStyle).toBe("swing");
    expect(byProfit[0].customFields.entry_setup).toEqual(["高2", "突破回踩"]);
    expect(byProfit[0].screenshots).toEqual(["a.png"]);

    const byLoss = groupOrdersByPosition(orders, "loss_desc");
    expect(byLoss[0].positionId).toBe("pos:B");
  });
});

describe("analytics & weekly report generation", () => {
  it("computes analytics with deduplicated recoverable failure loss and builds markdown report", () => {
    const orders = [
      makeOrder({
        tradeNumber: "1",
        entryTime: "2026-11-24T22:10:00",
        exitTime: "2026-11-24T22:20:00",
        profit: 150,
        mae: 15,
        mfe: 170,
        trendAlignment: "with_trend",
        tradeStyle: "swing",
        reviewGrade: "a_plus",
        customFields: { entry_setup: ["突破回踩"], market_phase: ["强多头趋势"] },
        background: "5m 强突破回踩",
        description: "信号K强阳收线跟进",
      }),
      makeOrder({
        tradeNumber: "2",
        entryTime: "2026-11-25T23:05:00",
        exitTime: "2026-11-25T23:12:00",
        profit: -200,
        mae: 195,
        mfe: 10,
        trendAlignment: "counter_trend",
        reviewGrade: "red_flag",
        // Same losing order has TWO failure tags; recoverableLoss must not double-count -200 as -400
        customFields: { failure_reason: ["逆势交易", "死于扛单 / 未带止损"] },
        improvement: "不再逆强趋势接飞刀",
      }),
    ];

    const analytics = computeJournalAnalytics(orders, SAMPLE_DICTS);
    expect(analytics.summary.netProfit).toBe(-50);
    expect(analytics.summary.profitFactor).toBe(0.75);
    expect(analytics.summary.aPlusCount).toBe(1);
    expect(analytics.summary.redFlagCount).toBe(1);
    expect(analytics.topBleedingFailures?.uniqueOrderCount).toBe(1);
    expect(analytics.topBleedingFailures?.recoverableLoss).toBe(200);
    expect(analytics.equityCurve.map((p) => p.cumulative)).toEqual([150, -50]);

    const weeks = listAvailableWeeks(orders);
    expect(weeks).toHaveLength(1);
    expect(weeks[0].from).toBe("2026-11-23");

    const report = generateWeeklyReportMarkdown(orders, SAMPLE_DICTS);
    expect(report.markdown).toContain("## 三、赚钱引擎（入场形态排行）");
    expect(report.markdown).toContain("## 四、失血黑洞（主要失败原因）");
    expect(report.markdown).toContain("+$200.00");
    expect(report.markdown).toContain("严禁触犯「**逆势交易**」");
  });
});

describe("screenshots security & persistence", () => {
  it("saves valid PNG dataUrl and rejects path traversal filenames", () => {
    const tmpDir = fs.mkdtempSync("/tmp/journal-shots-");
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const saved = saveOrderScreenshot("Sim101::1::MES 12-26", `data:image/png;base64,${pngBase64}`, tmpDir);
    expect(saved.filename.endsWith(".png")).toBe(true);
    expect(resolveScreenshotPath(saved.filename, tmpDir)).toBe(saved.fullPath);
    expect(resolveScreenshotPath("../etc/passwd", tmpDir)).toBeNull();
    expect(resolveScreenshotPath("sub/file.png", tmpDir)).toBeNull();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
