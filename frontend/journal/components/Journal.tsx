"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { JOURNAL_COLUMNS, type JournalColumnId } from "@/lib/columns";
import { groupOrdersIntoSessions, rootSymbol, type SessionOrderRow } from "@/lib/groupSessions";
import type { OrderImportDecisions, OrderImportPreview } from "@/lib/importDiff";
import type { Order, TradeStyle } from "@/lib/types";
import ImportConflictModal, {
  type ImportModalState,
  type KlineBlockDecision,
  type KlineImportPreview,
} from "./ImportConflictModal";

interface ImportResult {
  imported: number;
  inserted: number;
  updated: number;
  skipped?: number;
  positions: number;
}

function formatMoney(value: number | null): string {
  if (value == null) return "";
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatSignedMoney(value: number | null): string {
  if (value == null) return "";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatSessionClock(iso: string, sessionStartDate: string): string {
  const datePart = iso.slice(0, 10);
  const timePart = iso.slice(11, 19);
  if (datePart === sessionStartDate) return timePart;
  const sMs = Date.parse(`${sessionStartDate}T00:00:00Z`);
  const dMs = Date.parse(`${datePart}T00:00:00Z`);
  if (Math.round((dMs - sMs) / 86400000) === 1) return `次日 ${timePart}`;
  return `${datePart.slice(5)} ${timePart}`;
}

function moneyClass(value: number | null): string | undefined {
  if (value == null || value === 0) return undefined;
  return value < 0 ? "down" : "up";
}

function formatCount(value: number | null): string {
  if (value == null) return "";
  return String(value);
}

function formatTime(value: string): string {
  return value.replace("T", " ");
}

function sideLabel(side: Order["side"]): string {
  return side === "long" ? "多头" : "空头";
}

function tradeEpoch(value: string): number {
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  if (hasZone) return Date.parse(value);
  // 成交单时间按图表时区（北京时间）理解。当成 UTC 会在图上晚 8 小时，01:03 会落到 09:03。
  return Date.parse(`${value}+08:00`);
}

function chartTrade(order: Order) {
  return {
    symbol: order.symbol,
    side: order.side,
    tradeNumber: order.tradeNumber,
    quantity: order.quantity,
    role: order.role,
    entryTime: tradeEpoch(order.entryTime),
    exitTime: tradeEpoch(order.exitTime),
    entryPrice: order.entryPrice,
    exitPrice: order.exitPrice,
    pnl: order.profit,
  };
}

const COLUMNS = JOURNAL_COLUMNS;
type ColumnId = JournalColumnId;

export default function Journal({
  initialOrders,
  initialVisibleIds,
}: {
  initialOrders: Order[];
  initialVisibleIds: ColumnId[];
}) {
  const router = useRouter();
  const [orders, setOrders] = useState(initialOrders);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [importModal, setImportModal] = useState<ImportModalState | null>(null);
  const [chartMounted, setChartMounted] = useState(false);
  const [chartOpen, setChartOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [account, setAccount] = useState("");
  const [styleFilter, setStyleFilter] = useState<"" | TradeStyle>("");
  const [newestFirst, setNewestFirst] = useState(true);
  const [collapsedSessions, setCollapsedSessions] = useState<Record<string, boolean>>({});
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [visibleIds, setVisibleIds] = useState<ColumnId[]>(initialVisibleIds);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const columnPickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOrders(initialOrders);
  }, [initialOrders]);

  useEffect(() => {
    setVisibleIds(initialVisibleIds);
  }, [initialVisibleIds]);

  useEffect(() => {
    localStorage.removeItem("journal-visible-columns");
  }, []);

  useEffect(() => {
    if (!columnsOpen) return;
    function onPointerDown(event: MouseEvent) {
      if (!columnPickerRef.current?.contains(event.target as Node)) setColumnsOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [columnsOpen]);

  const visibleColumns = useMemo(
    () => COLUMNS.filter((column) => visibleIds.includes(column.id)),
    [visibleIds],
  );

  const activeOrder = orders.find((order) => order.id === activeId) ?? null;

  function positionOrders(order: Order): Order[] {
    return orders
      .filter((item) => item.positionId === order.positionId)
      .sort((a, b) => {
        const byTime = a.entryTime.localeCompare(b.entryTime);
        if (byTime !== 0) return byTime;
        return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
      });
  }

  function postTrade(order: Order) {
    const frame = frameRef.current?.contentWindow;
    if (!frame) return;
    const trades = positionOrders(order).map(chartTrade);
    frame.postMessage(
      { type: "journal:focus-order", trade: trades[0] ?? chartTrade(order), trades },
      window.location.origin,
    );
    frame.postMessage({ type: "journal:panel-visible" }, window.location.origin);
  }

  function openOrder(order: Order) {
    setChartMounted(true);
    setChartOpen(true);
    setActiveId(order.id);
  }

  useEffect(() => {
    if (!chartOpen || !activeOrder) return;
    postTrade(activeOrder);
  }, [chartOpen, activeOrder]);

  const accounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const order of orders) {
      const name = order.account || "未填账户";
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [orders]);
  const selectedAccount = accounts.some(([name]) => name === account) ? account : "";

  const byId = useMemo(() => new Map(orders.map((order) => [order.id, order])), [orders]);
  const filteredOrders = useMemo(
    () =>
      orders.filter((order) => {
        const name = order.account || "未填账户";
        if (selectedAccount && name !== selectedAccount) return false;
        if (styleFilter && order.tradeStyle !== styleFilter) return false;
        return true;
      }),
    [orders, selectedAccount, styleFilter],
  );

  const sessions = useMemo(() => {
    const grouped = groupOrdersIntoSessions(filteredOrders);
    return newestFirst ? grouped : [...grouped].reverse();
  }, [filteredOrders, newestFirst]);

  const overview = useMemo(() => {
    let netProfit = 0;
    let winCount = 0;
    let lossCount = 0;
    let scalpCount = 0;
    let swingCount = 0;
    const posSet = new Set<string>();
    for (const order of filteredOrders) {
      netProfit += order.profit ?? 0;
      if (order.profit != null && order.profit !== 0) {
        if (order.profit > 0) winCount += 1;
        else lossCount += 1;
      }
      if (order.tradeStyle === "swing") swingCount += 1;
      else scalpCount += 1;
      posSet.add(order.positionId);
    }
    const decided = winCount + lossCount;
    return {
      orderCount: filteredOrders.length,
      positionCount: posSet.size,
      netProfit: Math.round(netProfit * 100) / 100,
      winRate: decided > 0 ? Math.round((winCount / decided) * 100) : null,
      scalpCount,
      swingCount,
    };
  }, [filteredOrders]);

  const allCollapsed = sessions.length > 0 && sessions.every((s) => !!collapsedSessions[s.sessionId]);

  function toggleAllSessions() {
    if (allCollapsed) {
      setCollapsedSessions({});
      return;
    }
    const next: Record<string, boolean> = {};
    for (const s of sessions) next[s.sessionId] = true;
    setCollapsedSessions(next);
  }

  function jumpToSession(sessionId: string) {
    setCollapsedSessions((prev) => ({ ...prev, [sessionId]: false }));
    requestAnimationFrame(() => {
      document.getElementById(sessionId)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError("");
    setStatus("正在分析历史重叠与时间块…");
    const body = new FormData();
    body.set("file", file);
    try {
      const response = await fetch("/api/orders/import/preview", { method: "POST", body });
      const payload = (await response.json()) as OrderImportPreview & { error?: string };
      if (!response.ok) throw new Error(payload.error || "预览失败");
      setStatus("");
      setImportModal({ kind: "orders", file, fileName: file.name, preview: payload });
    } catch (reason) {
      setStatus("");
      setError(reason instanceof Error ? reason.message : "预览失败");
    } finally {
      setBusy(false);
    }
  }

  async function onKlineFile(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    setError("");
    setStatus("正在分析 K 线重叠与时间块…");
    try {
      const content = await file.text();
      const response = await fetch("/chart/api/kline/import/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      });
      const payload = (await response.json()) as KlineImportPreview & { s?: string; errmsg?: string };
      if (!response.ok || payload.s === "error") {
        throw new Error(payload.errmsg || "K 线预览失败");
      }
      setStatus("");
      setImportModal({ kind: "kline", content, fileName: file.name, preview: payload });
    } catch (reason) {
      setStatus("");
      setError(reason instanceof Error ? reason.message : "K 线预览失败");
    } finally {
      setBusy(false);
    }
  }

  async function confirmOrdersImport(file: File, decisions: OrderImportDecisions) {
    setBusy(true);
    setError("");
    setStatus("正在增量导入成交记录…");
    const body = new FormData();
    body.set("file", file);
    body.set("decisions", JSON.stringify(decisions));
    try {
      const response = await fetch("/api/orders/import/commit", { method: "POST", body });
      const payload = (await response.json()) as ImportResult & { error?: string };
      if (!response.ok) throw new Error(payload.error || "导入失败");
      setImportModal(null);
      setStatus(
        `增量导入完成：新增 ${payload.inserted}，更新 ${payload.updated}，跳过 ${payload.skipped ?? 0}（涉及头寸 ${payload.positions} 个）`,
      );
      router.refresh();
    } catch (reason) {
      setStatus("");
      setError(reason instanceof Error ? reason.message : "导入失败");
    } finally {
      setBusy(false);
    }
  }

  async function confirmKlineImport(content: string, blockDecisions: Record<string, KlineBlockDecision>) {
    setBusy(true);
    setError("");
    setStatus("正在合并 K 线历史文件…");
    try {
      const response = await fetch("/chart/api/kline/import/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, blockDecisions }),
      });
      const payload = (await response.json()) as {
        s?: string;
        errmsg?: string;
        inserted?: number;
        overwritten?: number;
        skipped?: number;
        totalBars?: number;
      };
      if (!response.ok || payload.s === "error") {
        throw new Error(payload.errmsg || "K 线导入失败");
      }
      setImportModal(null);
      setStatus(
        `K 线合并完成：新增 ${payload.inserted ?? 0} 根，覆盖 ${payload.overwritten ?? 0} 根，跳过 ${payload.skipped ?? 0} 根，总计 ${payload.totalBars ?? 0} 根`,
      );
    } catch (reason) {
      setStatus("");
      setError(reason instanceof Error ? reason.message : "K 线导入失败");
    } finally {
      setBusy(false);
    }
  }

  async function saveNotes(order: Order, target: HTMLTextAreaElement) {
    const row = target.closest("tr");
    const description =
      row?.querySelector<HTMLTextAreaElement>('[data-field="description"]')?.value ?? order.description;
    const improvement =
      row?.querySelector<HTMLTextAreaElement>('[data-field="improvement"]')?.value ?? order.improvement;
    if (description === order.description && improvement === order.improvement) return;
    const next = orders.map((item) =>
      item.id === order.id ? { ...item, description, improvement } : item,
    );
    setOrders(next);
    const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description, improvement }),
    });
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      setError(payload.error || "保存失败");
      setOrders(orders);
    }
  }

  async function toggleTradeStyle(order: Order) {
    const nextStyle: TradeStyle = order.tradeStyle === "swing" ? "scalp" : "swing";
    const previous = orders;
    setError("");
    setOrders(previous.map((item) => (item.id === order.id ? { ...item, tradeStyle: nextStyle } : item)));
    const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tradeStyle: nextStyle }),
    });
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      setError(payload.error || "类型更新失败");
      setOrders(previous);
    }
  }

  function orderColumns(ids: ColumnId[]): ColumnId[] {
    return COLUMNS.map((column) => column.id).filter((id) => ids.includes(id));
  }

  async function persistColumns(next: ColumnId[], previous: ColumnId[]) {
    setVisibleIds(next);
    const response = await fetch("/api/columns", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ columns: next }),
    });
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      setError(payload.error || "列显示保存失败");
      setVisibleIds(previous);
    }
  }

  function toggleColumn(id: ColumnId) {
    const previous = visibleIds;
    const next = previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id];
    void persistColumns(orderColumns(next), previous);
  }

  function renderCell(columnId: ColumnId, row: SessionOrderRow, linked: Order | undefined, sessionStartDate: string) {
    const { order } = row;
    switch (columnId) {
      case "role":
        return (
          <td key={columnId}>
            {order.role === "add" ? (
              <span className="add-branch">
                └ <span className="badge">加仓</span>
              </span>
            ) : (
              <span>
                开仓
                {row.isMultiLeg ? (
                  <span className="pos-summary-tag" title={`同头寸共 ${row.positionLegCount} 笔`}>
                    {row.positionLegCount}笔 · {formatSignedMoney(row.positionProfit)}
                  </span>
                ) : null}
              </span>
            )}
          </td>
        );
      case "tradeStyle":
        return (
          <td key={columnId} onClick={(event) => event.stopPropagation()}>
            <button
              type="button"
              className={order.tradeStyle === "swing" ? "style-pill is-swing" : "style-pill is-scalp"}
              title="点击切换 Scalp / 波段"
              onClick={() => void toggleTradeStyle(order)}
            >
              {order.tradeStyle === "swing" ? "波段" : "Scalp"}
            </button>
          </td>
        );
      case "tradeNumber":
        return <td key={columnId}>#{order.tradeNumber}</td>;
      case "quantity":
        return <td key={columnId}>{formatCount(order.quantity)}</td>;
      case "entryPrice":
        return <td key={columnId}>{order.entryPrice ?? ""}</td>;
      case "exitPrice":
        return <td key={columnId}>{order.exitPrice ?? ""}</td>;
      case "entryTime":
        return (
          <td key={columnId} title={formatTime(order.entryTime)}>
            {formatSessionClock(order.entryTime, sessionStartDate)}
          </td>
        );
      case "exitTime":
        return (
          <td key={columnId} title={formatTime(order.exitTime)}>
            {formatSessionClock(order.exitTime, sessionStartDate)}
          </td>
        );
      case "profit":
        return (
          <td key={columnId} className={moneyClass(order.profit)}>
            {formatMoney(order.profit)}
          </td>
        );
      case "cumulativeNet":
        return (
          <td key={columnId} className={moneyClass(order.cumulativeNet)}>
            {formatMoney(order.cumulativeNet)}
          </td>
        );
      case "commission":
        return <td key={columnId}>{formatMoney(order.commission)}</td>;
      case "clearingFee":
        return <td key={columnId}>{formatMoney(order.clearingFee)}</td>;
      case "exchangeFee":
        return <td key={columnId}>{formatMoney(order.exchangeFee)}</td>;
      case "ipFee":
        return <td key={columnId}>{formatMoney(order.ipFee)}</td>;
      case "nfaFee":
        return <td key={columnId}>{formatMoney(order.nfaFee)}</td>;
      case "mae":
        return <td key={columnId}>{formatMoney(order.mae)}</td>;
      case "mfe":
        return <td key={columnId}>{formatMoney(order.mfe)}</td>;
      case "etd":
        return <td key={columnId}>{formatMoney(order.etd)}</td>;
      case "bars":
        return <td key={columnId}>{formatCount(order.bars)}</td>;
      case "link":
        return (
          <td key={columnId} className="link">
            {linked ? `开仓 #${linked.tradeNumber}` : ""}
          </td>
        );
      case "description":
        return (
          <td key={columnId} className="notes" onClick={(event) => event.stopPropagation()}>
            <textarea
              data-field="description"
              className={order.description.trim() ? "has-content" : undefined}
              aria-label={`描述 ${order.tradeNumber}`}
              defaultValue={order.description}
              key={`${order.id}:description:${order.description}`}
              onBlur={(event) => {
                void saveNotes(order, event.target);
              }}
            />
          </td>
        );
      case "improvement":
        return (
          <td key={columnId} className="notes" onClick={(event) => event.stopPropagation()}>
            <textarea
              data-field="improvement"
              name={`improvement:${order.id}`}
              className={order.improvement.trim() ? "has-content" : undefined}
              aria-label={`改进 ${order.tradeNumber}`}
              defaultValue={order.improvement}
              key={`${order.id}:improvement:${order.improvement}`}
              onBlur={(event) => {
                void saveNotes(order, event.target);
              }}
            />
          </td>
        );
    }
  }

  return (
    <div className="journal-shell">
    <div className="journal">
      <form className="toolbar" onSubmit={(event) => event.preventDefault()}>
        <label className="file">
          <input
            type="file"
            accept=".xlsx,.xls"
            disabled={busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              void onFile(file);
            }}
          />
          <span>{busy ? "处理中…" : "上传成交 Excel"}</span>
        </label>
        <label className="file file-secondary">
          <input
            type="file"
            accept=".txt"
            disabled={busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              void onKlineFile(file);
            }}
          />
          <span>导入 K 线数据</span>
        </label>
        <label className="account-filter">
          账户
          <select
            aria-label="按账户筛选"
            value={selectedAccount}
            onChange={(event) => setAccount(event.target.value)}
          >
            <option value="">全部（{orders.length}）</option>
            {accounts.map(([name, count]) => (
              <option key={name} value={name}>
                {name}（{count}）
              </option>
            ))}
          </select>
        </label>
        <label className="account-filter">
          类型
          <select
            aria-label="按类型筛选"
            value={styleFilter}
            onChange={(event) => setStyleFilter(event.target.value as "" | TradeStyle)}
          >
            <option value="">全部</option>
            <option value="scalp">Scalp</option>
            <option value="swing">波段</option>
          </select>
        </label>
        <div className="column-picker" ref={columnPickerRef}>
          <button
            type="button"
            className="ghost"
            aria-expanded={columnsOpen}
            aria-haspopup="true"
            onClick={() => setColumnsOpen((open) => !open)}
          >
            显示列
          </button>
          {columnsOpen ? (
            <div className="column-panel" role="group" aria-label="显示列">
              <div className="column-panel-actions">
                <button type="button" onClick={() => void persistColumns(COLUMNS.map((column) => column.id), visibleIds)}>
                  全部显示
                </button>
              </div>
              {COLUMNS.map((column) => (
                <label key={column.id}>
                  <input
                    type="checkbox"
                    checked={visibleIds.includes(column.id)}
                    onChange={() => toggleColumn(column.id)}
                  />
                  {column.label}
                </label>
              ))}
            </div>
          ) : null}
        </div>
        {sessions.length > 0 ? (
          <>
            <button type="button" className="ghost" onClick={() => setNewestFirst((v) => !v)}>
              {newestFirst ? "最新时段在前" : "最早时段在前"}
            </button>
            <button type="button" className="ghost" onClick={toggleAllSessions}>
              {allCollapsed ? "全部展开" : "全部折叠"}
            </button>
          </>
        ) : null}
        <span className={error ? "status error" : "status"}>{error || status}</span>
      </form>

      {filteredOrders.length > 0 ? (
        <div className="journal-summary" aria-label="筛选交易总览">
          <div className="kpi-card">
            <span className="kpi-label">总净盈亏</span>
            <span className={`kpi-value ${moneyClass(overview.netProfit) ?? ""}`}>
              {formatSignedMoney(overview.netProfit)}
            </span>
            <span className="kpi-sub">
              {sessions.length} 个时段 · {overview.positionCount} 个头寸
            </span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">成交笔数 / 胜率</span>
            <span className="kpi-value">
              {overview.orderCount} 笔{overview.winRate != null ? ` · ${overview.winRate}%` : ""}
            </span>
            <span className="kpi-sub">按平仓单统计</span>
          </div>
          <div className="kpi-card">
            <span className="kpi-label">风格分布</span>
            <span className="kpi-value">
              Scalp {overview.scalpCount} / 波段 {overview.swingCount}
            </span>
            <span className="kpi-sub">点击表中标签可随时微调</span>
          </div>
        </div>
      ) : null}

      {sessions.length > 1 ? (
        <nav className="session-nav" aria-label="交易时段快速跳转">
          <span className="session-nav-label">快速跳转：</span>
          {sessions.map((session) => (
            <button
              type="button"
              key={session.sessionId}
              className="session-chip"
              onClick={() => jumpToSession(session.sessionId)}
            >
              <span>{session.shortLabel}</span>
              <span className="muted">{session.orderCount}笔</span>
              <span className={moneyClass(session.netProfit)}>
                {formatSignedMoney(session.netProfit)}
              </span>
            </button>
          ))}
        </nav>
      ) : null}

      {orders.length === 0 ? (
        <p className="empty">还没有订单。上传 NinjaTrader 成交网格导出的 Excel。</p>
      ) : sessions.length === 0 ? (
        <p className="empty">没有符合筛选条件的订单。</p>
      ) : (
        sessions.map((session) => {
          const isCollapsed = !!collapsedSessions[session.sessionId];
          return (
            <section className="session-card" id={session.sessionId} key={session.sessionId}>
              <button
                type="button"
                className={isCollapsed ? "session-header is-collapsed" : "session-header"}
                aria-expanded={!isCollapsed}
                onClick={() =>
                  setCollapsedSessions((prev) => ({
                    ...prev,
                    [session.sessionId]: !isCollapsed,
                  }))
                }
              >
                <div className="session-header-left">
                  <span className="session-chevron">{isCollapsed ? "▶" : "▼"}</span>
                  <span className="session-title">{session.label}</span>
                  {session.densityTag ? (
                    <span
                      className={
                        session.densityTag === "密集" ? "density-tag is-dense" : "density-tag is-sparse"
                      }
                    >
                      {session.densityTag}
                    </span>
                  ) : null}
                  <span className="session-time-range">
                    {session.timeRangeText}（{session.durationText}）
                  </span>
                  {session.symbols.map((sym) => (
                    <span className="sym-chip" key={sym}>
                      {sym}
                    </span>
                  ))}
                  {!selectedAccount ? (
                    <span className="session-account">{session.accounts.join(" / ")}</span>
                  ) : null}
                </div>
                <div className="session-header-right">
                  <span>
                    {session.orderCount} 笔 · {session.positionCount} 头寸
                  </span>
                  {session.winRate != null ? <span>胜率 {session.winRate}%</span> : null}
                  <span>
                    Scalp {session.scalpCount} / 波段 {session.swingCount}
                  </span>
                  <span className={`session-pnl ${moneyClass(session.netProfit) ?? ""}`}>
                    {formatSignedMoney(session.netProfit)}
                  </span>
                </div>
              </button>

              {!isCollapsed ? (
                <div className="session-table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>合约 / 方向</th>
                        {visibleColumns.map((column) => (
                          <th key={column.id}>{column.label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {session.rows.map((row) => {
                        const { order } = row;
                        const linked = order.linkedOrderId ? byId.get(order.linkedOrderId) : undefined;
                        const rowClass = [
                          "order-row",
                          order.id === activeId ? "is-active" : "",
                          row.isPositionStart ? "row-pos-start" : "",
                          row.positionStripe === 1 ? "row-pos-alt" : "",
                          row.isMultiLeg ? "row-multi-leg" : "",
                        ]
                          .filter(Boolean)
                          .join(" ");
                        return (
                          <tr key={order.id} className={rowClass} onClick={() => openOrder(order)}>
                            <td
                              className="instrument-cell"
                              title={`${order.symbol} · ${order.account || "未填账户"}`}
                            >
                              <span className="sym-pill">{rootSymbol(order.symbol)}</span>
                              <span className={order.side === "long" ? "side-tag is-long" : "side-tag is-short"}>
                                {order.side === "long" ? "多" : "空"}
                              </span>
                            </td>
                            {visibleColumns.map((column) =>
                              renderCell(column.id, row, linked, session.startDate),
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </section>
          );
        })
      )}
    </div>
    {chartMounted ? (
      <aside className={chartOpen ? "chart-drawer" : "chart-drawer is-closed"} aria-hidden={!chartOpen}>
        <header>
          <span>
            {activeOrder
              ? `#${activeOrder.tradeNumber} ${activeOrder.symbol} ${sideLabel(activeOrder.side)}${positionOrders(activeOrder).length > 1 ? ` · 本头寸 ${positionOrders(activeOrder).length} 笔` : ""}`
              : "图表"}
          </span>
          <button type="button" onClick={() => setChartOpen(false)}>关闭</button>
        </header>
        <iframe
          ref={frameRef}
          title="这笔订单的图表"
          src="/chart/static/market_chart.html"
          onLoad={() => {
            if (activeOrder) postTrade(activeOrder);
          }}
        />
      </aside>
    ) : null}
    {importModal ? (
      <ImportConflictModal
        state={importModal}
        busy={busy}
        onCancel={() => setImportModal(null)}
        onConfirmOrders={confirmOrdersImport}
        onConfirmKline={confirmKlineImport}
      />
    ) : null}
    </div>
  );
}
