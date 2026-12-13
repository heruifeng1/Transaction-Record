"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { formatAccountOptionLabel } from "@/lib/accounts";
import { computeJournalAnalytics, type BucketStat, type EquityPoint } from "@/lib/analytics";
import { BREAKEVEN_PROFIT_THRESHOLD, rootSymbol } from "@/lib/groupSessions";
import { proficiencyLabel } from "@/lib/proficiency";
import type { AccountProfile, DictGroup, Order } from "@/lib/types";
import { generateWeeklyReportMarkdown, listAvailableWeeks } from "@/lib/weeklyReport";

function signedMoney(value: number | null): string {
  if (value == null) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function moneyCls(value: number | null): string {
  if (value == null || value === 0) return "";
  return value > 0 ? "up" : "down";
}

function EquityCurveSvg({ points }: { points: EquityPoint[] }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  if (points.length === 0) {
    return <p className="analytics-empty">当前筛选下暂无成交数据。</p>;
  }

  const width = 760;
  const height = 220;
  const padL = 82;
  const padR = 18;
  const padT = 18;
  const padB = 28;
  const values = [0, ...points.map((p) => p.cumulative)];
  const minY = Math.min(...values);
  const maxY = Math.max(...values);
  const spanY = Math.max(10, maxY - minY);
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const toX = (idx: number) =>
    points.length <= 1 ? padL + plotW / 2 : padL + (idx / (points.length - 1)) * plotW;
  const toY = (val: number) => padT + ((maxY - val) / spanY) * plotH;
  const zeroY = toY(0);
  const maxLabelY = padT + 10;
  const minLabelY = height - padB;
  const showZeroLabel =
    Math.abs(zeroY + 4 - maxLabelY) >= 16 && Math.abs(zeroY + 4 - minLabelY) >= 16;

  const polyline = points.map((p, i) => `${toX(i).toFixed(1)},${toY(p.cumulative).toFixed(1)}`).join(" ");
  const last = points[points.length - 1];
  const strokeColor = last.cumulative >= 0 ? "var(--up)" : "var(--down)";
  const activePoint = hoverIdx != null ? points[hoverIdx] : last;

  return (
    <div className="equity-chart-wrap">
      <div className="equity-chart-head">
        <span>
          最新点：#{activePoint.tradeNumber} {activePoint.symbol} · {activePoint.time.slice(0, 16).replace("T", " ")} · 单笔{" "}
          <strong className={moneyCls(activePoint.profit)}>{signedMoney(activePoint.profit)}</strong> · 累计{" "}
          <strong className={moneyCls(activePoint.cumulative)}>{signedMoney(activePoint.cumulative)}</strong>
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="equity-svg" role="img" aria-label="累计净盈亏资金曲线">
        <line x1={padL} y1={zeroY} x2={width - padR} y2={zeroY} className="equity-zero-line" />
        <text x={padL - 8} y={maxLabelY} className="equity-axis-label" textAnchor="end">
          {signedMoney(maxY)}
        </text>
        {showZeroLabel ? (
          <text x={padL - 8} y={zeroY + 4} className="equity-axis-label" textAnchor="end">
            $0
          </text>
        ) : null}
        <text x={padL - 8} y={minLabelY} className="equity-axis-label" textAnchor="end">
          {signedMoney(minY)}
        </text>
        <polyline fill="none" stroke={strokeColor} strokeWidth="2.5" points={polyline} />
        {points.map((p, idx) => (
          <circle
            key={p.orderId}
            cx={toX(idx)}
            cy={toY(p.cumulative)}
            r={hoverIdx === idx ? 5 : 2.8}
            className={p.profit >= 0 ? "equity-dot is-up" : "equity-dot is-down"}
            onMouseEnter={() => setHoverIdx(idx)}
            onMouseLeave={() => setHoverIdx(null)}
          />
        ))}
      </svg>
    </div>
  );
}

function BucketTable({ title, subtitle, buckets }: { title: string; subtitle?: string; buckets: BucketStat[] }) {
  const maxAbs = Math.max(1, ...buckets.map((b) => Math.abs(b.netProfit)));
  return (
    <section className="analytics-card">
      <div className="analytics-card-head">
        <div>
          <h3>{title}</h3>
          {subtitle ? <p className="analytics-card-sub">{subtitle}</p> : null}
        </div>
      </div>
      {buckets.length === 0 ? (
        <p className="analytics-empty">暂无样本</p>
      ) : (
        <div className="bucket-list">
          {buckets.map((b) => {
            const barPct = Math.max(4, Math.round((Math.abs(b.netProfit) / maxAbs) * 100));
            return (
              <div key={b.key} className="bucket-row">
                <div className="bucket-main">
                  <span className="bucket-label">{b.label}</span>
                  <span className="bucket-meta">
                    {b.count} 笔 · 胜率 {b.winRate != null ? `${b.winRate}%` : "—"} ({b.winCount}胜/{b.lossCount}负)
                    {b.profitFactor != null ? ` · PF ${b.profitFactor.toFixed(2)}` : ""}
                    {b.proficiency
                      ? ` · 熟练度 ${proficiencyLabel(b.proficiency)}（${b.proficiencyCount ?? 0}）`
                      : ""}
                  </span>
                </div>
                <div className="bucket-bar-col">
                  <div className="bucket-bar-track">
                    <div
                      className={b.netProfit >= 0 ? "bucket-bar is-up" : "bucket-bar is-down"}
                      style={{ width: `${barPct}%` }}
                    />
                  </div>
                  <span className={`bucket-pnl ${moneyCls(b.netProfit)}`}>{signedMoney(b.netProfit)}</span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

export default function AnalyticsDashboard({
  initialOrders,
  dictGroups,
  accountProfiles = [],
}: {
  initialOrders: Order[];
  dictGroups: DictGroup[];
  accountProfiles?: AccountProfile[];
}) {
  const profileMap = useMemo(() => {
    const map: Record<string, AccountProfile> = {};
    for (const p of accountProfiles) map[p.account] = p;
    return map;
  }, [accountProfiles]);
  const [onlyReviewed, setOnlyReviewed] = useState(false);
  const [accountFilter, setAccountFilter] = useState("");
  const [symbolFilter, setSymbolFilter] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [reportOpen, setReportOpen] = useState(true);
  const [selectedWeekKey, setSelectedWeekKey] = useState("");
  const [reportStatus, setReportStatus] = useState("");
  const [reportError, setReportError] = useState("");
  const [savingReport, setSavingReport] = useState(false);

  const accounts = useMemo(
    () => [...new Set(initialOrders.map((o) => o.account || "未填账户"))].sort(),
    [initialOrders],
  );
  const symbols = useMemo(
    () => [...new Set(initialOrders.map((o) => rootSymbol(o.symbol)))].sort(),
    [initialOrders],
  );
  const weeks = useMemo(() => listAvailableWeeks(initialOrders), [initialOrders]);

  const analytics = useMemo(
    () =>
      computeJournalAnalytics(initialOrders, dictGroups, {
        onlyReviewed,
        account: accountFilter || undefined,
        symbol: symbolFilter || undefined,
        from: fromDate || undefined,
        to: toDate || undefined,
      }),
    [initialOrders, dictGroups, onlyReviewed, accountFilter, symbolFilter, fromDate, toDate],
  );

  const activeWeek = weeks.find((w) => w.key === selectedWeekKey) ?? null;
  const report = useMemo(
    () =>
      generateWeeklyReportMarkdown(initialOrders, dictGroups, {
        onlyReviewed,
        account: accountFilter || undefined,
        symbol: symbolFilter || undefined,
        from: activeWeek ? activeWeek.from : fromDate || undefined,
        to: activeWeek ? activeWeek.to : toDate || undefined,
      }),
    [initialOrders, dictGroups, onlyReviewed, accountFilter, symbolFilter, activeWeek, fromDate, toDate],
  );

  async function copyReportMarkdown() {
    setReportError("");
    try {
      await navigator.clipboard.writeText(report.markdown);
      setReportStatus("已复制周报 Markdown 到剪贴板");
    } catch {
      setReportError("剪贴板写入失败，可直接下方复制或点击下载 .md");
    }
  }

  function downloadReportMarkdown() {
    const blob = new Blob([report.markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = report.filename;
    a.click();
    URL.revokeObjectURL(url);
    setReportStatus(`已下载 ${report.filename}`);
  }

  async function saveReportToStudy() {
    if (savingReport) return;
    setSavingReport(true);
    setReportError("");
    try {
      const response = await fetch("/api/reports/weekly", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          onlyReviewed,
          account: accountFilter || undefined,
          symbol: symbolFilter || undefined,
          from: activeWeek ? activeWeek.from : fromDate || undefined,
          to: activeWeek ? activeWeek.to : toDate || undefined,
        }),
      });
      const payload = (await response.json()) as { title?: string; error?: string };
      if (!response.ok) throw new Error(payload.error || "保存失败");
      setReportStatus(`已保存至学习资料库：${payload.title ?? report.filename}`);
    } catch (reason) {
      setReportError(reason instanceof Error ? reason.message : "保存失败");
    } finally {
      setSavingReport(false);
    }
  }

  const { summary, efficiency, topBleedingFailures } = analytics;

  return (
    <div className="analytics-page">
      <div className="analytics-header">
        <div>
          <h1>复盘统计雷达 & 周报</h1>
          <p className="analytics-sub">
            把顺/逆势、市场阶段、入场形态与失败原因标签量化成直接盈亏雷达；|盈亏| &lt; $
            {BREAKEVEN_PROFIT_THRESHOLD} 计为打平。
          </p>
        </div>
        <div className="analytics-filters">
          <label className="filter-check">
            <input
              type="checkbox"
              checked={onlyReviewed}
              onChange={(e) => setOnlyReviewed(e.target.checked)}
            />
            仅统计已复盘 ({initialOrders.filter((o) => o.reviewed).length}/{initialOrders.length})
          </label>
          <select value={accountFilter} onChange={(e) => setAccountFilter(e.target.value)} aria-label="筛选账户">
            <option value="">全部账户</option>
            {accounts.map((acc) => (
              <option key={acc} value={acc}>
                {formatAccountOptionLabel(acc, profileMap[acc])}
              </option>
            ))}
          </select>
          <select value={symbolFilter} onChange={(e) => setSymbolFilter(e.target.value)} aria-label="筛选品种">
            <option value="">全部品种</option>
            {symbols.map((sym) => (
              <option key={sym} value={sym}>
                {sym}
              </option>
            ))}
          </select>
          <input
            type="date"
            value={fromDate}
            onChange={(e) => {
              setSelectedWeekKey("");
              setFromDate(e.target.value);
            }}
            aria-label="开始日期"
          />
          <input
            type="date"
            value={toDate}
            onChange={(e) => {
              setSelectedWeekKey("");
              setToDate(e.target.value);
            }}
            aria-label="结束日期"
          />
        </div>
      </div>

      <div className="analytics-kpis">
        <div className="kpi-card">
          <span className="kpi-label">总净盈亏</span>
          <span className={`kpi-value ${moneyCls(summary.netProfit)}`}>{signedMoney(summary.netProfit)}</span>
          <span className="kpi-sub">
            总盈 {signedMoney(summary.grossProfit)} / 总亏 -${summary.grossLoss.toFixed(2)}
          </span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">胜率 / 盈亏比因子</span>
          <span className="kpi-value">
            {summary.winRate != null ? `${summary.winRate}%` : "—"}
            {summary.profitFactor != null ? ` · PF ${summary.profitFactor.toFixed(2)}` : ""}
          </span>
          <span className="kpi-sub">
            {summary.winCount} 胜 / {summary.lossCount} 负 / {summary.breakevenCount} 平
          </span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">均盈 / 均亏 / 单笔期望</span>
          <span className="kpi-value">
            {summary.avgWin != null ? signedMoney(summary.avgWin) : "—"} /{" "}
            {summary.avgLoss != null ? `-$${summary.avgLoss.toFixed(2)}` : "—"}
          </span>
          <span className="kpi-sub">
            单笔期望{" "}
            <span className={moneyCls(summary.expectancy)}>{signedMoney(summary.expectancy)}</span>
          </span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">MAE / MFE 执行效率</span>
          <span className="kpi-value">
            捕获 {efficiency.avgWinCapturePct != null ? `${efficiency.avgWinCapturePct}%` : "—"}
          </span>
          <span className="kpi-sub">
            扛单/重亏 {efficiency.heldThroughLossCount} 笔 · 利润回吐 {efficiency.profitGivebackCount} 笔
          </span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">复盘档案 & 精选题库</span>
          <span className="kpi-value">
            {summary.reviewedCount} / {summary.totalOrders} 已归档
          </span>
          <span className="kpi-sub">
            <Link href="/playbook" className="analytics-link">
              ⭐ A+ {summary.aPlusCount} · 🚩 红牌 {summary.redFlagCount} →
            </Link>
          </span>
        </div>
      </div>

      {topBleedingFailures ? (
        <section className="bleeding-banner">
          <div>
            <h2>失血黑洞雷达（{topBleedingFailures.groupName}）</h2>
            <p>
              带有亏损类失败标签的成交共 <strong>{topBleedingFailures.uniqueOrderCount}</strong> 笔，
              累计净亏损 <strong className="down">-${topBleedingFailures.recoverableLoss.toFixed(2)}</strong>
              （若消除这批坏习惯，当前净值可立即多出 +${topBleedingFailures.recoverableLoss.toFixed(2)}）。
            </p>
          </div>
          <div className="bleeding-chips">
            {topBleedingFailures.buckets.slice(0, 5).map((b) => (
              <div key={b.key} className="bleeding-chip">
                <span>{b.label}</span>
                <strong className="down">{signedMoney(b.netProfit)}</strong>
                <span className="muted">{b.count}笔</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <section className="analytics-card analytics-card-wide">
        <div className="analytics-card-head">
          <div>
            <h3>累计资金净值曲线</h3>
            <p className="analytics-card-sub">按入场时间顺序累计每笔净盈亏（悬停圆点查看单笔明细）</p>
          </div>
        </div>
        <EquityCurveSvg points={analytics.equityCurve} />
      </section>

      <div className="analytics-grid">
        <BucketTable title="顺势 vs 逆势" subtitle="Al Brooks 顺大周期方向胜率与期望对比" buckets={analytics.byTrend} />
        <BucketTable title="Scalp vs 波段" subtitle="短线落袋与波段拿单收益对比" buckets={analytics.byStyle} />
        <BucketTable title="交易时段分布" subtitle="按入场小时（北京时间）观察黄金时段与疲态时段" buckets={analytics.byTimePeriod} />
        <BucketTable title="品种表现" subtitle="各合约对净盈亏的贡献拆解" buckets={analytics.bySymbol} />
        {analytics.byDictGroup.map((dg) => (
          <BucketTable
            key={dg.groupId}
            title={`字典维度：${dg.groupName}`}
            subtitle={`共 ${dg.taggedOrderCount} 笔打标 · 输入 /${dg.trigger} 录入`}
            buckets={dg.buckets}
          />
        ))}
      </div>

      <section className="analytics-card weekly-report-card">
        <div className="analytics-card-head">
          <div>
            <h3>一键生成周度 / 区间复盘报告</h3>
            <p className="analytics-card-sub">
              自动汇总胜率、PF、赚钱形态、失血黑洞、前 5 大盈亏案例及下周纪律清单
            </p>
          </div>
          <div className="weekly-report-actions">
            <select
              value={selectedWeekKey}
              onChange={(e) => {
                setSelectedWeekKey(e.target.value);
              }}
              aria-label="选择按周范围"
            >
              <option value="">当前上方筛选区间</option>
              {weeks.map((w) => (
                <option key={w.key} value={w.key}>
                  {w.label}
                </option>
              ))}
            </select>
            <button type="button" className="ghost" onClick={() => void copyReportMarkdown()}>
              复制 Markdown
            </button>
            <button type="button" className="ghost" onClick={downloadReportMarkdown}>
              下载 .md
            </button>
            <button
              type="button"
              className="review-btn is-confirm"
              disabled={savingReport}
              onClick={() => void saveReportToStudy()}
            >
              {savingReport ? "保存中…" : "保存到学习资料库"}
            </button>
            <button type="button" className="ghost" onClick={() => setReportOpen((v) => !v)}>
              {reportOpen ? "收起预览" : "展开预览"}
            </button>
          </div>
        </div>
        {reportStatus || reportError ? (
          <p className={reportError ? "status error" : "status"}>
            {reportError || reportStatus}{" "}
            {reportStatus && !reportError && reportStatus.includes("学习资料库") ? (
              <Link href="/study" className="analytics-link">
                前往学习资料查看 →
              </Link>
            ) : null}
          </p>
        ) : null}
        {reportOpen ? <pre className="weekly-report-pre">{report.markdown}</pre> : null}
      </section>
    </div>
  );
}
