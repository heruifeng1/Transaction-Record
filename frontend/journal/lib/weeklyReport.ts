import { computeJournalAnalytics, type JournalAnalytics, type JournalAnalyticsOptions } from "./analytics";
import { BREAKEVEN_PROFIT_THRESHOLD, rootSymbol } from "./groupSessions";
import type { DictGroup, Order } from "./types";

export interface WeekOption {
  key: string;
  from: string;
  to: string;
  label: string;
  orderCount: number;
  netProfit: number;
}

export interface WeeklyReportOptions extends JournalAnalyticsOptions {
  title?: string;
}

function signedMoney(n: number | null): string {
  if (n == null) return "—";
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  return `${sign}$${Math.abs(n).toFixed(2)}`;
}

function mondayOfDateStr(dateStr: string): string | null {
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const day = d.getUTCDay();
  const offset = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function listAvailableWeeks(orders: Order[]): WeekOption[] {
  const byWeek = new Map<string, { from: string; to: string; count: number; profit: number }>();
  for (const order of orders) {
    const day = order.entryTime.slice(0, 10);
    const mon = mondayOfDateStr(day);
    if (!mon) continue;
    const sun = addDays(mon, 6);
    const existing = byWeek.get(mon) ?? { from: mon, to: sun, count: 0, profit: 0 };
    existing.count += 1;
    existing.profit += order.profit ?? 0;
    byWeek.set(mon, existing);
  }
  return [...byWeek.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([key, item]) => ({
      key,
      from: item.from,
      to: item.to,
      label: `${item.from} ~ ${item.to}（${item.count}笔 · ${signedMoney(Math.round(item.profit * 100) / 100)}）`,
      orderCount: item.count,
      netProfit: Math.round(item.profit * 100) / 100,
    }));
}

function formatOrderMarkdownRow(order: Order, dictGroups: DictGroup[]): string {
  const sideText = order.side === "long" ? "多" : "空";
  const trendText =
    order.trendAlignment === "with_trend" ? "顺势" : order.trendAlignment === "counter_trend" ? "逆势" : "未选";
  const styleText = order.tradeStyle === "swing" ? "波段" : "Scalp";
  const tags: string[] = [];
  for (const g of dictGroups) {
    const vals = (order.customFields ?? {})[g.id] ?? [];
    if (vals.length > 0) tags.push(`${g.name}: ${vals.join("、")}`);
  }
  const gradeBadge =
    order.reviewGrade === "a_plus"
      ? " [⭐ A+]"
      : order.reviewGrade === "red_flag"
        ? " [🚩 红牌]"
        : "";
  const maeMfe = [
    order.mae != null ? `MAE -$${Math.abs(order.mae).toFixed(2)}` : null,
    order.mfe != null ? `MFE +$${Math.abs(order.mfe).toFixed(2)}` : null,
  ]
    .filter(Boolean)
    .join(" / ");
  const parts = [
    `- **#${order.tradeNumber} ${rootSymbol(order.symbol)} ${sideText} ${signedMoney(order.profit)}**${gradeBadge}（${order.entryTime.slice(0, 16).replace("T", " ")} · ${trendText} · ${styleText}${maeMfe ? ` · ${maeMfe}` : ""}）`,
  ];
  if (tags.length > 0) parts.push(`  - 标签：${tags.join(" | ")}`);
  if (order.background.trim()) parts.push(`  - 市场背景：${order.background.trim()}`);
  if (order.description.trim()) parts.push(`  - 入场依据：${order.description.trim()}`);
  if (order.improvement.trim()) parts.push(`  - 复盘改进：${order.improvement.trim()}`);
  return parts.join("\n");
}

export function generateWeeklyReportMarkdown(
  orders: Order[],
  dictGroups: DictGroup[],
  options: WeeklyReportOptions = {},
): { markdown: string; filename: string; analytics: JournalAnalytics } {
  const analytics = computeJournalAnalytics(orders, dictGroups, options);
  const { summary } = analytics;

  const dates = analytics.filteredOrders
    .map((o) => o.entryTime.slice(0, 10))
    .filter(Boolean)
    .sort();
  const rangeStart = options.from || dates[0] || "all";
  const rangeEnd = options.to || dates[dates.length - 1] || "all";
  const rangeLabel = rangeStart === rangeEnd ? rangeStart : `${rangeStart} 至 ${rangeEnd}`;
  const title = options.title?.trim() || `价格行为交易复盘周报（${rangeLabel}）`;

  const lines: string[] = [
    `# ${title}`,
    "",
    `> 生成时间：${new Date().toISOString().slice(0, 19).replace("T", " ")} · 口径：${options.onlyReviewed ? "仅已复盘订单" : "全部筛选订单"}${options.account ? ` · 账户 ${options.account}` : ""}${options.symbol ? ` · 品种 ${options.symbol}` : ""}`,
    "",
    "## 一、核心表现总览",
    "",
    "| 指标 | 数值 |",
    "| :--- | :--- |",
    `| 成交笔数 | ${summary.totalOrders} 笔（已复盘 ${summary.reviewedCount} / 待复盘 ${summary.pendingCount}） |`,
    `| 总净盈亏 | **${signedMoney(summary.netProfit)}** |`,
    `| 胜率（｜盈亏｜ < $${BREAKEVEN_PROFIT_THRESHOLD} 算平） | ${summary.winRate != null ? `${summary.winRate}%` : "—"}（${summary.winCount} 胜 / ${summary.lossCount} 负 / ${summary.breakevenCount} 平） |`,
    `| 盈亏比因子 (PF) | ${summary.profitFactor != null ? summary.profitFactor.toFixed(2) : "—"}（总盈利 ${signedMoney(summary.grossProfit)} / 总亏损 -$${summary.grossLoss.toFixed(2)}） |`,
    `| 均盈 / 均亏 | ${summary.avgWin != null ? signedMoney(summary.avgWin) : "—"} / ${summary.avgLoss != null ? `-$${summary.avgLoss.toFixed(2)}` : "—"}（单笔期望 ${signedMoney(summary.expectancy)}） |`,
    `| 持仓效率诊断 | 平均 MAE ${analytics.efficiency.avgMae != null ? `-$${analytics.efficiency.avgMae.toFixed(2)}` : "—"} · 平均 MFE ${analytics.efficiency.avgMfe != null ? `+$${analytics.efficiency.avgMfe.toFixed(2)}` : "—"} · 盈利捕获率 ${analytics.efficiency.avgWinCapturePct != null ? `${analytics.efficiency.avgWinCapturePct}%` : "—"} |`,
    `| 精选题库 | ⭐ A+ 范例 ${summary.aPlusCount} 笔 · 🚩 红牌警示 ${summary.redFlagCount} 笔 |`,
    "",
    "## 二、结构拆解（顺逆势 / 风格 / 时段）",
    "",
    "### 顺势 vs 逆势",
    ...analytics.byTrend.map(
      (b) =>
        `- **${b.label}**：${b.count} 笔 · 胜率 ${b.winRate != null ? `${b.winRate}%` : "—"} · 净盈亏 **${signedMoney(b.netProfit)}**`,
    ),
    "",
    "### Scalp vs 波段",
    ...analytics.byStyle.map(
      (b) =>
        `- **${b.label}**：${b.count} 笔 · 胜率 ${b.winRate != null ? `${b.winRate}%` : "—"} · 净盈亏 **${signedMoney(b.netProfit)}**`,
    ),
    "",
    "### 时段表现",
    ...analytics.byTimePeriod.map(
      (b) =>
        `- **${b.label}**：${b.count} 笔 · 胜率 ${b.winRate != null ? `${b.winRate}%` : "—"} · 净盈亏 **${signedMoney(b.netProfit)}**`,
    ),
  ];

  const setupGroup = analytics.byDictGroup.find((g) => g.groupId === "entry_setup" || g.groupName.includes("形态"));
  if (setupGroup && setupGroup.buckets.length > 0) {
    lines.push("", "## 三、赚钱引擎（入场形态排行）", "");
    for (const b of setupGroup.buckets) {
      lines.push(
        `- **${b.label}**：${b.count} 笔 · 胜率 ${b.winRate != null ? `${b.winRate}%` : "—"} · 净盈亏 **${signedMoney(b.netProfit)}**`,
      );
    }
  }

  const failureGroup = analytics.byDictGroup.find((g) => g.groupId === "failure_reason" || g.groupName.includes("失败"));
  if (failureGroup && failureGroup.buckets.length > 0) {
    lines.push("", "## 四、失血黑洞（主要失败原因）", "");
    if (analytics.topBleedingFailures) {
      lines.push(
        `> 统计区间内带有亏损类失败标签的成交共 **${analytics.topBleedingFailures.uniqueOrderCount}** 笔；若消除这些失误，净值预计可多出 **+$${analytics.topBleedingFailures.recoverableLoss.toFixed(2)}**。`,
        "",
      );
    }
    for (const b of failureGroup.buckets) {
      lines.push(
        `- **${b.label}**：${b.count} 笔 · 净盈亏 **${signedMoney(b.netProfit)}**（均笔 ${signedMoney(b.avgProfit)}）`,
      );
    }
  }

  const winners = [...analytics.filteredOrders]
    .filter((o) => (o.profit ?? 0) > 0)
    .sort((a, b) => (b.profit ?? 0) - (a.profit ?? 0))
    .slice(0, 5);
  const losers = [...analytics.filteredOrders]
    .filter((o) => (o.profit ?? 0) < 0)
    .sort((a, b) => (a.profit ?? 0) - (b.profit ?? 0))
    .slice(0, 5);

  if (winners.length > 0) {
    lines.push("", "## 五、前 5 大盈利单", "", ...winners.map((o) => formatOrderMarkdownRow(o, dictGroups)));
  }

  if (losers.length > 0) {
    lines.push("", "## 六、前 5 大亏损单", "", ...losers.map((o) => formatOrderMarkdownRow(o, dictGroups)));
  }

  lines.push("", "## 七、下周交易纪律提醒", "");
  if (analytics.topBleedingFailures && analytics.topBleedingFailures.buckets.length > 0) {
    for (const b of analytics.topBleedingFailures.buckets.slice(0, 3)) {
      lines.push(`- 严禁触犯「**${b.label}**」（本周造成 ${b.count} 笔 / ${signedMoney(b.netProfit)} 亏损）。`);
    }
  } else {
    lines.push("- 保持顺大周期、等二次入场信号 K 收线确认后再入场。");
  }
  if (analytics.efficiency.heldThroughLossCount > 0) {
    lines.push(
      `- 关注止损纪律：本周发现 **${analytics.efficiency.heldThroughLossCount}** 笔出现重度浮亏或扛单翻红，进场前必须固定止损位，禁止心存侥幸扛单。`,
    );
  }
  if (analytics.efficiency.profitGivebackCount > 0) {
    lines.push(
      `- 优化持仓兑现：本周有 **${analytics.efficiency.profitGivebackCount}** 笔明显利润回吐/浮盈转亏，达到 1R 或测试关键目标位后及时推保本或分批落袋。`,
    );
  }

  const filename = `weekly-report-${rangeStart}-to-${rangeEnd}.md`.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return {
    markdown: lines.join("\n"),
    filename,
    analytics,
  };
}
