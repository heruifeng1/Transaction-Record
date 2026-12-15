import { describe, expect, it } from "vitest";
import { importOrders, listOrders, openDatabase, updateOrder, updatePositionOrders } from "../lib/db";
import { parseOrderPatchBody } from "../lib/orderPatchValidation";
import { defaultOrderSourceFields, orderId, type Order } from "../lib/types";

function draft(partial: Partial<Order>): Order {
  const account = partial.account ?? "ACC1";
  const tradeNumber = partial.tradeNumber ?? "1";
  const symbol = partial.symbol ?? "MNQ 12-26";
  const id = partial.id ?? orderId(account, tradeNumber, symbol);
  return {
    id,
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
    profit: 100,
    cumulativeNet: 100,
    commission: 1,
    clearingFee: 0,
    exchangeFee: 0,
    ipFee: 0,
    nfaFee: 0,
    mae: 10,
    mfe: 100,
    etd: 0,
    bars: 1,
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
    positionId: partial.positionId ?? `pos:${id}`,
    linkedOrderId: null,
    ...defaultOrderSourceFields(),
    ...partial,
  };
}

describe("skip review grade ('skip')", () => {
  it("validates reviewGrade='skip' in parseOrderPatchBody", () => {
    const parsed = parseOrderPatchBody({ reviewed: true, reviewGrade: "skip" });
    expect("patch" in parsed).toBe(true);
    if ("patch" in parsed) {
      expect(parsed.patch.reviewed).toBe(true);
      expect(parsed.patch.reviewGrade).toBe("skip");
    }

    const invalid = parseOrderPatchBody({ reviewGrade: "invalid_grade" });
    expect("error" in invalid).toBe(true);
  });

  it("persists reviewed=true and reviewGrade='skip' for single orders and clears on reopen", () => {
    const db = openDatabase(":memory:");
    const o1 = draft({ tradeNumber: "1" });
    importOrders(db, [o1]);

    const skipped = updateOrder(db, o1.id, {
      description: "不想复盘的震荡单",
      reviewed: true,
      reviewGrade: "skip",
    });
    expect(skipped?.reviewed).toBe(true);
    expect(skipped?.reviewGrade).toBe("skip");
    expect(skipped?.trendAlignment).toBeNull();
    expect(skipped?.description).toBe("不想复盘的震荡单");

    const fromList = listOrders(db)[0];
    expect(fromList.reviewGrade).toBe("skip");

    const reopened = updateOrder(db, o1.id, { reviewed: false, reviewGrade: null });
    expect(reopened?.reviewed).toBe(false);
    expect(reopened?.reviewGrade).toBeNull();
    expect(reopened?.description).toBe("不想复盘的震荡单");
  });

  it("persists and clears reviewGrade='skip' across all legs of a position", () => {
    const db = openDatabase(":memory:");
    const posId = "pos:ACC1::10::MNQ 12-26";
    const leg1 = draft({ tradeNumber: "10", positionId: posId, role: "open" });
    const leg2 = draft({
      tradeNumber: "11",
      positionId: posId,
      role: "add",
      linkedOrderId: leg1.id,
      entryTime: "2026-12-11T22:01:00",
    });
    importOrders(db, [leg1, leg2]);

    const skippedLegs = updatePositionOrders(db, posId, {
      reviewed: true,
      reviewGrade: "skip",
    });
    expect(skippedLegs).toHaveLength(2);
    expect(skippedLegs.every((l) => l.reviewed && l.reviewGrade === "skip")).toBe(true);

    const reopenedLegs = updatePositionOrders(db, posId, {
      reviewed: false,
      reviewGrade: null,
    });
    expect(reopenedLegs.every((l) => !l.reviewed && l.reviewGrade === null)).toBe(true);
  });
});
