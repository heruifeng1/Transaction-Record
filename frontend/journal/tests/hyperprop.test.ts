import { describe, expect, it } from "vitest";
import { groupOrdersByPosition, rootSymbol } from "../lib/groupSessions";
import { linkPositions } from "../lib/linkPositions";
import { buildOrders } from "../lib/orders";
import { parseNinjaGrid } from "../lib/parseNinja";
import { defaultOrderSourceFields, orderId, type Order } from "../lib/types";

const HYPERPROP_SAMPLE = `entry_time,exit_time,account,contract,side,quantity,entry_price,exit_price,duration,gross_pnl,fees,commission,net_pnl,pnl_ticks,entry_time_utc,exit_time_utc,journal_day_local
2026-12-12 02:44:22,2026-12-12 02:55:39,TL-17RR9R9DXX,MNQZ6,long,5,26465.45,26439.5,11m 17s,-259.50,6.20,2.50,-268.20,-103.80000000000291,2026-12-11T18:44:22.332Z,2026-12-11T18:55:39.768Z,2026-12-12
2026-12-12 02:43:13,2026-12-12 02:44:22,TL-17RR9R9DXX,MNQZ6,short,5,26448.15,26465.45,1m 8s,-173.00,6.20,2.50,-181.70,-69.19999999999709,2026-12-11T18:43:13.470Z,2026-12-11T18:44:22.329Z,2026-12-12
2026-12-12 02:42:29,2026-12-12 02:43:13,TL-17RR9R9DXX,MNQZ6,long,5,26460,26448.15,43s,-118.50,6.20,2.50,-127.20,-47.39999999999418,2026-12-11T18:42:29.672Z,2026-12-11T18:43:13.468Z,2026-12-12
2026-12-12 02:25:53,2026-12-12 02:42:19,TL-17RR9R9DXX,MNQZ6,long,5,26450.05,26450,16m 25s,-0.50,6.20,2.50,-9.20,-0.19999999999708962,2026-12-11T18:25:53.479Z,2026-12-11T18:42:19.130Z,2026-12-12
2026-12-12 02:17:22,2026-12-12 02:25:53,TL-17RR9R9DXX,MNQZ6,short,5,26432.7,26450.05,8m 31s,-173.50,6.20,2.50,-182.20,-69.39999999999418,2026-12-11T18:17:22.172Z,2026-12-11T18:25:53.477Z,2026-12-12
2026-12-12 01:50:33,2026-12-12 02:17:13,TL-17RR9R9DXX,MNQZ6,long,5,26457.65,26435.5,26m 40s,-221.50,6.20,2.50,-230.20,-88.60000000000582,2026-12-11T17:50:33.279Z,2026-12-11T18:17:13.864Z,2026-12-12`;

