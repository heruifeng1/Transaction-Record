"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ordersInTimeRange } from "@/lib/benchmark";
import { chartTrade } from "@/lib/chartTrade";
import OrderTimeline from "@/components/OrderTimeline";
import { rootSymbol } from "@/lib/groupSessions";
import { orderProficiencyTone, proficiencyLabel, proficiencyMap, setupLabelsFromOrder } from "@/lib/proficiency";
import type {
  DictGroup,
  Order,
  ReviewGrade,
  ReviewWindow,
  ReviewWindowSummary,
  Side,
  TrendAlignment,
} from "@/lib/types";
import { ENTRY_SETUP_GROUP_ID } from "@/lib/types";

function signedMoney(value: number | null): string {
  if (value == null) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function fromLocalInput(value: string): string {
  if (!value) return "";
  return value.length === 16 ? `${value}:00` : value;
}

export default function DailyReviewView({
  initialWindows,
  dictGroups,
  initialWindow,
  initialOrders,
  catalogOrders,
}: {
  initialWindows: ReviewWindowSummary[];
  dictGroups: DictGroup[];
  initialWindow: ReviewWindow | null;
  initialOrders: Order[];
  catalogOrders: Order[];
}) {
  const [windows, setWindows] = useState(initialWindows);
  const [selectedId, setSelectedId] = useState(initialWindow?.id ?? "");
  const [windowDetail, setWindowDetail] = useState(initialWindow);
  const [linkedOrders, setLinkedOrders] = useState(initialOrders);
  const [allOrders, setAllOrders] = useState(catalogOrders);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [chartMode, setChartMode] = useState<"all" | "one">("all");
  const [focusId, setFocusId] = useState<string | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);

  const [startTime, setStartTime] = useState("");
  const [endTime, setEndTime] = useState("");
  const [title, setTitle] = useState("");
  const [preview, setPreview] = useState<Order[]>([]);
  const [pickedIds, setPickedIds] = useState<string[]>([]);
  const [narrative, setNarrative] = useState(initialWindow?.marketNarrative ?? "");

  const [techText, setTechText] = useState("");
  const [psyText, setPsyText] = useState("");

  const setupItems = dictGroups.find((g) => g.id === ENTRY_SETUP_GROUP_ID)?.items ?? [];
  const [benchSymbol, setBenchSymbol] = useState("");
  const [benchSide, setBenchSide] = useState<Side>("long");
  const [benchTime, setBenchTime] = useState("");
  const [benchEntry, setBenchEntry] = useState("");
  const [benchTp, setBenchTp] = useState("");
  const [benchSl, setBenchSl] = useState("");
  const [benchQty, setBenchQty] = useState("");
  const [benchSetups, setBenchSetups] = useState<string[]>([]);
  const [benchIdeal, setBenchIdeal] = useState(true);
  const [benchInfer, setBenchInfer] = useState("");
  const [noteDraft, setNoteDraft] = useState({
    background: "",
    description: "",
    improvement: "",
    trendAlignment: null as TrendAlignment | null,
    reviewGrade: null as ReviewGrade | null,
  });

  const proficiency = useMemo(() => proficiencyMap(allOrders), [allOrders]);

  useEffect(() => {
    if (!startTime || !endTime) return;
    const start = fromLocalInput(startTime);
    const end = fromLocalInput(endTime);
    const next = ordersInTimeRange(allOrders, start, end);
    setPreview(next);
    setPickedIds(next.map((order) => order.id));
  }, [startTime, endTime, allOrders]);

  async function refreshList() {
    const res = await fetch("/api/review-windows");
    if (res.ok) setWindows((await res.json()) as ReviewWindowSummary[]);
  }

  async function loadWindow(id: string) {
    const res = await fetch(`/api/review-windows/${encodeURIComponent(id)}`);
    if (!res.ok) {
      setError("加载复盘窗失败");
      return;
    }
    const data = (await res.json()) as { window: ReviewWindow; orders: Order[] };
    setSelectedId(id);
    setWindowDetail(data.window);
    setLinkedOrders(data.orders);
    setNarrative(data.window.marketNarrative);
    setAllOrders((prev) => {
      const map = new Map(prev.map((o) => [o.id, o]));
      for (const order of data.orders) map.set(order.id, order);
      return [...map.values()];
    });
  }

  async function previewRange() {
    setError("");
    if (!startTime || !endTime) {
      setError("先填起止时间");
      return;
    }
    const params = new URLSearchParams({
      startTime: fromLocalInput(startTime),
      endTime: fromLocalInput(endTime),
    });
    const res = await fetch(`/api/review-windows/preview-orders?${params}`);
    if (!res.ok) {
      setError("预览窗口内实盘失败");
      return;
    }
    const orders = (await res.json()) as Order[];
    setPreview(orders);
    setPickedIds(orders.map((o) => o.id));
  }

  async function createWindow() {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/review-windows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          startTime: fromLocalInput(startTime),
          endTime: fromLocalInput(endTime),
          liveOrderIds: pickedIds,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "创建失败");
        return;
      }
      await refreshList();
      await loadWindow(data.id);
      setStatus("复盘窗已创建");
    } finally {
      setBusy(false);
    }
  }

  async function saveNarrative() {
    if (!windowDetail) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/review-windows/${encodeURIComponent(windowDetail.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ marketNarrative: narrative }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "保存失败");
        return;
      }
      setWindowDetail(data);
      setStatus("行情分析已保存");
      await refreshList();
    } finally {
      setBusy(false);
    }
  }

  async function addMistake(kind: "technical" | "psychology") {
    if (!windowDetail) return;
    const text = kind === "technical" ? techText : psyText;
    const res = await fetch(`/api/review-windows/${encodeURIComponent(windowDetail.id)}/mistakes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind, text }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error || "添加失败");
      return;
    }
    if (kind === "technical") setTechText("");
    else setPsyText("");
    await loadWindow(windowDetail.id);
    await refreshList();
  }

  async function removeMistake(mistakeId: string) {
    if (!windowDetail) return;
    await fetch(
      `/api/review-windows/${encodeURIComponent(windowDetail.id)}/mistakes/${encodeURIComponent(mistakeId)}`,
      { method: "DELETE" },
    );
    await loadWindow(windowDetail.id);
    await refreshList();
  }

  async function inferAmounts() {
    setBenchInfer("");
    const params = new URLSearchParams({
      symbol: benchSymbol,
      side: benchSide,
      entryPrice: benchEntry,
      takeProfitPrice: benchTp,
      stopPrice: benchSl,
      quantity: benchQty,
    });
    const res = await fetch(`/api/benchmarks/infer?${params}`);
    const data = await res.json();
    if (!res.ok) {
      setError(data.error || "推算失败");
      return;
    }
    if (data.sampleCount < 3) {
      setBenchInfer(`样本不足（${data.sampleCount} 笔），金额留空可手填`);
      return;
    }
    setBenchInfer(
      `止盈约 ${signedMoney(data.takeProfitAmount)} · 止损约 ${signedMoney(data.stopAmount)} · 点值 ${data.pointValue}（${data.sampleCount} 笔）`,
    );
  }

  async function createBenchmark() {
    if (!windowDetail) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/review-windows/${encodeURIComponent(windowDetail.id)}/benchmarks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          symbol: benchSymbol,
          side: benchSide,
          entryTime: fromLocalInput(benchTime),
          entryPrice: Number(benchEntry),
          takeProfitPrice: Number(benchTp),
          stopPrice: Number(benchSl),
          quantity: benchQty === "" ? null : Number(benchQty),
          customFields: benchSetups.length ? { [ENTRY_SETUP_GROUP_ID]: benchSetups } : {},
          ideal: benchIdeal,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "录入标杆失败");
        return;
      }
      setStatus(data.inferred?.profitInferred != null ? `标杆已保存，推算止盈 ${signedMoney(data.inferred.profitInferred)}` : "标杆已保存");
      await loadWindow(windowDetail.id);
      await refreshList();
    } finally {
      setBusy(false);
    }
  }

  function tradesFor(mode: "all" | "one", orderId: string | null) {
    const source = mode === "one" ? linkedOrders.filter((order) => order.id === orderId) : linkedOrders;
    return source.map((order) => chartTrade(order, { proficiency: orderProficiencyTone(order, proficiency) }));
  }

  function showOnChart(mode: "all" | "one", orderId: string | null) {
    const frame = frameRef.current?.contentWindow;
    if (!frame) return;
    const trades = tradesFor(mode, orderId);
    if (trades.length === 0) return;
    frame.postMessage(
      { type: "journal:focus-order", trade: trades[0], trades },
      window.location.origin,
    );
    frame.postMessage({ type: "journal:panel-visible" }, window.location.origin);
  }

  function selectOrder(order: Order, mode: "all" | "one" = chartMode) {
    setFocusId(order.id);
    setNoteDraft({
      background: order.background,
      description: order.description,
      improvement: order.improvement,
      trendAlignment: order.trendAlignment,
      reviewGrade: order.reviewGrade,
    });
    if (mode === "one") showOnChart("one", order.id);
  }

  async function saveFocusedOrder(archive: boolean) {
    const order = linkedOrders.find((item) => item.id === focusId);
    if (!order) return;
    if (
      archive &&
      order.source !== "benchmark" &&
      noteDraft.reviewGrade !== "skip_be" &&
      noteDraft.reviewGrade !== "skip" &&
      !noteDraft.trendAlignment
    ) {
      setError("归档前先选顺势或逆势");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...noteDraft,
          reviewed: archive ? true : order.reviewed,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "保存这笔复盘失败");
        return;
      }
      const saved = data as Order;
      setLinkedOrders((prev) => prev.map((item) => (item.id === saved.id ? saved : item)));
      setAllOrders((prev) => prev.map((item) => (item.id === saved.id ? saved : item)));
      setStatus(archive ? `#${saved.tradeNumber} 已归档` : `#${saved.tradeNumber} 复盘已保存`);
    } finally {
      setBusy(false);
    }
  }

  const focusOrder = linkedOrders.find((order) => order.id === focusId) ?? null;

  useEffect(() => {
    if (!windowDetail) return;
    showOnChart(chartMode, focusId);
    // 窗口或订单列表变化后重画。单笔切换由按钮和点选直接触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [windowDetail?.id, linkedOrders]);

  const idealIds = new Set(
    (windowDetail?.orderLinks ?? []).filter((link) => link.mark === "ideal").map((link) => link.orderId),
  );

  return (
    <div className="review-page">
      <header className="analytics-header">
        <div>
          <h1>日度复盘</h1>
          <p className="analytics-sub">手划交易密集区间，写行情与对错，并录入后视镜标杆订单。标杆不进入正期望。</p>
        </div>
      </header>
      {error ? <p className="status error">{error}</p> : null}
      {status ? <p className="status">{status}</p> : null}

      <section className="analytics-card">
        <h3>新建复盘窗</h3>
        <OrderTimeline
          orders={allOrders}
          startTime={startTime}
          endTime={endTime}
          onRangeChange={(start, end) => {
            setStartTime(start);
            setEndTime(end);
            setStatus(`已划定 ${start.replace("T", " ")} ~ ${end.replace("T", " ")}`);
          }}
        />
        <div className="review-form-grid">
          <label>
            开始
            <input type="datetime-local" value={startTime} onChange={(e) => setStartTime(e.target.value)} />
          </label>
          <label>
            结束
            <input type="datetime-local" value={endTime} onChange={(e) => setEndTime(e.target.value)} />
          </label>
          <label>
            标题（可空）
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例如 夜盘 MES 密集段" />
          </label>
        </div>
        <div className="review-actions">
          <button type="button" className="ghost" onClick={() => void previewRange()}>
            列出窗口内实盘
          </button>
          <button type="button" className="review-btn is-confirm" disabled={busy} onClick={() => void createWindow()}>
            创建复盘窗
          </button>
        </div>
        {preview.length > 0 ? (
          <ul className="review-pick-list">
            {preview.map((order) => (
              <li key={order.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={pickedIds.includes(order.id)}
                    onChange={(e) => {
                      setPickedIds((prev) =>
                        e.target.checked ? [...prev, order.id] : prev.filter((id) => id !== order.id),
                      );
                    }}
                  />
                  #{order.tradeNumber} {rootSymbol(order.symbol)} {order.side === "long" ? "多" : "空"} {order.entryTime.replace("T", " ")} {signedMoney(order.profit)}
                </label>
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <div className="review-layout">
        <aside className="review-list">
          {windows.length === 0 ? <p className="analytics-empty">还没有复盘窗。</p> : null}
          {windows.map((item) => (
            <button
              key={item.id}
              type="button"
              className={item.id === selectedId ? "review-window-item is-active" : "review-window-item"}
              onClick={() => void loadWindow(item.id)}
            >
              <strong>{item.title || item.startTime.slice(0, 16)}</strong>
              <span>
                {item.startTime.replace("T", " ").slice(0, 16)} ~ {item.endTime.replace("T", " ").slice(0, 16)}
              </span>
              <span>
                实盘 {item.liveCount} · 标杆 {item.benchmarkCount} · 技术错 {item.technicalCount} · 心态错 {item.psychologyCount}
              </span>
            </button>
          ))}
        </aside>

        <div className="review-detail">
          {!windowDetail ? (
            <p className="analytics-empty">选择或创建一个复盘窗。</p>
          ) : (
            <>
              <section className="analytics-card">
                <h3>行情分析</h3>
                <textarea
                  rows={6}
                  value={narrative}
                  onChange={(e) => setNarrative(e.target.value)}
                  placeholder="这段密集行情怎么走的，对你后续积累重要的结构写在这里。"
                />
                <button type="button" className="ghost" disabled={busy} onClick={() => void saveNarrative()}>
                  保存行情
                </button>
              </section>

              <div className="review-two-col">
                <section className="analytics-card">
                  <h3>技术错误</h3>
                  <ul>
                    {windowDetail.mistakes.filter((m) => m.kind === "technical").map((m) => (
                      <li key={m.id}>
                        {m.text}{" "}
                        <button type="button" className="ghost" onClick={() => void removeMistake(m.id)}>
                          删
                        </button>
                      </li>
                    ))}
                  </ul>
                  <textarea rows={3} value={techText} onChange={(e) => setTechText(e.target.value)} />
                  <button type="button" className="ghost" onClick={() => void addMistake("technical")}>
                    追加
                  </button>
                </section>
                <section className="analytics-card">
                  <h3>心态错误</h3>
                  <ul>
                    {windowDetail.mistakes.filter((m) => m.kind === "psychology").map((m) => (
                      <li key={m.id}>
                        {m.text}{" "}
                        <button type="button" className="ghost" onClick={() => void removeMistake(m.id)}>
                          删
                        </button>
                      </li>
                    ))}
                  </ul>
                  <textarea rows={3} value={psyText} onChange={(e) => setPsyText(e.target.value)} />
                  <button type="button" className="ghost" onClick={() => void addMistake("psychology")}>
                    追加
                  </button>
                </section>
              </div>

              <section className="analytics-card review-board">
                <div className="analytics-card-head">
                  <h3>订单与图表</h3>
                  <div className="review-actions">
                    <button
                      type="button"
                      className={chartMode === "all" ? "review-btn is-confirm" : "ghost"}
                      onClick={() => {
                        setChartMode("all");
                        showOnChart("all", focusId);
                      }}
                    >
                      全部订单
                    </button>
                    <button
                      type="button"
                      className={chartMode === "one" ? "review-btn is-confirm" : "ghost"}
                      onClick={() => {
                        const nextId = focusId ?? linkedOrders[0]?.id ?? null;
                        setChartMode("one");
                        setFocusId(nextId);
                        const next = linkedOrders.find((order) => order.id === nextId);
                        if (next) selectOrder(next, "one");
                        else showOnChart("one", nextId);
                      }}
                    >
                      单笔分析
                    </button>
                  </div>
                </div>
                <div className="review-board-grid">
                  <div className="review-board-orders">
                    <ul className="review-pick-list">
                      {linkedOrders.map((order) => {
                        const tone = orderProficiencyTone(order, proficiency);
                        const active = order.id === focusId;
                        return (
                          <li key={order.id}>
                            <button
                              type="button"
                              className={active ? "review-order-btn is-active" : "review-order-btn"}
                              onClick={() => selectOrder(order, chartMode)}
                            >
                              <span>
                                {order.source === "benchmark" ? "标杆 · " : ""}
                                {idealIds.has(order.id) ? "理想 · " : ""}
                                #{order.tradeNumber} {rootSymbol(order.symbol)} {order.side === "long" ? "多" : "空"}
                              </span>
                              <span>
                                {order.entryTime.replace("T", " ").slice(5, 16)} ·{" "}
                                {order.source === "benchmark" ? signedMoney(order.profitInferred) : signedMoney(order.profit)}
                                {order.source === "benchmark" ? " · 标杆" : order.reviewed ? " · 已归档" : " · 未归档"}
                                {order.source !== "benchmark" && setupLabelsFromOrder(order).length > 0
                                  ? ` · 形态${proficiencyLabel(tone)}`
                                  : ""}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    {focusOrder ? (
                      <div className="review-order-form">
                        <strong>
                          {chartMode === "one" ? "这笔复盘" : "顺手复盘"} · #{focusOrder.tradeNumber}
                        </strong>
                        <div className="review-actions">
                          <button
                            type="button"
                            className={noteDraft.trendAlignment === "with_trend" ? "review-btn is-confirm" : "ghost"}
                            onClick={() => setNoteDraft((prev) => ({ ...prev, trendAlignment: "with_trend" }))}
                          >
                            顺势
                          </button>
                          <button
                            type="button"
                            className={noteDraft.trendAlignment === "counter_trend" ? "review-btn is-confirm" : "ghost"}
                            onClick={() => setNoteDraft((prev) => ({ ...prev, trendAlignment: "counter_trend" }))}
                          >
                            逆势
                          </button>
                          <button
                            type="button"
                            className={noteDraft.reviewGrade === "a_plus" ? "review-btn is-confirm" : "ghost"}
                            onClick={() =>
                              setNoteDraft((prev) => ({
                                ...prev,
                                reviewGrade: prev.reviewGrade === "a_plus" ? null : "a_plus",
                              }))
                            }
                          >
                            A+
                          </button>
                          <button
                            type="button"
                            className={noteDraft.reviewGrade === "red_flag" ? "review-btn is-confirm" : "ghost"}
                            onClick={() =>
                              setNoteDraft((prev) => ({
                                ...prev,
                                reviewGrade: prev.reviewGrade === "red_flag" ? null : "red_flag",
                              }))
                            }
                          >
                            红牌
                          </button>
                        </div>
                        <label>
                          市场背景
                          <textarea
                            rows={2}
                            value={noteDraft.background}
                            onChange={(e) => setNoteDraft((prev) => ({ ...prev, background: e.target.value }))}
                          />
                        </label>
                        <label>
                          入场依据
                          <textarea
                            rows={2}
                            value={noteDraft.description}
                            onChange={(e) => setNoteDraft((prev) => ({ ...prev, description: e.target.value }))}
                          />
                        </label>
                        <label>
                          复盘改进
                          <textarea
                            rows={2}
                            value={noteDraft.improvement}
                            onChange={(e) => setNoteDraft((prev) => ({ ...prev, improvement: e.target.value }))}
                          />
                        </label>
                        <div className="review-actions">
                          <button type="button" className="ghost" disabled={busy} onClick={() => void saveFocusedOrder(false)}>
                            保存这笔
                          </button>
                          <button
                            type="button"
                            className="review-btn is-confirm"
                            disabled={busy || focusOrder.reviewed}
                            onClick={() => void saveFocusedOrder(true)}
                          >
                            {focusOrder.reviewed ? "已归档" : "确认归档"}
                          </button>
                          {chartMode === "all" ? (
                            <button
                              type="button"
                              className="ghost"
                              onClick={() => {
                                setChartMode("one");
                                selectOrder(focusOrder, "one");
                              }}
                            >
                              只看这笔
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : (
                      <p className="analytics-empty">点一笔订单，就可以在旁边把这笔复盘写完。</p>
                    )}
                  </div>
                  <iframe
                    ref={frameRef}
                    className="review-chart-frame"
                    title="复盘图表"
                    src="/chart/static/market_chart.html"
                    onLoad={() => showOnChart(chartMode, focusId)}
                  />
                </div>
              </section>

              <section className="analytics-card">
                <h3>标杆订单</h3>
                <p className="analytics-card-sub">只需价格和大致时间。时间不准，只用于回显。金额由同品种实盘点值推算。</p>
                <div className="review-form-grid">
                  <label>
                    品种
                    <input value={benchSymbol} onChange={(e) => setBenchSymbol(e.target.value)} placeholder="MES" />
                  </label>
                  <label>
                    方向
                    <select value={benchSide} onChange={(e) => setBenchSide(e.target.value as Side)}>
                      <option value="long">多</option>
                      <option value="short">空</option>
                    </select>
                  </label>
                  <label>
                    近似入场时间
                    <input type="datetime-local" value={benchTime} onChange={(e) => setBenchTime(e.target.value)} />
                  </label>
                  <label>
                    入场价
                    <input value={benchEntry} onChange={(e) => setBenchEntry(e.target.value)} />
                  </label>
                  <label>
                    止盈价
                    <input value={benchTp} onChange={(e) => setBenchTp(e.target.value)} />
                  </label>
                  <label>
                    止损价
                    <input value={benchSl} onChange={(e) => setBenchSl(e.target.value)} />
                  </label>
                  <label>
                    手数（可空）
                    <input value={benchQty} onChange={(e) => setBenchQty(e.target.value)} />
                  </label>
                </div>
                <div className="review-setup-picks">
                  {setupItems.map((item) => (
                    <label key={item.id}>
                      <input
                        type="checkbox"
                        checked={benchSetups.includes(item.label)}
                        onChange={(e) => {
                          setBenchSetups((prev) =>
                            e.target.checked ? [...prev, item.label] : prev.filter((label) => label !== item.label),
                          );
                        }}
                      />
                      {item.label}
                    </label>
                  ))}
                </div>
                <label className="review-ideal">
                  <input type="checkbox" checked={benchIdeal} onChange={(e) => setBenchIdeal(e.target.checked)} />
                  理想标杆（后视镜里当天该拿的单）
                </label>
                <div className="review-actions">
                  <button type="button" className="ghost" onClick={() => void inferAmounts()}>
                    按历史推算金额
                  </button>
                  <button type="button" className="review-btn is-confirm" disabled={busy} onClick={() => void createBenchmark()}>
                    保存标杆
                  </button>
                </div>
                {benchInfer ? <p className="status">{benchInfer}</p> : null}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
