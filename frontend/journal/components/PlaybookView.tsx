"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { analyzeOrderEfficiency } from "@/lib/efficiency";
import { rootSymbol } from "@/lib/groupSessions";
import type { DictGroup, Order } from "@/lib/types";

type PlaybookTab = "all" | "a_plus" | "red_flag" | "screenshots" | "benchmark";

function signedMoney(value: number | null): string {
  if (value == null) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

export default function PlaybookView({
  initialOrders,
  dictGroups,
}: {
  initialOrders: Order[];
  dictGroups: DictGroup[];
}) {
  const [orders, setOrders] = useState(initialOrders);
  const [tab, setTab] = useState<PlaybookTab>("all");
  const [symbolFilter, setSymbolFilter] = useState("");
  const [search, setSearch] = useState("");
  const [lightboxShot, setLightboxShot] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const featuredOrders = useMemo(() => {
    return orders
      .filter((o) => {
        const hasGrade = o.reviewGrade === "a_plus" || o.reviewGrade === "red_flag";
        const hasShot = (o.screenshots?.length ?? 0) > 0;
        return hasGrade || hasShot || o.source === "benchmark";
      })
      .sort((a, b) => b.entryTime.localeCompare(a.entryTime));
  }, [orders]);

  const counts = useMemo(() => {
    let aPlus = 0;
    let redFlag = 0;
    let withShots = 0;
    let benchmark = 0;
    for (const o of featuredOrders) {
      if (o.source === "benchmark") {
        benchmark += 1;
        continue;
      }
      if (o.reviewGrade === "a_plus") aPlus += 1;
      if (o.reviewGrade === "red_flag") redFlag += 1;
      if ((o.screenshots?.length ?? 0) > 0) withShots += 1;
    }
    return { all: featuredOrders.length, aPlus, redFlag, withShots, benchmark };
  }, [featuredOrders]);

  const symbols = useMemo(
    () => [...new Set(featuredOrders.map((o) => rootSymbol(o.symbol)))].sort(),
    [featuredOrders],
  );

  const visibleOrders = useMemo(() => {
    const q = search.trim().toLowerCase();
    return featuredOrders.filter((o) => {
      if (tab === "a_plus" && (o.source === "benchmark" || o.reviewGrade !== "a_plus")) return false;
      if (tab === "red_flag" && (o.source === "benchmark" || o.reviewGrade !== "red_flag")) return false;
      if (tab === "screenshots" && (o.screenshots?.length ?? 0) === 0) return false;
      if (tab === "benchmark" && o.source !== "benchmark") return false;
      if (symbolFilter && rootSymbol(o.symbol) !== symbolFilter) return false;
      if (!q) return true;
      const tags = dictGroups.flatMap((g) => (o.customFields ?? {})[g.id] ?? []).join(" ");
      const hay = [o.tradeNumber, o.symbol, o.background, o.description, o.improvement, tags]
        .join("\n")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [featuredOrders, tab, symbolFilter, search, dictGroups]);

  async function clearGrade(order: Order) {
    if (busyId) return;
    setBusyId(order.id);
    setError("");
    try {
      const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewGrade: null }),
      });
      const payload = (await response.json()) as Order & { error?: string };
      if (!response.ok) throw new Error(payload.error || "更新失败");
      setOrders((prev) => prev.map((item) => (item.id === order.id ? payload : item)));
      setStatus(`已移除 #${order.tradeNumber} 的精选/红牌标记`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "更新失败");
    } finally {
      setBusyId(null);
    }
  }

  async function promoteToStudy(order: Order) {
    if (busyId) return;
    setBusyId(order.id);
    setError("");
    try {
      const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}/promote-study`, {
        method: "POST",
      });
      const payload = (await response.json()) as { title?: string; error?: string };
      if (!response.ok) throw new Error(payload.error || "沉淀失败");
      setStatus(`已沉淀到学习资料库：${payload.title}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "沉淀失败");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="playbook-page">
      <div className="analytics-header">
        <div>
          <h1>⭐ A+ 范例 & 🚩 红牌错题本</h1>
          <p className="analytics-sub">
            开盘前花 3 分钟翻一遍红牌错题防止手痒，常看 A+ 经典图谱强化肌肉记忆。可在{" "}
            <Link href="/" className="analytics-link">
              交易日志抽屉
            </Link>{" "}
            中按 <kbd>A</kbd> / <kbd>R</kbd> 标记并按 <kbd>C</kbd> 截取 K 线图。
          </p>
        </div>
        <div className="analytics-filters">
          <input
            type="search"
            placeholder="搜索背景 / 入场依据 / 标签…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select value={symbolFilter} onChange={(e) => setSymbolFilter(e.target.value)} aria-label="按品种筛选">
            <option value="">全部品种</option>
            {symbols.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="review-mode-bar">
        <div className="review-tabs" role="tablist" aria-label="错题/范例分类">
          <button
            type="button"
            className={tab === "all" ? "review-tab is-active" : "review-tab"}
            onClick={() => setTab("all")}
          >
            <span>全部案例</span>
            <span className="review-tab-count">{counts.all}</span>
          </button>
          <button
            type="button"
            className={tab === "a_plus" ? "review-tab is-active" : "review-tab"}
            onClick={() => setTab("a_plus")}
          >
            <span>⭐ A+ 范例</span>
            <span className="review-tab-count">{counts.aPlus}</span>
          </button>
          <button
            type="button"
            className={tab === "red_flag" ? "review-tab is-active" : "review-tab"}
            onClick={() => setTab("red_flag")}
          >
            <span>🚩 红牌警示</span>
            <span className="review-tab-count">{counts.redFlag}</span>
          </button>
          <button
            type="button"
            className={tab === "screenshots" ? "review-tab is-active" : "review-tab"}
            onClick={() => setTab("screenshots")}
          >
            <span>📷 含 K 线截图</span>
            <span className="review-tab-count">{counts.withShots}</span>
          </button>
          <button
            type="button"
            className={tab === "benchmark" ? "review-tab is-active" : "review-tab"}
            onClick={() => setTab("benchmark")}
          >
            <span>标杆订单</span>
            <span className="review-tab-count">{counts.benchmark}</span>
          </button>
        </div>
        {status || error ? (
          <span className={error ? "status error" : "status"}>
            {error || status}{" "}
            {status && !error && status.includes("学习资料库") ? (
              <Link href="/study" className="analytics-link">
                前往学习资料 →
              </Link>
            ) : null}
          </span>
        ) : null}
      </div>

      {visibleOrders.length === 0 ? (
        <div className="empty-state">
          <p>
            {featuredOrders.length === 0
              ? "还没有标记任何 A+ 范例、红牌警示或 K 线截图。"
              : "没有符合当前筛选条件的案例。"}
          </p>
          <div className="empty-actions">
            <Link href="/" className="ghost">
              回到日志挑选订单 →
            </Link>
          </div>
        </div>
      ) : (
        <div className="playbook-grid">
          {visibleOrders.map((order) => {
            const eff = analyzeOrderEfficiency(order);
            const isBusy = busyId === order.id;
            return (
              <article
                key={order.id}
                className={
                  order.reviewGrade === "a_plus"
                    ? "playbook-card is-aplus"
                    : order.reviewGrade === "red_flag"
                      ? "playbook-card is-redflag"
                      : "playbook-card"
                }
              >
                <div className="playbook-card-head">
                  <div className="playbook-card-title">
                    {order.reviewGrade === "a_plus" ? (
                      <span className="grade-mini is-aplus">⭐ A+ 范例</span>
                    ) : order.reviewGrade === "red_flag" ? (
                      <span className="grade-mini is-redflag">🚩 红牌警示</span>
                    ) : null}
                    <span className="sym-pill">{rootSymbol(order.symbol)}</span>
                    <span className={order.side === "long" ? "side-tag is-long" : "side-tag is-short"}>
                      {order.side === "long" ? "多" : "空"}
                    </span>
                    <strong>#{order.tradeNumber}</strong>
                    <span className="muted">
                      {order.entryTime.slice(0, 16).replace("T", " ")} · {eff.durationLabel}
                    </span>
                  </div>
                  <span
                    className={`playbook-pnl ${
                      order.profit != null && order.profit >= 0 ? "up" : "down"
                    }`}
                  >
                    {signedMoney(order.profit)}
                  </span>
                </div>

                <div className="playbook-meta-row">
                  {order.trendAlignment ? (
                    <span
                      className={
                        order.trendAlignment === "with_trend" ? "trend-pill is-with" : "trend-pill is-counter"
                      }
                    >
                      {order.trendAlignment === "with_trend" ? "顺势" : "逆势"}
                    </span>
                  ) : null}
                  <span className={order.tradeStyle === "swing" ? "style-pill is-swing" : "style-pill is-scalp"}>
                    {order.tradeStyle === "swing" ? "波段" : "Scalp"}
                  </span>
                  {eff.maeMag != null ? (
                    <span className="muted">MAE -${eff.maeMag.toFixed(2)}</span>
                  ) : null}
                  {eff.mfeMag != null ? (
                    <span className="muted">MFE +${eff.mfeMag.toFixed(2)}</span>
                  ) : null}
                  {eff.alerts.map((a) => (
                    <span key={a.label} className={`eff-alert is-${a.kind}`} title={a.detail}>
                      {a.label}
                    </span>
                  ))}
                </div>

                <div className="playbook-tags">
                  {dictGroups.flatMap((g) => {
                    const vals = (order.customFields ?? {})[g.id] ?? [];
                    return vals.map((v) => (
                      <span key={`${g.id}:${v}`} className="dict-tag">
                        {g.name}：{v}
                      </span>
                    ));
                  })}
                </div>

                {order.background.trim() ? (
                  <p className="playbook-note">
                    <strong>市场背景：</strong>
                    {order.background.trim()}
                  </p>
                ) : null}
                {order.description.trim() ? (
                  <p className="playbook-note">
                    <strong>入场依据：</strong>
                    {order.description.trim()}
                  </p>
                ) : null}
                {order.improvement.trim() ? (
                  <p className="playbook-note">
                    <strong>复盘改进：</strong>
                    {order.improvement.trim()}
                  </p>
                ) : null}

                {(order.screenshots?.length ?? 0) > 0 ? (
                  <div className="playbook-shots">
                    {order.screenshots.map((file) => (
                      <button
                        key={file}
                        type="button"
                        className="playbook-shot-btn"
                        onClick={() => setLightboxShot(file)}
                      >
                        <img
                          src={`/api/screenshots/${encodeURIComponent(file)}`}
                          alt={`#${order.tradeNumber} K 线图`}
                        />
                      </button>
                    ))}
                  </div>
                ) : null}

                <div className="playbook-actions">
                  <button
                    type="button"
                    className="drawer-promote-btn"
                    disabled={isBusy}
                    onClick={() => void promoteToStudy(order)}
                  >
                    📚 沉淀到学习资料库
                  </button>
                  {order.reviewGrade ? (
                    <button
                      type="button"
                      className="review-btn is-reopen"
                      disabled={isBusy}
                      onClick={() => void clearGrade(order)}
                    >
                      移除标记
                    </button>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {lightboxShot ? (
        <div
          className="screenshot-lightbox"
          role="dialog"
          aria-label="K 线截图大图"
          onClick={() => setLightboxShot(null)}
        >
          <div className="screenshot-lightbox-body" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="screenshot-lightbox-close"
              onClick={() => setLightboxShot(null)}
            >
              关闭
            </button>
            <img src={`/api/screenshots/${encodeURIComponent(lightboxShot)}`} alt="K 线图大图" />
          </div>
        </div>
      ) : null}
    </div>
  );
}