function draft(partial: Partial<Order>): Order {
  const account = partial.account ?? "ACC1";
  const tradeNumber = partial.tradeNumber ?? "1";
  const symbol = partial.symbol ?? "MNQZ6";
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
    entryTime: "2026-12-12T02:00:00",
    exitTime: "2026-12-12T02:05:00",
    entryName: "",
    exitName: "",
    profit: 0,
    cumulativeNet: 0,
    commission: 0,
    clearingFee: null,
    exchangeFee: 0,
    ipFee: null,
    nfaFee: null,
    mae: null,
    mfe: null,
    etd: null,
    bars: null,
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

describe("HyperProp CSV parser & smart reversal linking", () => {
  it("parses HyperProp CSV chronologically, computes cumulativeNet, and identifies reversals", () => {
    const raw = parseNinjaGrid(Buffer.from(HYPERPROP_SAMPLE, "utf8"));
    expect(raw).toHaveLength(6);
    expect(raw.map((o) => o.tradeNumber)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(raw[0].symbol).toBe("MNQZ6");
    expect(raw[0].profit).toBe(-230.2);
    expect(raw[0].exchangeFee).toBe(6.2);
    expect(raw[0].commission).toBe(2.5);
    expect(raw[5].cumulativeNet).toBe(-998.7);

    const orders = buildOrders(Buffer.from(HYPERPROP_SAMPLE, "utf8"));
    const byNum = new Map(orders.map((o) => [o.tradeNumber, o]));

    expect(byNum.get("1")?.role).toBe("open");
    expect(byNum.get("1")?.linkedOrderId).toBeNull();

    expect(byNum.get("2")?.role).toBe("reverse");
    expect(byNum.get("2")?.linkedOrderId).toBe(byNum.get("1")?.id);

    expect(byNum.get("3")?.role).toBe("reverse");
    expect(byNum.get("3")?.linkedOrderId).toBe(byNum.get("2")?.id);

    expect(byNum.get("4")?.role).toBe("open");
    expect(byNum.get("4")?.linkedOrderId).toBeNull();

    expect(byNum.get("5")?.role).toBe("reverse");
    expect(byNum.get("5")?.linkedOrderId).toBe(byNum.get("4")?.id);

    expect(byNum.get("6")?.role).toBe("reverse");
    expect(byNum.get("6")?.linkedOrderId).toBe(byNum.get("5")?.id);
  });

  it("detects reversals regardless of lot size and respects time/account/symbol/intervening boundaries", () => {
    const linked = linkPositions([
      // 5 lots -> 1 lot within 10s opposite side => reverse
      draft({
        tradeNumber: "1",
        side: "long",
        quantity: 5,
        entryTime: "2026-12-12T01:00:00",
        exitTime: "2026-12-12T01:05:00",
      }),
      draft({
        tradeNumber: "2",
        side: "short",
        quantity: 1,
        entryTime: "2026-12-12T01:05:10",
        exitTime: "2026-12-12T01:10:00",
      }),
      // Same-side add after the reversed order shares its positionId & links to #2
      draft({
        tradeNumber: "3",
        side: "short",
        quantity: 2,
        entryTime: "2026-12-12T01:07:00",
        exitTime: "2026-12-12T01:10:00",
      }),
      // >30s gap (45s) stays open
      draft({
        tradeNumber: "4",
        side: "long",
        quantity: 10,
        entryTime: "2026-12-12T01:10:45",
        exitTime: "2026-12-12T01:12:00",
      }),
      // Different account within 1s stays open
      draft({
        tradeNumber: "5",
        account: "ACC2",
        side: "short",
        quantity: 10,
        entryTime: "2026-12-12T01:12:01",
        exitTime: "2026-12-12T01:14:00",
      }),
      // Different symbol within 1s stays open
      draft({
        tradeNumber: "6",
        account: "ACC1",
        symbol: "MESZ6",
        side: "short",
        quantity: 10,
        entryTime: "2026-12-12T01:12:01",
        exitTime: "2026-12-12T01:14:00",
      }),
    ]);

    const byNum = new Map(linked.map((o) => [o.tradeNumber, o]));
    expect(byNum.get("1")?.role).toBe("open");
    expect(byNum.get("2")?.role).toBe("reverse");
    expect(byNum.get("2")?.linkedOrderId).toBe(byNum.get("1")?.id);
    expect(byNum.get("3")?.role).toBe("add");
    expect(byNum.get("3")?.positionId).toBe(byNum.get("2")?.positionId);
    expect(byNum.get("3")?.linkedOrderId).toBe(byNum.get("2")?.id);
    expect(byNum.get("4")?.role).toBe("open");
    expect(byNum.get("5")?.role).toBe("open");
    expect(byNum.get("6")?.role).toBe("open");

    const grouped = groupOrdersByPosition([byNum.get("2")!, byNum.get("3")!]);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].primaryOrder.id).toBe(byNum.get("2")?.id);
    expect(grouped[0].primaryOrder.role).toBe("reverse");
  });

  it("normalizes CME contract suffixes in rootSymbol", () => {
    expect(rootSymbol("MNQZ6")).toBe("MNQ");
    expect(rootSymbol("MES 12-26")).toBe("MES");
    expect(rootSymbol("US.QQQ")).toBe("US");
  });
});
