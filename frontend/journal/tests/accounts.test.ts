import { describe, expect, it } from "vitest";
import {
  formatAccountOptionLabel,
  formatAccountTag,
  isAccountStatus,
} from "../lib/accounts";
import {
  deleteAccountProfile,
  listAccountProfiles,
  openDatabase,
  upsertAccountProfile,
} from "../lib/db";
import { buildOrders } from "../lib/orders";

describe("account profile helpers & DB CRUD", () => {
  it("formats account tags and option labels cleanly", () => {
    expect(
      formatAccountTag({
        platform: "lucid",
        accountType: "flex",
        accountSize: "50K",
      }),
    ).toBe("lucid-flex-50K");
    expect(
      formatAccountTag({
        platform: "hyperprop",
        accountType: "",
        accountSize: "",
      }),
    ).toBe("hyperprop");

    expect(
      formatAccountOptionLabel(
        "LFE05079295290004",
        {
          account: "LFE05079295290004",
          platform: "lucid",
          accountType: "flex",
          accountSize: "50K",
          status: "active",
          note: "",
          updatedAt: "",
        },
        92,
      ),
    ).toBe("LFE05079295290004 · lucid-flex-50K · 进行中（92）");

    expect(isAccountStatus("blown")).toBe(true);
    expect(isAccountStatus("payout")).toBe(true);
    expect(isAccountStatus("unknown")).toBe(false);
  });

  it("persists, updates, lists, and deletes account profiles in SQLite", () => {
    const db = openDatabase(":memory:");
    const created = upsertAccountProfile(db, {
      account: "LFE05079295290004",
      platform: "lucid",
      accountType: "flex",
      accountSize: "50K",
      status: "active",
      note: "50K 考核中",
    });
    expect(created.platform).toBe("lucid");
    expect(created.accountType).toBe("flex");
    expect(created.accountSize).toBe("50K");
    expect(created.status).toBe("active");

    const updated = upsertAccountProfile(db, {
      account: "LFE05079295290004",
      status: "passed",
    });
    expect(updated.platform).toBe("lucid");
    expect(updated.status).toBe("passed");
    expect(updated.note).toBe("50K 考核中");

    expect(listAccountProfiles(db)).toHaveLength(1);
    expect(deleteAccountProfile(db, "LFE05079295290004")).toBe(true);
    expect(listAccountProfiles(db)).toHaveLength(0);
  });

  it("parses NinjaTrader Chinese CSV exports with trailing comma", () => {
    const csv = `\uFEFF交易编号,品种,帐户,策略,市场 仓位。,数量,入场价格,出场价格,入场时间,出场时间,入场名称,出场名称,盈利,如何。 净利润,佣金,清算费,交易所费,IP费,NFA费,MAE,MFE,开始日期,以K线的数量计算,
1,MES 12-26,LFE05079295290004,,多头,1,7248.00,7248.00,2026/12/9 21:57:57,2026/12/9 22:00:01,,,$-1.00,$-1.00,$1.00,$0.00,$0.00,$0.00,$0.00,$0.00,$0.00,$1.00,0,
2,MNQ 12-26,LFE05079295290004,,空头,1,26627.50,26614.25,2026/12/9 22:00:05,2026/12/9 22:01:00,,,$25.50,$24.50,$1.00,$0.00,$0.00,$0.00,$0.00,$26.50,$26.50,$1.00,0,`;

    const orders = buildOrders(Buffer.from(csv, "utf8"));
    expect(orders).toHaveLength(2);
    expect(orders[0].account).toBe("LFE05079295290004");
    expect(orders[0].profit).toBe(-1);
    expect(orders[0].role).toBe("open");
    expect(orders[1].symbol).toBe("MNQ 12-26");
    expect(orders[1].side).toBe("short");
  });
});
