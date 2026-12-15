"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { JOURNAL_COLUMNS, type JournalColumnId } from "@/lib/columns";
import { analyzeOrderEfficiency } from "@/lib/efficiency";
import {
  BREAKEVEN_PROFIT_THRESHOLD,
  groupOrdersByPosition,
  groupOrdersIntoSessions,
  rootSymbol,
  sortOrdersByPnl,
  summarizeWinRate,
  type PositionSummaryRow,
  type ReviewPnlSort,
  type SessionOrderRow,
  type TradingSession,
} from "@/lib/groupSessions";
import type { OrderImportDecisions, OrderImportPreview } from "@/lib/importDiff";
import {
  applySlashSelection,
  detectSlashCommand,
  removeCustomFieldValue,
  toggleCustomFieldValue,
  type SlashMatch,
} from "@/lib/slashDict";
import { ACCOUNT_STATUS_META, formatAccountOptionLabel, formatAccountTag } from "@/lib/accounts";
import { chartTrade } from "@/lib/chartTrade";
import type { AccountProfile, DictGroup, DictItem, Order, ReviewGrade, TradeStyle, TrendAlignment } from "@/lib/types";
import AccountProfilesModal, { type AccountSummaryItem } from "./AccountProfilesModal";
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

function archivedLabel(grade: ReviewGrade | null): string {
  if (grade === "skip_be") return "打平跳过";
  if (grade === "skip") return "已跳过";
  return "已归档";
}

function isSkippedGrade(grade: ReviewGrade | null): boolean {
  return grade === "skip" || grade === "skip_be";
}

const COLUMNS = JOURNAL_COLUMNS;
type ColumnId = JournalColumnId;
type ReviewMode = "pending" | "archived" | "all";
type ViewGranularity = "order" | "position";
type NoteField = "background" | "description" | "improvement";

interface SlashPopupState {
  orderId: string;
  field: NoteField;
  match: SlashMatch;
  spanStart: number;
  spanEnd: number;
  sessionInserted: string[];
  highlightIndex: number;
  rect: { top: number; bottom: number; left: number; width: number };
}

interface DictPickerState {
  groupId: string;
  rect: { top: number; bottom: number; left: number };
}

export default function Journal({
  initialOrders,
  initialVisibleIds,
  initialDictGroups,
  initialAccountProfiles = [],
}: {
  initialOrders: Order[];
  initialVisibleIds: ColumnId[];
  initialDictGroups: DictGroup[];
  initialAccountProfiles?: AccountProfile[];
}) {
  const router = useRouter();
  const [orders, setOrders] = useState(initialOrders);
  const [dictGroups, setDictGroups] = useState(initialDictGroups);
  const [accountProfiles, setAccountProfiles] = useState<Record<string, AccountProfile>>(() => {
    const map: Record<string, AccountProfile> = {};
    for (const p of initialAccountProfiles) map[p.account] = p;
    return map;
  });
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [accountModalFocus, setAccountModalFocus] = useState<string | undefined>(undefined);
  const [drafts, setDrafts] = useState<Record<string, Partial<Record<NoteField, string>>>>({});
  const [slashPopup, setSlashPopup] = useState<SlashPopupState | null>(null);
  const [openDictPicker, setOpenDictPicker] = useState<DictPickerState | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [importModal, setImportModal] = useState<ImportModalState | null>(null);
  const [chartMounted, setChartMounted] = useState(false);
  const [chartOpen, setChartOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [account, setAccount] = useState("");
  const [symbolFilter, setSymbolFilter] = useState("");
  const [styleFilter, setStyleFilter] = useState<"" | TradeStyle>("");
  const [trendFilter, setTrendFilter] = useState<"" | TrendAlignment | "unset">("");
  const [trendErrorOrderId, setTrendErrorOrderId] = useState<string | null>(null);
  const [reviewMode, setReviewMode] = useState<ReviewMode>("pending");
  const [reviewPnlSort, setReviewPnlSort] = useState<ReviewPnlSort | null>(null);
  const [viewGranularity, setViewGranularity] = useState<ViewGranularity>("order");
  const [hideBreakeven, setHideBreakeven] = useState(false);
  const [confirmBatchSkip, setConfirmBatchSkip] = useState(false);
  const [batchSkipBusy, setBatchSkipBusy] = useState(false);
  const [capturingShot, setCapturingShot] = useState(false);
  const [promotingStudy, setPromotingStudy] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [lightboxShot, setLightboxShot] = useState<string | null>(null);
  const [editingIds, setEditingIds] = useState<Record<string, boolean>>({});
  const [savingIds, setSavingIds] = useState<Record<string, boolean>>({});
  const [reviewPanelOpen, setReviewPanelOpen] = useState(true);
  const [drawerWidth, setDrawerWidth] = useState<number | null>(null);
  const [reviewPanelHeight, setReviewPanelHeight] = useState<number>(360);
  const [resizing, setResizing] = useState<null | "x" | "y">(null);
  const [newestFirst, setNewestFirst] = useState(true);
  const [sessionChartView, setSessionChartView] = useState<{ sessionId: string; symbolRoot: string } | null>(null);
  const [collapsedSessions, setCollapsedSessions] = useState<Record<string, boolean>>({});
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [visibleIds, setVisibleIds] = useState<ColumnId[]>(initialVisibleIds);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const leftPaneRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const columnPickerRef = useRef<HTMLDivElement>(null);
  const activeTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const drawerFieldRefs = useRef<Partial<Record<NoteField, HTMLTextAreaElement | null>>>({});
  const patchSeqRef = useRef<Record<string, number>>({});
  const dictPopoverRef = useRef<HTMLDivElement>(null);
  const screenshotWaitersRef = useRef<
    Map<string, { resolve: (dataUrl: string) => void; reject: (err: Error) => void }>
  >(new Map());
  const keyboardRef = useRef<{ handle: (event: KeyboardEvent) => void }>({ handle: () => {} });

  useEffect(() => {
    if (!openDictPicker) return;
    function onPointerDown(event: MouseEvent) {
      const target = event.target as HTMLElement | null;
      if (dictPopoverRef.current?.contains(target)) return;
      if (target?.closest?.(".dict-picker-trigger")) return;
      setOpenDictPicker(null);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpenDictPicker(null);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openDictPicker]);

  useEffect(() => {
    setOpenDictPicker(null);
  }, [activeId]);

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin) return;
      const data = event.data as {
        type?: string;
        requestId?: string;
        dataUrl?: string;
        error?: string;
      } | null;
      if (!data || data.type !== "journal:screenshot-result" || !data.requestId) return;
      const waiter = screenshotWaitersRef.current.get(data.requestId);
      if (!waiter) return;
      screenshotWaitersRef.current.delete(data.requestId);
      if (data.dataUrl) {
        waiter.resolve(data.dataUrl);
      } else {
        waiter.reject(new Error(data.error || "图表截图失败"));
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      keyboardRef.current.handle(event);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    setOrders(initialOrders);
  }, [initialOrders]);

  useEffect(() => {
    setDictGroups(initialDictGroups);
  }, [initialDictGroups]);

  useEffect(() => {
    setVisibleIds(initialVisibleIds);
  }, [initialVisibleIds]);

  useEffect(() => {
    localStorage.removeItem("journal-visible-columns");
    try {
      const savedWidth = Number(localStorage.getItem("journal-drawer-width"));
      if (Number.isFinite(savedWidth) && savedWidth >= 360) {
        setDrawerWidth(Math.round(savedWidth));
      }
      const savedHeight = Number(localStorage.getItem("journal-review-height"));
      if (Number.isFinite(savedHeight) && savedHeight >= 150) {
        setReviewPanelHeight(Math.round(savedHeight));
      }
    } catch { /* ignore storage errors */ }
  }, []);

  function notifyChartResize() {
    frameRef.current?.contentWindow?.postMessage({ type: "journal:panel-visible" }, window.location.origin);
  }

  function startResizeX(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth =
      drawerRef.current?.getBoundingClientRect().width ?? Math.round(window.innerWidth * 0.58);
    let lastWidth = Math.round(startWidth);
    setResizing("x");

    function onMouseMove(moveEvent: MouseEvent) {
      const maxWidth = Math.max(420, window.innerWidth - 240);
      const next = Math.round(Math.min(Math.max(360, startWidth + (startX - moveEvent.clientX)), maxWidth));
      lastWidth = next;
      setDrawerWidth(next);
    }

    function onMouseUp() {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      setResizing(null);
      try {
        localStorage.setItem("journal-drawer-width", String(lastWidth));
      } catch { /* ignore */ }
      requestAnimationFrame(notifyChartResize);
    }

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  }

  function startResizeY(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = reviewPanelHeight;
    let lastHeight = startHeight;
    setResizing("y");

    function onMouseMove(moveEvent: MouseEvent) {
      const containerHeight = leftPaneRef.current?.clientHeight ?? window.innerHeight - 48;
      const maxHeight = Math.max(220, containerHeight - 160);
      const next = Math.round(Math.min(Math.max(180, startHeight + (startY - moveEvent.clientY)), maxHeight));
      lastHeight = next;
      setReviewPanelHeight(next);
    }

    function onMouseUp() {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      setResizing(null);
      try {
        localStorage.setItem("journal-review-height", String(lastHeight));
      } catch { /* ignore */ }
      requestAnimationFrame(notifyChartResize);
    }

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  }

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
  const activeDictColumns = useMemo(
    () => dictGroups.filter((group) => group.showAsColumn),
    [dictGroups],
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
    const trades = positionOrders(order).map((item) => chartTrade(item));
    frame.postMessage(
      { type: "journal:focus-order", trade: trades[0] ?? chartTrade(order), trades },
      window.location.origin,
    );
  }

  function postTradesList(list: Order[]) {
    const frame = frameRef.current?.contentWindow;
    if (!frame || list.length === 0) return;
    const trades = list.map((item) => chartTrade(item));
    frame.postMessage(
      { type: "journal:focus-order", trade: trades[0], trades },
      window.location.origin,
    );
  }

  function openOrder(order: Order, focusField?: NoteField) {
    setSessionChartView(null);
    setChartMounted(true);
    setChartOpen(true);
    setActiveId(order.id);
    setReviewPanelOpen(true);
    if (focusField) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const el = drawerFieldRefs.current[focusField];
          if (el && !(order.reviewed && !editingIds[order.id])) {
            el.focus();
          }
        });
      });
    }
  }

  useEffect(() => {
    if (!chartOpen) return;
    const timer = setTimeout(() => {
      frameRef.current?.contentWindow?.postMessage({ type: "journal:panel-visible" }, window.location.origin);
    }, 60);
    return () => clearTimeout(timer);
  }, [chartOpen, reviewPanelOpen]);

  const accounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const order of orders) {
      const name = order.account || "未填账户";
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [orders]);
  const accountSummaries = useMemo<AccountSummaryItem[]>(() => {
    const map = new Map<string, AccountSummaryItem>();
    for (const order of orders) {
      const name = order.account || "未填账户";
      const cur = map.get(name) ?? { account: name, orderCount: 0, netProfit: 0 };
      cur.orderCount += 1;
      cur.netProfit += order.profit ?? 0;
      map.set(name, cur);
    }
    for (const acc of Object.keys(accountProfiles)) {
      if (!map.has(acc)) map.set(acc, { account: acc, orderCount: 0, netProfit: 0 });
    }
    return [...map.values()].sort((a, b) => a.account.localeCompare(b.account));
  }, [orders, accountProfiles]);
  const selectedAccount = accounts.some(([name]) => name === account) ? account : "";

  const symbols = useMemo(() => {
    const counts = new Map<string, number>();
    for (const order of orders) {
      const sym = rootSymbol(order.symbol) || "未填品种";
      counts.set(sym, (counts.get(sym) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [orders]);
  const selectedSymbol = symbols.some(([name]) => name === symbolFilter) ? symbolFilter : "";

  const byId = useMemo(() => new Map(orders.map((order) => [order.id, order])), [orders]);
  const baseFilteredOrders = useMemo(
    () =>
      orders.filter((order) => {
        const name = order.account || "未填账户";
        if (selectedAccount && name !== selectedAccount) return false;
        const sym = rootSymbol(order.symbol) || "未填品种";
        if (selectedSymbol && sym !== selectedSymbol) return false;
        if (styleFilter && order.tradeStyle !== styleFilter) return false;
        if (trendFilter === "unset" && order.trendAlignment !== null) return false;
        if (
          (trendFilter === "with_trend" || trendFilter === "counter_trend") &&
          order.trendAlignment !== trendFilter
        ) {
          return false;
        }
        return true;
      }),
    [orders, selectedAccount, selectedSymbol, styleFilter, trendFilter],
  );

  const reviewCounts = useMemo(() => {
    let archived = 0;
    for (const order of baseFilteredOrders) {
      if (order.reviewed) archived += 1;
    }
    const total = baseFilteredOrders.length;
    const pending = total - archived;
    return {
      total,
      pending,
      archived,
      progressPct: total > 0 ? Math.round((archived / total) * 100) : 0,
    };
  }, [baseFilteredOrders]);

  const breakevenPendingOrders = useMemo(
    () =>
      baseFilteredOrders.filter(
        (order) =>
          !order.reviewed &&
          order.profit != null &&
          Math.abs(order.profit) < BREAKEVEN_PROFIT_THRESHOLD,
      ),
    [baseFilteredOrders],
  );

  const filteredOrders = useMemo(() => {
    if (reviewMode === "pending") {
      return baseFilteredOrders.filter((order) => {
        if (order.reviewed) return false;
        if (
          hideBreakeven &&
          order.profit != null &&
          Math.abs(order.profit) < BREAKEVEN_PROFIT_THRESHOLD
        ) {
          return false;
        }
        return true;
      });
    }
    if (reviewMode === "archived") return baseFilteredOrders.filter((order) => order.reviewed);
    return baseFilteredOrders;
  }, [baseFilteredOrders, reviewMode, hideBreakeven]);

  const prevBackgroundOrderById = useMemo(() => {
    const sorted = [...baseFilteredOrders].sort((a, b) => {
      const byEntry = a.entryTime.localeCompare(b.entryTime);
      if (byEntry !== 0) return byEntry;
      const byExit = a.exitTime.localeCompare(b.exitTime);
      if (byExit !== 0) return byExit;
      return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
    });
    const map = new Map<string, Order>();
    let lastWithBg: Order | undefined;
    for (const order of sorted) {
      if (lastWithBg) map.set(order.id, lastWithBg);
      if (order.background.trim()) lastWithBg = order;
    }
    return map;
  }, [baseFilteredOrders]);

  const sessions = useMemo(() => {
    const grouped = groupOrdersIntoSessions(filteredOrders);
    return newestFirst ? grouped : [...grouped].reverse();
  }, [filteredOrders, newestFirst]);

  const activeSessionView = useMemo(() => {
    if (!sessionChartView) return null;
    const session = sessions.find((s) => s.sessionId === sessionChartView.sessionId);
    if (!session) return null;
    const bucketMap = new Map<string, { symbol: string; orders: Order[]; netProfit: number }>();
    for (const row of session.rows) {
      const sym = rootSymbol(row.order.symbol) || row.order.symbol;
      const cur = bucketMap.get(sym) ?? { symbol: sym, orders: [], netProfit: 0 };
      cur.orders.push(row.order);
      cur.netProfit += row.order.profit ?? 0;
      bucketMap.set(sym, cur);
    }
    const symbolBuckets = [...bucketMap.values()].sort((a, b) => {
      if (b.orders.length !== a.orders.length) return b.orders.length - a.orders.length;
      const aLocal = a.symbol === "MNQ" || a.symbol === "MES" ? 1 : 0;
      const bLocal = b.symbol === "MNQ" || b.symbol === "MES" ? 1 : 0;
      return bLocal - aLocal;
    });
    if (symbolBuckets.length === 0) return null;
    const activeBucket =
      symbolBuckets.find((b) => b.symbol === sessionChartView.symbolRoot) ?? symbolBuckets[0];
    return {
      session,
      symbolBuckets,
      activeSymbol: activeBucket.symbol,
      orders: activeBucket.orders,
      totalProfit: activeBucket.netProfit,
    };
  }, [sessionChartView, sessions]);

  function openSessionAll(session: TradingSession, preferredSymbol?: string) {
    const bucketMap = new Map<string, number>();
    for (const row of session.rows) {
      const sym = rootSymbol(row.order.symbol) || row.order.symbol;
      bucketMap.set(sym, (bucketMap.get(sym) ?? 0) + 1);
    }
    const sortedSyms = [...bucketMap.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      const aLocal = a[0] === "MNQ" || a[0] === "MES" ? 1 : 0;
      const bLocal = b[0] === "MNQ" || b[0] === "MES" ? 1 : 0;
      return bLocal - aLocal;
    });
    const activeOrderSym = activeOrder ? rootSymbol(activeOrder.symbol) : "";
    const chosen =
      (preferredSymbol && bucketMap.has(preferredSymbol) ? preferredSymbol : "") ||
      (selectedSymbol && bucketMap.has(selectedSymbol) ? selectedSymbol : "") ||
      (activeOrderSym && bucketMap.has(activeOrderSym) ? activeOrderSym : "") ||
      sortedSyms[0]?.[0] ||
      "";
    if (!chosen) return;
    setChartMounted(true);
    setChartOpen(true);
    setSessionChartView({ sessionId: session.sessionId, symbolRoot: chosen });
  }

  const activeFocusKey = activeOrder
    ? `${activeOrder.id}|${activeOrder.positionId}|${activeOrder.symbol}|${activeOrder.entryTime}|${activeOrder.exitTime}|${activeOrder.entryPrice ?? ""}|${activeOrder.exitPrice ?? ""}`
    : "";

  const chartFocusKey =
    activeSessionView && activeSessionView.orders.length > 0
      ? `session|${activeSessionView.session.sessionId}|${activeSessionView.activeSymbol}|${activeSessionView.orders
          .map((o) => o.id)
          .join(",")}`
      : activeFocusKey;

  useEffect(() => {
    if (!chartOpen) return;
    if (activeSessionView && activeSessionView.orders.length > 0) {
      postTradesList(activeSessionView.orders);
    } else if (activeOrder) {
      postTrade(activeOrder);
    }
    // 仅在选中订单/时段全部展示切换或图表坐标变化时定位图表
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartOpen, chartFocusKey]);

  const pnlSortedRows = useMemo(
    () =>
      viewGranularity === "order" && reviewMode === "pending" && reviewPnlSort
        ? sortOrdersByPnl(filteredOrders, reviewPnlSort)
        : null,
    [viewGranularity, reviewMode, reviewPnlSort, filteredOrders],
  );

  const positionRows = useMemo(
    () =>
      viewGranularity === "position"
        ? groupOrdersByPosition(filteredOrders, reviewMode === "pending" ? reviewPnlSort : null)
        : null,
    [viewGranularity, filteredOrders, reviewMode, reviewPnlSort],
  );

  const displayedOrderQueue = useMemo(() => {
    if (positionRows) return positionRows.map((pos) => pos.primaryOrder);
    if (pnlSortedRows) return pnlSortedRows.map((r) => r.order);
    return sessions.flatMap((s) => s.rows.map((r) => r.order));
  }, [positionRows, pnlSortedRows, sessions]);

  function toggleReviewPnlSort(target: ReviewPnlSort) {
    setReviewPnlSort((prev) => (prev === target ? null : target));
  }

  const overview = useMemo(() => {
    let netProfit = 0;
    let scalpCount = 0;
    let swingCount = 0;
    const posSet = new Set<string>();
    for (const order of filteredOrders) {
      netProfit += order.profit ?? 0;
      if (order.tradeStyle === "swing") swingCount += 1;
      else scalpCount += 1;
      posSet.add(order.positionId);
    }
    const winStats = summarizeWinRate(filteredOrders);
    return {
      orderCount: filteredOrders.length,
      positionCount: posSet.size,
      netProfit: Math.round(netProfit * 100) / 100,
      winCount: winStats.winCount,
      lossCount: winStats.lossCount,
      breakevenCount: winStats.breakevenCount,
      winRate: winStats.winRate,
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
        body: JSON.stringify({ content, filename: file.name }),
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

  async function changeKlinePreviewSymbol(nextSymbol: string) {
    if (!importModal || importModal.kind !== "kline") return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/chart/api/kline/import/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: importModal.content, symbol: nextSymbol }),
      });
      const payload = (await response.json()) as KlineImportPreview & { s?: string; errmsg?: string };
      if (!response.ok || payload.s === "error") {
        throw new Error(payload.errmsg || "切换品种预览失败");
      }
      setImportModal({ ...importModal, preview: payload });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "切换品种预览失败");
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

  async function confirmKlineImport(
    content: string,
    symbol: string,
    blockDecisions: Record<string, KlineBlockDecision>,
  ) {
    setBusy(true);
    setError("");
    setStatus(`正在合并 ${symbol} K 线历史文件…`);
    try {
      const response = await fetch("/chart/api/kline/import/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, symbol, blockDecisions }),
      });
      const payload = (await response.json()) as {
        s?: string;
        errmsg?: string;
        symbol?: string;
        inserted?: number;
        overwritten?: number;
        skipped?: number;
        totalBars?: number;
      };
      if (!response.ok || payload.s === "error") {
        throw new Error(payload.errmsg || "K 线导入失败");
      }
      setImportModal(null);
      const mergedSym = payload.symbol || symbol;
      setStatus(
        `${mergedSym} K 线合并完成：新增 ${payload.inserted ?? 0} 根，覆盖 ${payload.overwritten ?? 0} 根，跳过 ${payload.skipped ?? 0} 根，总计 ${payload.totalBars ?? 0} 根`,
      );
      const frame = frameRef.current?.contentWindow;
      if (frame) {
        frame.postMessage({ type: "journal:kline-updated", symbol: mergedSym }, window.location.origin);
      }
    } catch (reason) {
      setStatus("");
      setError(reason instanceof Error ? reason.message : "K 线导入失败");
    } finally {
      setBusy(false);
    }
  }

  function getNoteValue(order: Order, field: NoteField): string {
    return drafts[order.id]?.[field] ?? order[field];
  }

  function clearOrderDrafts(orderId: string, fields?: NoteField[]) {
    setDrafts((prev) => {
      const current = prev[orderId];
      if (!current) return prev;
      if (!fields) {
        const next = { ...prev };
        delete next[orderId];
        return next;
      }
      const nextEntry = { ...current };
      for (const f of fields) delete nextEntry[f];
      const next = { ...prev };
      if (Object.keys(nextEntry).length === 0) delete next[orderId];
      else next[orderId] = nextEntry;
      return next;
    });
  }

  function readRowNotes(order: Order): { background: string; description: string; improvement: string } {
    return {
      background: getNoteValue(order, "background"),
      description: getNoteValue(order, "description"),
      improvement: getNoteValue(order, "improvement"),
    };
  }

  function syncSlashAtCursor(order: Order, field: NoteField, value: string, target: HTMLTextAreaElement) {
    activeTextareaRef.current = target;
    const cursor = target.selectionStart ?? value.length;
    const match = detectSlashCommand(value, cursor, dictGroups);
    if (!match) {
      setSlashPopup((prev) => (prev?.orderId === order.id && prev.field === field ? null : prev));
      return;
    }
    const r = target.getBoundingClientRect();
    setSlashPopup((prev) => {
      const optionLen = match.mode === "groups" ? match.groups.length : match.items.length;
      const sameTarget = prev && prev.orderId === order.id && prev.field === field && prev.match.mode === match.mode;
      const prevIdx = sameTarget ? prev.highlightIndex : 0;
      const clampedIdx = optionLen > 0 ? Math.min(prevIdx, optionLen - 1) : 0;
      return {
        orderId: order.id,
        field,
        match,
        spanStart: match.start,
        spanEnd: match.end,
        sessionInserted: [],
        highlightIndex: clampedIdx,
        rect: { top: r.top, bottom: r.bottom, left: r.left, width: r.width },
      };
    });
  }

  function handleNoteChange(order: Order, field: NoteField, target: HTMLTextAreaElement) {
    const nextValue = target.value;
    setDrafts((prev) => ({
      ...prev,
      [order.id]: { ...prev[order.id], [field]: nextValue },
    }));
    syncSlashAtCursor(order, field, nextValue, target);
  }

  function selectSlashGroup(group: DictGroup) {
    if (!slashPopup) return;
    const order = byId.get(slashPopup.orderId);
    if (!order) return;
    const field = slashPopup.field;
    const currentText = getNoteValue(order, field);
    const replacement = `/${group.trigger} `;
    const { nextText, nextCursor } = applySlashSelection(
      currentText,
      slashPopup.spanStart,
      slashPopup.spanEnd,
      replacement,
    );
    setDrafts((prev) => ({
      ...prev,
      [order.id]: { ...prev[order.id], [field]: nextText },
    }));
    const nextMatch = detectSlashCommand(nextText, nextCursor, dictGroups);
    setSlashPopup((prev) =>
      prev && nextMatch
        ? {
            ...prev,
            match: nextMatch,
            spanStart: nextMatch.start,
            spanEnd: nextMatch.end,
            sessionInserted: [],
            highlightIndex: 0,
          }
        : null,
    );
    requestAnimationFrame(() => {
      const el = activeTextareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });
  }

  function shouldSyncPosition(order: Order): boolean {
    return viewGranularity === "position" && positionOrders(order).length > 1;
  }

  function mergeUpdatedOrders(updatedList: Order[]) {
    if (updatedList.length === 0) return;
    const map = new Map(updatedList.map((o) => [o.id, o]));
    setOrders((prev) => prev.map((row) => map.get(row.id) ?? row));
  }

  async function patchOrderOrPosition(
    order: Order,
    patchBody: Record<string, unknown>,
    syncPosition = shouldSyncPosition(order),
  ): Promise<Order[]> {
    const url = syncPosition
      ? `/api/positions/${encodeURIComponent(order.positionId)}`
      : `/api/orders/${encodeURIComponent(order.id)}`;
    const response = await fetch(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patchBody),
    });
    const payload = (await response.json()) as (Order & { orders?: Order[]; error?: string });
    if (!response.ok) {
      throw new Error(payload.error || "更新失败");
    }
    if (syncPosition && Array.isArray(payload.orders)) {
      return payload.orders;
    }
    return [payload];
  }

  async function selectSlashItem(order: Order, field: NoteField, group: DictGroup, item: DictItem) {
    if (!slashPopup) return;
    const currentText = getNoteValue(order, field);
    const { next: nextCustomFields, added } = toggleCustomFieldValue(
      order.customFields ?? {},
      group,
      item.label,
    );

    if (!group.multiSelect) {
      const { nextText, nextCursor } = applySlashSelection(
        currentText,
        slashPopup.spanStart,
        slashPopup.spanEnd,
        item.label,
      );
      const previousSnapshot = {
        [field]: order[field],
        customFields: order.customFields ?? {},
      };
      const seq = (patchSeqRef.current[order.id] ?? 0) + 1;
      patchSeqRef.current[order.id] = seq;

      setSlashPopup(null);
      setError("");
      setDrafts((prev) => ({
        ...prev,
        [order.id]: { ...prev[order.id], [field]: nextText },
      }));
      setOrders((prev) =>
        prev.map((row) =>
          row.id === order.id ? { ...row, [field]: nextText, customFields: nextCustomFields } : row,
        ),
      );
      requestAnimationFrame(() => {
        const el = activeTextareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCursor, nextCursor);
        }
      });

      try {
        const updated = await patchOrderOrPosition(order, {
          [field]: nextText,
          customFields: nextCustomFields,
        });
        if (patchSeqRef.current[order.id] !== seq) return;
        mergeUpdatedOrders(updated);
        clearOrderDrafts(order.id, [field]);
        setStatus(`已记录「${group.name}」：${item.label}`);
      } catch (reason) {
        if (patchSeqRef.current[order.id] !== seq) return;
        setError(reason instanceof Error ? reason.message : "写入字典字段失败");
        setOrders((prev) =>
          prev.map((row) => (row.id === order.id ? { ...row, ...previousSnapshot } : row)),
        );
      }
      return;
    }

    const prevSessionInserted = slashPopup.sessionInserted;
    const nextSessionInserted = added
      ? prevSessionInserted.includes(item.label)
        ? prevSessionInserted
        : [...prevSessionInserted, item.label]
      : prevSessionInserted.filter((label) => label !== item.label);
    const replacement =
      nextSessionInserted.length > 0 ? nextSessionInserted.join("、") : `/${group.trigger} `;
    const { nextText, nextCursor } = applySlashSelection(
      currentText,
      slashPopup.spanStart,
      slashPopup.spanEnd,
      replacement,
    );
    const previousSnapshot = {
      [field]: order[field],
      customFields: order.customFields ?? {},
    };
    const seq = (patchSeqRef.current[order.id] ?? 0) + 1;
    patchSeqRef.current[order.id] = seq;

    setError("");
    setDrafts((prev) => ({
      ...prev,
      [order.id]: { ...prev[order.id], [field]: nextText },
    }));
    setOrders((prev) =>
      prev.map((row) =>
        row.id === order.id ? { ...row, [field]: nextText, customFields: nextCustomFields } : row,
      ),
    );
    setSlashPopup((prev) =>
      prev && prev.orderId === order.id && prev.field === field
        ? {
            ...prev,
            spanEnd: nextCursor,
            sessionInserted: nextSessionInserted,
            match: { ...prev.match, items: group.items },
          }
        : prev,
    );
    requestAnimationFrame(() => {
      const el = activeTextareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    });

    try {
      const updated = await patchOrderOrPosition(order, {
        [field]: nextText,
        customFields: nextCustomFields,
      });
      if (patchSeqRef.current[order.id] !== seq) return;
      mergeUpdatedOrders(updated);
      setStatus(
        added ? `已勾选「${group.name}」：${item.label}（可继续多选）` : `已取消「${group.name}」：${item.label}`,
      );
    } catch (reason) {
      if (patchSeqRef.current[order.id] !== seq) return;
      setError(reason instanceof Error ? reason.message : "写入字典字段失败");
      setOrders((prev) =>
        prev.map((row) => (row.id === order.id ? { ...row, ...previousSnapshot } : row)),
      );
    }
  }

  async function patchCustomFields(order: Order, nextCustomFields: Record<string, string[]>, successMsg?: string) {
    const syncPos = shouldSyncPosition(order);
    const affectedIds = new Set(
      syncPos ? positionOrders(order).map((l) => l.id) : [order.id],
    );
    const previousMap = new Map(
      orders.filter((item) => affectedIds.has(item.id)).map((item) => [item.id, item.customFields ?? {}]),
    );
    const seq = (patchSeqRef.current[order.id] ?? 0) + 1;
    patchSeqRef.current[order.id] = seq;
    setError("");
    setOrders((prev) =>
      prev.map((item) => (affectedIds.has(item.id) ? { ...item, customFields: nextCustomFields } : item)),
    );
    try {
      const updated = await patchOrderOrPosition(order, { customFields: nextCustomFields }, syncPos);
      if (patchSeqRef.current[order.id] !== seq) return;
      mergeUpdatedOrders(updated);
      if (successMsg) setStatus(successMsg);
    } catch (reason) {
      if (patchSeqRef.current[order.id] !== seq) return;
      setError(reason instanceof Error ? reason.message : "字段更新失败");
      setOrders((prev) =>
        prev.map((item) =>
          affectedIds.has(item.id) ? { ...item, customFields: previousMap.get(item.id) ?? {} } : item,
        ),
      );
    }
  }

  async function toggleCustomTag(order: Order, group: DictGroup, label: string) {
    if (order.reviewed && !editingIds[order.id]) return;
    const { next: nextCustomFields, added } = toggleCustomFieldValue(order.customFields ?? {}, group, label);
    if (!group.multiSelect) setOpenDictPicker(null);
    await patchCustomFields(
      order,
      nextCustomFields,
      added ? `已勾选「${group.name}」：${label}` : `已取消「${group.name}」：${label}`,
    );
  }

  async function removeCustomTag(order: Order, groupId: string, label: string) {
    if (order.reviewed && !editingIds[order.id]) return;
    const nextCustomFields = removeCustomFieldValue(order.customFields ?? {}, groupId, label);
    await patchCustomFields(order, nextCustomFields);
  }

  function handleNoteKeyDown(order: Order, field: NoteField, event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!slashPopup || slashPopup.orderId !== order.id || slashPopup.field !== field) return;
    const { match, highlightIndex } = slashPopup;
    const optionsLength = match.mode === "groups" ? match.groups.length : match.items.length;
    if (event.key === "Escape") {
      event.preventDefault();
      setSlashPopup(null);
      return;
    }
    if (optionsLength === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSlashPopup((prev) =>
        prev ? { ...prev, highlightIndex: (prev.highlightIndex + 1) % optionsLength } : prev,
      );
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setSlashPopup((prev) =>
        prev
          ? { ...prev, highlightIndex: (prev.highlightIndex - 1 + optionsLength) % optionsLength }
          : prev,
      );
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      if (match.mode === "groups") {
        const picked = match.groups[highlightIndex] ?? match.groups[0];
        if (picked) selectSlashGroup(picked);
      } else if (match.activeGroup) {
        const picked = match.items[highlightIndex] ?? match.items[0];
        if (picked) void selectSlashItem(order, field, match.activeGroup, picked);
      }
    }
  }

  async function saveNotes(order: Order) {
    if (order.reviewed && !editingIds[order.id]) return;
    const syncPos = shouldSyncPosition(order);
    const background = getNoteValue(order, "background");
    const description = getNoteValue(order, "description");
    const improvement = getNoteValue(order, "improvement");
    if (
      !syncPos &&
      background === order.background &&
      description === order.description &&
      improvement === order.improvement
    ) {
      clearOrderDrafts(order.id);
      return;
    }
    const previousSnapshot = {
      background: order.background,
      description: order.description,
      improvement: order.improvement,
    };
    const affectedIds = new Set(syncPos ? positionOrders(order).map((l) => l.id) : [order.id]);
    setOrders((prev) =>
      prev.map((item) =>
        affectedIds.has(item.id) ? { ...item, background, description, improvement } : item,
      ),
    );
    try {
      const updated = await patchOrderOrPosition(
        order,
        { background, description, improvement },
        syncPos,
      );
      mergeUpdatedOrders(updated);
      clearOrderDrafts(order.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存失败");
      setOrders((prev) =>
        prev.map((item) => (item.id === order.id ? { ...item, ...previousSnapshot } : item)),
      );
    }
  }

  async function copyPrevBackground(order: Order, prevVisibleOrder: Order | undefined) {
    if (order.reviewed && !editingIds[order.id]) return;
    const livePrev = prevVisibleOrder ? getNoteValue(prevVisibleOrder, "background") : "";
    const fallbackOrder = prevBackgroundOrderById.get(order.id);
    const sourceBg = livePrev.trim() ? livePrev : (fallbackOrder?.background ?? "");
    if (!sourceBg.trim()) {
      setStatus("上一行还没有填写背景");
      return;
    }
    if (sourceBg === getNoteValue(order, "background")) {
      setStatus("当前行已与上一行背景一致");
      return;
    }
    const previousBackground = order.background;
    setError("");
    setDrafts((prev) => ({
      ...prev,
      [order.id]: { ...prev[order.id], background: sourceBg },
    }));
    setOrders((prev) =>
      prev.map((item) => (item.id === order.id ? { ...item, background: sourceBg } : item)),
    );
    const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ background: sourceBg }),
    });
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      setError(payload.error || "沿用背景保存失败");
      setOrders((prev) =>
        prev.map((item) => (item.id === order.id ? { ...item, background: previousBackground } : item)),
      );
      return;
    }
    clearOrderDrafts(order.id, ["background"]);
    const srcNum = livePrev.trim() && prevVisibleOrder ? prevVisibleOrder.tradeNumber : fallbackOrder?.tradeNumber;
    setStatus(srcNum ? `已沿用 #${srcNum} 的背景到 #${order.tradeNumber}` : `已沿用上一行背景（#${order.tradeNumber}）`);
  }

  function findPrevVisibleOrder(orderId: string): Order | undefined {
    for (const session of sessions) {
      const idx = session.rows.findIndex((r) => r.order.id === orderId);
      if (idx > 0) return session.rows[idx - 1].order;
      if (idx === 0) return undefined;
    }
    return undefined;
  }

  async function toggleTradeStyle(order: Order) {
    if (order.reviewed && !editingIds[order.id]) return;
    const syncPos = shouldSyncPosition(order);
    const affectedIds = new Set(syncPos ? positionOrders(order).map((l) => l.id) : [order.id]);
    const prevStyles = new Map(
      orders.filter((item) => affectedIds.has(item.id)).map((item) => [item.id, item.tradeStyle]),
    );
    const nextStyle: TradeStyle = order.tradeStyle === "swing" ? "scalp" : "swing";
    setError("");
    setOrders((prev) =>
      prev.map((item) => (affectedIds.has(item.id) ? { ...item, tradeStyle: nextStyle } : item)),
    );
    try {
      const updated = await patchOrderOrPosition(order, { tradeStyle: nextStyle }, syncPos);
      mergeUpdatedOrders(updated);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "类型更新失败");
      setOrders((prev) =>
        prev.map((item) =>
          affectedIds.has(item.id) ? { ...item, tradeStyle: prevStyles.get(item.id) ?? item.tradeStyle } : item,
        ),
      );
    }
  }

  async function setTrendAlignment(order: Order, nextTrend: TrendAlignment) {
    if (order.reviewed && !editingIds[order.id]) return;
    const syncPos = shouldSyncPosition(order);
    if (!syncPos && order.trendAlignment === nextTrend) return;
    const affectedIds = new Set(syncPos ? positionOrders(order).map((l) => l.id) : [order.id]);
    const prevTrends = new Map(
      orders.filter((item) => affectedIds.has(item.id)).map((item) => [item.id, item.trendAlignment]),
    );
    setError("");
    if (trendErrorOrderId === order.id) setTrendErrorOrderId(null);
    setOrders((prev) =>
      prev.map((item) => (affectedIds.has(item.id) ? { ...item, trendAlignment: nextTrend } : item)),
    );
    try {
      const updated = await patchOrderOrPosition(order, { trendAlignment: nextTrend }, syncPos);
      mergeUpdatedOrders(updated);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "顺/逆势更新失败");
      setOrders((prev) =>
        prev.map((item) =>
          affectedIds.has(item.id)
            ? { ...item, trendAlignment: prevTrends.get(item.id) ?? null }
            : item,
        ),
      );
    }
  }

  async function toggleReviewGrade(order: Order, grade: "a_plus" | "red_flag") {
    const syncPos = shouldSyncPosition(order);
    const nextGrade: ReviewGrade | null = order.reviewGrade === grade ? null : grade;
    const affectedIds = new Set(syncPos ? positionOrders(order).map((l) => l.id) : [order.id]);
    const prevGrades = new Map(
      orders.filter((item) => affectedIds.has(item.id)).map((item) => [item.id, item.reviewGrade]),
    );
    setError("");
    setOrders((prev) =>
      prev.map((item) => (affectedIds.has(item.id) ? { ...item, reviewGrade: nextGrade } : item)),
    );
    try {
      const updated = await patchOrderOrPosition(order, { reviewGrade: nextGrade }, syncPos);
      mergeUpdatedOrders(updated);
      setStatus(
        nextGrade === "a_plus"
          ? `已标为 ⭐ A+ 范例（#${order.tradeNumber}）`
          : nextGrade === "red_flag"
            ? `已标为 🚩 红牌警示（#${order.tradeNumber}）`
            : `已取消精选/红牌标记（#${order.tradeNumber}）`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "标记更新失败");
      setOrders((prev) =>
        prev.map((item) =>
          affectedIds.has(item.id) ? { ...item, reviewGrade: prevGrades.get(item.id) ?? null } : item,
        ),
      );
    }
  }

  function startEditing(orderId: string) {
    setError("");
    setEditingIds((prev) => ({ ...prev, [orderId]: true }));
  }

  function advanceActiveAfterConfirm(confirmedIds: Set<string>, currentId: string) {
    if (reviewMode !== "pending" || !chartOpen || activeId !== currentId) return;
    const idx = displayedOrderQueue.findIndex((item) => item.id === currentId);
    const remaining = displayedOrderQueue.filter(
      (item) => !confirmedIds.has(item.id) && !item.reviewed,
    );
    const nextOrder =
      idx >= 0
        ? displayedOrderQueue
            .slice(idx + 1)
            .find((item) => !confirmedIds.has(item.id) && !item.reviewed) ??
          remaining[0] ??
          null
        : remaining[0] ?? null;
    setActiveId(nextOrder?.id ?? null);
  }

  async function confirmOrder(order: Order, forceSyncPosition?: boolean) {
    if (savingIds[order.id]) return;
    const syncPos = forceSyncPosition ?? shouldSyncPosition(order);
    const legs = syncPos ? positionOrders(order) : [order];
    const effectiveTrend =
      order.trendAlignment ?? legs.find((l) => l.trendAlignment != null)?.trendAlignment ?? null;
    if (!effectiveTrend) {
      setTrendErrorOrderId(order.id);
      setError(`#${order.tradeNumber} 确认归档前必须先选择「顺势」或「逆势」`);
      openOrder(order);
      setReviewPanelOpen(true);
      return;
    }
    const { background, description, improvement } = readRowNotes(order);
    const patchPayload: Record<string, unknown> = {
      background,
      description,
      improvement,
      reviewed: true,
    };
    if (legs.some((l) => l.reviewGrade === "skip" || l.reviewGrade === "skip_be")) {
      patchPayload.reviewGrade = null;
    }
    if (syncPos) {
      patchPayload.trendAlignment = effectiveTrend;
    }
    setSavingIds((prev) => ({ ...prev, [order.id]: true }));
    setError("");
    if (trendErrorOrderId === order.id) setTrendErrorOrderId(null);
    try {
      const updated = await patchOrderOrPosition(order, patchPayload, syncPos);
      mergeUpdatedOrders(updated);
      const updatedIds = new Set(updated.map((u) => u.id));
      for (const uid of updatedIds) clearOrderDrafts(uid);
      setEditingIds((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const uid of updatedIds) {
          if (next[uid]) {
            delete next[uid];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setStatus(
        syncPos && legs.length > 1
          ? `已归档整笔头寸（共 ${legs.length} 笔，主单 #${order.tradeNumber}）`
          : `已确认归档 #${order.tradeNumber}`,
      );
      advanceActiveAfterConfirm(updatedIds, order.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "确认归档失败");
    } finally {
      setSavingIds((prev) => {
        const next = { ...prev };
        delete next[order.id];
        return next;
      });
    }
  }

  async function skipSingleBreakeven(order: Order) {
    if (savingIds[order.id]) return;
    setSavingIds((prev) => ({ ...prev, [order.id]: true }));
    setError("");
    try {
      const response = await fetch("/api/orders/batch-archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [order.id], note: "微幅打平快速归档跳过" }),
      });
      const payload = (await response.json()) as { count?: number; orders?: Order[]; error?: string };
      if (!response.ok) throw new Error(payload.error || "跳过失败");
      if (payload.orders?.length) {
        mergeUpdatedOrders(payload.orders);
        setStatus(`已跳过打平单 #${order.tradeNumber}`);
        advanceActiveAfterConfirm(new Set([order.id]), order.id);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "跳过失败");
    } finally {
      setSavingIds((prev) => {
        const next = { ...prev };
        delete next[order.id];
        return next;
      });
    }
  }

  async function skipOrderReview(order: Order, forceSyncPosition?: boolean) {
    if (savingIds[order.id]) return;
    const syncPos = forceSyncPosition ?? shouldSyncPosition(order);
    const legs = syncPos ? positionOrders(order) : [order];
    const { background, description, improvement } = readRowNotes(order);
    const patchPayload: Record<string, unknown> = {
      background,
      description,
      improvement,
      reviewed: true,
      reviewGrade: "skip",
    };
    setSavingIds((prev) => ({ ...prev, [order.id]: true }));
    setError("");
    if (trendErrorOrderId === order.id) setTrendErrorOrderId(null);
    try {
      const updated = await patchOrderOrPosition(order, patchPayload, syncPos);
      mergeUpdatedOrders(updated);
      const updatedIds = new Set(updated.map((u) => u.id));
      for (const uid of updatedIds) clearOrderDrafts(uid);
      setEditingIds((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const uid of updatedIds) {
          if (next[uid]) {
            delete next[uid];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setStatus(
        syncPos && legs.length > 1
          ? `已跳过整笔头寸复盘（共 ${legs.length} 笔，主单 #${order.tradeNumber}，可在已归档退回）`
          : `已跳过复盘 #${order.tradeNumber}（可在已归档退回）`,
      );
      advanceActiveAfterConfirm(updatedIds, order.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "跳过复盘失败");
    } finally {
      setSavingIds((prev) => {
        const next = { ...prev };
        delete next[order.id];
        return next;
      });
    }
  }

  async function batchSkipBreakeven() {
    if (batchSkipBusy || breakevenPendingOrders.length === 0) return;
    setBatchSkipBusy(true);
    setError("");
    try {
      const ids = breakevenPendingOrders.map((o) => o.id);
      const response = await fetch("/api/orders/batch-archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, note: "微幅打平快速归档跳过" }),
      });
      const payload = (await response.json()) as { count?: number; orders?: Order[]; error?: string };
      if (!response.ok) throw new Error(payload.error || "批量跳过失败");
      if (payload.orders?.length) mergeUpdatedOrders(payload.orders);
      setConfirmBatchSkip(false);
      setStatus(`已批量归档 ${payload.count ?? 0} 笔微幅打平订单（|盈亏| < $${BREAKEVEN_PROFIT_THRESHOLD}）`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "批量跳过失败");
    } finally {
      setBatchSkipBusy(false);
    }
  }

  async function captureChartScreenshot(order: Order) {
    if (capturingShot) return;
    const frameWin = frameRef.current?.contentWindow;
    if (!frameWin) {
      setError("图表尚未加载完成，请稍后再试");
      return;
    }
    setCapturingShot(true);
    setError("");
    const requestId = `shot_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          screenshotWaitersRef.current.delete(requestId);
          reject(new Error("等待图表截图超时，请确认 K 线已加载完毕"));
        }, 8000);
        screenshotWaitersRef.current.set(requestId, {
          resolve: (url) => {
            window.clearTimeout(timer);
            resolve(url);
          },
          reject: (err) => {
            window.clearTimeout(timer);
            reject(err);
          },
        });
        frameWin.postMessage({ type: "journal:capture-screenshot", requestId }, window.location.origin);
      });

      const syncPos = shouldSyncPosition(order);
      const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}/screenshots`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dataUrl, syncPosition: syncPos }),
      });
      const payload = (await response.json()) as {
        filename?: string;
        orders?: Order[];
        order?: Order;
        error?: string;
      };
      if (!response.ok) throw new Error(payload.error || "保存截图失败");
      if (payload.orders?.length) mergeUpdatedOrders(payload.orders);
      else if (payload.order) mergeUpdatedOrders([payload.order]);
      setReviewPanelOpen(true);
      setStatus(`已截取并绑定 K 线图到 #${order.tradeNumber}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "截图失败");
    } finally {
      setCapturingShot(false);
    }
  }

  async function deleteOrderScreenshot(order: Order, filename: string) {
    setError("");
    const syncPos = shouldSyncPosition(order);
    try {
      const response = await fetch(
        `/api/orders/${encodeURIComponent(order.id)}/screenshots?file=${encodeURIComponent(filename)}${syncPos ? "&syncPosition=1" : ""}`,
        { method: "DELETE" },
      );
      const payload = (await response.json()) as { orders?: Order[]; order?: Order; error?: string };
      if (!response.ok) throw new Error(payload.error || "删除截图失败");
      if (payload.orders?.length) mergeUpdatedOrders(payload.orders);
      else if (payload.order) mergeUpdatedOrders([payload.order]);
      if (lightboxShot === filename) setLightboxShot(null);
      setStatus("已删除该 K 线截图");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除截图失败");
    }
  }

  async function promoteOrderToStudy(order: Order) {
    if (promotingStudy) return;
    setPromotingStudy(true);
    setError("");
    try {
      await saveNotes(order);
      const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}/promote-study`, {
        method: "POST",
      });
      const payload = (await response.json()) as { title?: string; relativePath?: string; error?: string };
      if (!response.ok) throw new Error(payload.error || "沉淀失败");
      setStatus(`已沉淀到学习资料库：${payload.title ?? payload.relativePath}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "沉淀失败");
    } finally {
      setPromotingStudy(false);
    }
  }

  function stepActiveOrder(delta: 1 | -1) {
    if (displayedOrderQueue.length === 0) return;
    if (!activeId) {
      openOrder(displayedOrderQueue[0]);
      return;
    }
    const idx = displayedOrderQueue.findIndex((o) => o.id === activeId);
    if (idx < 0) {
      openOrder(displayedOrderQueue[0]);
      return;
    }
    const nextIdx = (idx + delta + displayedOrderQueue.length) % displayedOrderQueue.length;
    openOrder(displayedOrderQueue[nextIdx]);
  }

  async function reopenOrder(order: Order, forceSyncPosition?: boolean) {
    if (savingIds[order.id]) return;
    const syncPos = forceSyncPosition ?? shouldSyncPosition(order);
    const legs = syncPos ? positionOrders(order) : [order];
    const patchPayload: Record<string, unknown> = { reviewed: false };
    if (legs.some((l) => isSkippedGrade(l.reviewGrade))) {
      patchPayload.reviewGrade = null;
    }
    setSavingIds((prev) => ({ ...prev, [order.id]: true }));
    setError("");
    try {
      const updated = await patchOrderOrPosition(order, patchPayload, syncPos);
      mergeUpdatedOrders(updated);
      const updatedIds = new Set(updated.map((u) => u.id));
      for (const uid of updatedIds) clearOrderDrafts(uid);
      setEditingIds((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const uid of updatedIds) {
          if (next[uid]) {
            delete next[uid];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setStatus(`已移回待复盘 #${order.tradeNumber}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "退回失败");
    } finally {
      setSavingIds((prev) => {
        const next = { ...prev };
        delete next[order.id];
        return next;
      });
    }
  }

  keyboardRef.current.handle = (event: KeyboardEvent) => {
    if (importModal) return;
    if (lightboxShot) {
      if (event.key === "Escape") {
        event.preventDefault();
        setLightboxShot(null);
      }
      return;
    }
    if (!chartOpen || !activeOrder) return;

    const target = event.target as HTMLElement | null;
    const tagName = target?.tagName ?? "";
    const inEditable =
      tagName === "INPUT" ||
      tagName === "TEXTAREA" ||
      tagName === "SELECT" ||
      Boolean(target?.isContentEditable);

    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (inEditable && target instanceof HTMLTextAreaElement) {
        target.blur();
      }
      void confirmOrder(activeOrder);
      return;
    }

    if (event.key === "Escape") {
      if (slashPopup || openDictPicker) return;
      if (inEditable && target instanceof HTMLElement) {
        target.blur();
        return;
      }
      if (shortcutsOpen) {
        setShortcutsOpen(false);
        return;
      }
      setChartOpen(false);
      return;
    }

    if (inEditable) return;
    const key = event.key.toLowerCase();
    if (event.key === "ArrowDown" || key === "j") {
      event.preventDefault();
      stepActiveOrder(1);
    } else if (event.key === "ArrowUp" || key === "k") {
      event.preventDefault();
      stepActiveOrder(-1);
    } else if (key === "1") {
      event.preventDefault();
      void setTrendAlignment(activeOrder, "with_trend");
    } else if (key === "2") {
      event.preventDefault();
      void setTrendAlignment(activeOrder, "counter_trend");
    } else if (key === "s") {
      event.preventDefault();
      if (activeOrder.tradeStyle !== "scalp") void toggleTradeStyle(activeOrder);
    } else if (key === "w") {
      event.preventDefault();
      if (activeOrder.tradeStyle !== "swing") void toggleTradeStyle(activeOrder);
    } else if (key === "a") {
      event.preventDefault();
      void toggleReviewGrade(activeOrder, "a_plus");
    } else if (key === "r") {
      event.preventDefault();
      void toggleReviewGrade(activeOrder, "red_flag");
    } else if (key === "c") {
      event.preventDefault();
      void captureChartScreenshot(activeOrder);
    } else if (event.key === "?") {
      event.preventDefault();
      setShortcutsOpen((v) => !v);
    }
  };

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

  function renderCell(
    columnId: ColumnId,
    row: SessionOrderRow,
    linked: Order | undefined,
    sessionStartDate: string,
    prevVisibleOrder: Order | undefined,
  ) {
    const { order } = row;
    const isLocked = order.reviewed && !editingIds[order.id];
    const fallbackPrev = prevBackgroundOrderById.get(order.id);
    const hasPrevSource = !!(prevVisibleOrder || fallbackPrev);
    switch (columnId) {
      case "role":
        return (
          <td key={columnId}>
            {order.role === "add" ? (
              <span className="add-branch">
                └ <span className="badge">加仓</span>
              </span>
            ) : order.role === "reverse" ? (
              <span className="reverse-branch">
                ⇄ <span className="badge badge-reverse">反手</span>
                {row.isMultiLeg ? (
                  <span className="pos-summary-tag" title={`同头寸共 ${row.positionLegCount} 笔`}>
                    {row.positionLegCount}笔 · {formatSignedMoney(row.positionProfit)}
                  </span>
                ) : null}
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
              disabled={isLocked}
              className={order.tradeStyle === "swing" ? "style-pill is-swing" : "style-pill is-scalp"}
              title={isLocked ? "已归档，点击右侧编辑后可修改" : "点击切换 Scalp / 波段"}
              onClick={() => void toggleTradeStyle(order)}
            >
              {order.tradeStyle === "swing" ? "波段" : "Scalp"}
            </button>
          </td>
        );
      case "trendAlignment":
        return (
          <td key={columnId} onClick={(event) => event.stopPropagation()}>
            {isLocked ? (
              order.trendAlignment ? (
                <span
                  className={
                    order.trendAlignment === "with_trend" ? "trend-pill is-with" : "trend-pill is-counter"
                  }
                >
                  {order.trendAlignment === "with_trend" ? "顺势" : "逆势"}
                </span>
              ) : (
                <span className="muted">—</span>
              )
            ) : (
              <div
                className={
                  trendErrorOrderId === order.id && !order.trendAlignment
                    ? "trend-segmented is-table is-error"
                    : "trend-segmented is-table"
                }
                role="group"
                aria-label={`顺逆势 ${order.tradeNumber}`}
              >
                <button
                  type="button"
                  className={order.trendAlignment === "with_trend" ? "trend-btn is-with is-active" : "trend-btn is-with"}
                  onClick={() => void setTrendAlignment(order, "with_trend")}
                >
                  顺势
                </button>
                <button
                  type="button"
                  className={
                    order.trendAlignment === "counter_trend" ? "trend-btn is-counter is-active" : "trend-btn is-counter"
                  }
                  onClick={() => void setTrendAlignment(order, "counter_trend")}
                >
                  逆势
                </button>
              </div>
            )}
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
            {linked
              ? order.role === "reverse"
                ? `反手自 #${linked.tradeNumber}`
                : `开仓 #${linked.tradeNumber}`
              : ""}
          </td>
        );
      case "background":
      case "description":
      case "improvement": {
        const noteText = getNoteValue(order, columnId).trim();
        const emptyLabel = isLocked ? "—" : "点击复盘…";
        return (
          <td
            key={columnId}
            className="notes notes-preview-cell"
            title={noteText || "点击在右侧复盘区编辑"}
            onClick={(event) => {
              event.stopPropagation();
              openOrder(order, columnId);
            }}
          >
            <div className={noteText ? "note-preview" : "note-preview is-empty"}>
              {noteText || emptyLabel}
            </div>
          </td>
        );
      }
    }
  }

  function renderOrdersTable(rows: SessionOrderRow[], sessionStartDate: string) {
    return (
      <div className="session-table-wrap">
        <table>
          <thead>
            <tr>
              <th>合约 / 方向</th>
              {visibleColumns.map((column) => (
                <th key={column.id}>{column.label}</th>
              ))}
              {activeDictColumns.map((group) => (
                <th key={`dict:${group.id}`} title={`输入 /${group.trigger} 自动填充`}>
                  {group.name}
                </th>
              ))}
              <th>复盘</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => {
              const { order } = row;
              const prevVisibleOrder = rowIndex > 0 ? rows[rowIndex - 1].order : undefined;
              const linked = order.linkedOrderId ? byId.get(order.linkedOrderId) : undefined;
              const isEditing = !!editingIds[order.id];
              const isSaving = !!savingIds[order.id];
              const rowClass = [
                "order-row",
                order.id === activeId ? "is-active" : "",
                order.reviewed ? "is-archived" : "",
                isEditing ? "is-editing" : "",
                row.isPositionStart ? "row-pos-start" : "",
                row.positionStripe === 1 ? "row-pos-alt" : "",
                row.isMultiLeg ? "row-multi-leg" : "",
                order.role === "reverse" ? "row-reverse" : "",
              ]
                .filter(Boolean)
                .join(" ");
              return (
                <tr
                  key={order.id}
                  data-order-id={order.id}
                  className={rowClass}
                  onClick={() => openOrder(order)}
                >
                  <td
                    className="instrument-cell"
                    title={`${order.symbol} · ${order.account || "未填账户"}`}
                  >
                    <span className="sym-pill">{rootSymbol(order.symbol)}</span>
                    <span className={order.side === "long" ? "side-tag is-long" : "side-tag is-short"}>
                      {order.side === "long" ? "多" : "空"}
                    </span>
                    {order.reviewGrade === "a_plus" ? (
                      <span className="grade-mini is-aplus" title="A+ 经典范例">A+</span>
                    ) : order.reviewGrade === "red_flag" ? (
                      <span className="grade-mini is-redflag" title="红牌警示">红牌</span>
                    ) : null}
                    {(order.screenshots?.length ?? 0) > 0 ? (
                      <span className="shot-count-tag" title={`已保存 ${order.screenshots.length} 张 K 线截图`}>
                        📷{order.screenshots.length}
                      </span>
                    ) : null}
                  </td>
                  {visibleColumns.map((column) =>
                    renderCell(column.id, row, linked, sessionStartDate, prevVisibleOrder),
                  )}
                  {activeDictColumns.map((group) => {
                    const tags = (order.customFields ?? {})[group.id] ?? [];
                    return (
                      <td key={`dict:${group.id}`} className="dict-cell">
                        <div className="dict-tags">
                          {tags.length > 0 ? (
                            tags.map((tag) => (
                              <span key={tag} className="dict-tag">
                                <span>{tag}</span>
                              </span>
                            ))
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </div>
                      </td>
                    );
                  })}
                  <td className="review-cell" onClick={(event) => event.stopPropagation()}>
                    <div className="review-actions">
                      {!order.reviewed ? (
                        <>
                          <button
                            type="button"
                            className="review-btn is-confirm"
                            disabled={isSaving}
                            onClick={() => void confirmOrder(order)}
                          >
                            {isSaving ? "保存…" : "确认"}
                          </button>
                          {order.profit != null && Math.abs(order.profit) < BREAKEVEN_PROFIT_THRESHOLD ? (
                            <button
                              type="button"
                              className="review-btn is-skip"
                              disabled={isSaving}
                              title={`|盈亏| < $${BREAKEVEN_PROFIT_THRESHOLD}，一键标为打平跳过`}
                              onClick={() => void skipSingleBreakeven(order)}
                            >
                              跳过
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="review-btn is-skip"
                              disabled={isSaving}
                              title="不想复盘这笔订单，直接跳过归档（不要求填顺/逆势，后续可在已归档退回）"
                              onClick={() => void skipOrderReview(order)}
                            >
                              不复盘
                            </button>
                          )}
                        </>
                      ) : !isEditing ? (
                        <>
                          <span
                            className={
                              isSkippedGrade(order.reviewGrade) ? "archived-tag is-skipped" : "archived-tag"
                            }
                          >
                            {archivedLabel(order.reviewGrade)}
                          </span>
                          <button
                            type="button"
                            className="review-btn is-edit"
                            onClick={() => startEditing(order.id)}
                          >
                            编辑
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="review-btn is-confirm"
                            disabled={isSaving}
                            onClick={() => void confirmOrder(order)}
                          >
                            {isSaving ? "保存…" : "确认"}
                          </button>
                          <button
                            type="button"
                            className="review-btn is-reopen"
                            disabled={isSaving}
                            title="取消归档，移回待复盘"
                            onClick={() => void reopenOrder(order)}
                          >
                            退回
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  function renderPositionsTable(posRows: PositionSummaryRow[]) {
    return (
      <div className="session-table-wrap">
        <table>
          <thead>
            <tr>
              <th>合约 / 方向</th>
              <th>头寸构成</th>
              <th>顺/逆势</th>
              <th>类型</th>
              <th>持仓时段</th>
              <th>均价 (进 → 出)</th>
              <th>总盈亏</th>
              <th>MAE / MFE</th>
              <th>市场背景 / 入场依据</th>
              {activeDictColumns.map((group) => (
                <th key={`pos-dict:${group.id}`}>{group.name}</th>
              ))}
              <th>复盘</th>
            </tr>
          </thead>
          <tbody>
            {posRows.map((pos) => {
              const order = pos.primaryOrder;
              const isAnyEditing = pos.legs.some((l) => !!editingIds[l.id]);
              const isSaving = pos.legs.some((l) => !!savingIds[l.id]);
              const isLocked = pos.reviewed && !isAnyEditing;
              const isActive = pos.legs.some((l) => l.id === activeId);
              const eff = analyzeOrderEfficiency({
                profit: pos.totalProfit,
                mae: pos.maxMae,
                mfe: pos.maxMfe,
                etd: null,
                entryTime: pos.entryTime,
                exitTime: pos.exitTime,
              });
              const rowClass = [
                "order-row",
                isActive ? "is-active" : "",
                pos.reviewed ? "is-archived" : "",
                isAnyEditing ? "is-editing" : "",
                pos.legCount > 1 ? "row-multi-leg" : "",
              ]
                .filter(Boolean)
                .join(" ");
              const bgText = getNoteValue(order, "background").trim();
              const descText = getNoteValue(order, "description").trim();
              const combinedPreview = [bgText, descText].filter(Boolean).join("｜");

              return (
                <tr
                  key={pos.positionId}
                  data-position-id={pos.positionId}
                  className={rowClass}
                  onClick={() => openOrder(order)}
                >
                  <td className="instrument-cell" title={`${pos.symbol} · ${pos.account || "未填账户"}`}>
                    <span className="sym-pill">{rootSymbol(pos.symbol)}</span>
                    <span className={pos.side === "long" ? "side-tag is-long" : "side-tag is-short"}>
                      {pos.side === "long" ? "多" : "空"}
                    </span>
                    {pos.reviewGrade === "a_plus" ? (
                      <span className="grade-mini is-aplus">A+</span>
                    ) : pos.reviewGrade === "red_flag" ? (
                      <span className="grade-mini is-redflag">红牌</span>
                    ) : null}
                  </td>
                  <td>
                    {pos.legCount > 1 ? (
                      <span className="pos-summary-tag">
                        {pos.legCount} 笔合单 · #{pos.legs.map((l) => l.tradeNumber).join(",#")}
                      </span>
                    ) : (
                      <span>#{order.tradeNumber}</span>
                    )}
                    {pos.totalQuantity != null ? (
                      <span className="muted"> ({pos.totalQuantity}手)</span>
                    ) : null}
                  </td>
                  <td onClick={(event) => event.stopPropagation()}>
                    {isLocked ? (
                      pos.trendAlignment ? (
                        <span
                          className={
                            pos.trendAlignment === "with_trend" ? "trend-pill is-with" : "trend-pill is-counter"
                          }
                        >
                          {pos.trendAlignment === "with_trend" ? "顺势" : "逆势"}
                        </span>
                      ) : (
                        <span className="muted">—</span>
                      )
                    ) : (
                      <div
                        className={
                          trendErrorOrderId === order.id && !pos.trendAlignment
                            ? "trend-segmented is-table is-error"
                            : "trend-segmented is-table"
                        }
                        role="group"
                        aria-label={`头寸顺逆势 ${order.tradeNumber}`}
                      >
                        <button
                          type="button"
                          className={
                            pos.trendAlignment === "with_trend" ? "trend-btn is-with is-active" : "trend-btn is-with"
                          }
                          onClick={() => void setTrendAlignment(order, "with_trend")}
                        >
                          顺势
                        </button>
                        <button
                          type="button"
                          className={
                            pos.trendAlignment === "counter_trend"
                              ? "trend-btn is-counter is-active"
                              : "trend-btn is-counter"
                          }
                          onClick={() => void setTrendAlignment(order, "counter_trend")}
                        >
                          逆势
                        </button>
                      </div>
                    )}
                  </td>
                  <td onClick={(event) => event.stopPropagation()}>
                    <button
                      type="button"
                      disabled={isLocked}
                      className={pos.tradeStyle === "swing" ? "style-pill is-swing" : "style-pill is-scalp"}
                      onClick={() => void toggleTradeStyle(order)}
                    >
                      {pos.tradeStyle === "swing" ? "波段" : "Scalp"}
                    </button>
                  </td>
                  <td title={`${formatTime(pos.entryTime)} ~ ${formatTime(pos.exitTime)}`}>
                    {pos.entryTime.slice(5, 16).replace("T", " ")} · {eff.durationLabel}
                  </td>
                  <td className="muted">
                    {pos.avgEntryPrice ?? "—"} → {pos.avgExitPrice ?? "—"}
                  </td>
                  <td className={moneyClass(pos.totalProfit)}>{formatSignedMoney(pos.totalProfit)}</td>
                  <td className="muted">
                    {pos.maxMae != null ? `-$${pos.maxMae.toFixed(0)}` : "—"} /{" "}
                    {pos.maxMfe != null ? `+$${pos.maxMfe.toFixed(0)}` : "—"}
                  </td>
                  <td
                    className="notes notes-preview-cell"
                    onClick={(event) => {
                      event.stopPropagation();
                      openOrder(order, "description");
                    }}
                  >
                    <div className={combinedPreview ? "note-preview" : "note-preview is-empty"}>
                      {combinedPreview || (isLocked ? "—" : "点击整笔头寸统一复盘…")}
                    </div>
                  </td>
                  {activeDictColumns.map((group) => {
                    const tags = pos.customFields[group.id] ?? [];
                    return (
                      <td key={`pos-dict:${group.id}`} className="dict-cell">
                        <div className="dict-tags">
                          {tags.length > 0 ? (
                            tags.map((tag) => (
                              <span key={tag} className="dict-tag">
                                <span>{tag}</span>
                              </span>
                            ))
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </div>
                      </td>
                    );
                  })}
                  <td className="review-cell" onClick={(event) => event.stopPropagation()}>
                    <div className="review-actions">
                      {!pos.reviewed ? (
                        <>
                          <button
                            type="button"
                            className="review-btn is-confirm"
                            disabled={isSaving}
                            onClick={() => void confirmOrder(order, true)}
                          >
                            {isSaving ? "保存…" : "确认"}
                          </button>
                          <button
                            type="button"
                            className="review-btn is-skip"
                            disabled={isSaving}
                            title="不想复盘这笔头寸，直接跳过归档（不要求填顺/逆势，后续可在已归档退回）"
                            onClick={() => void skipOrderReview(order, true)}
                          >
                            不复盘
                          </button>
                        </>
                      ) : !isAnyEditing ? (
                        <>
                          <span
                            className={
                              isSkippedGrade(pos.reviewGrade) ? "archived-tag is-skipped" : "archived-tag"
                            }
                          >
                            {archivedLabel(pos.reviewGrade)}
                          </span>
                          <button
                            type="button"
                            className="review-btn is-edit"
                            onClick={() => {
                              setEditingIds((prev) => {
                                const next = { ...prev };
                                for (const leg of pos.legs) next[leg.id] = true;
                                return next;
                              });
                            }}
                          >
                            编辑
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="review-btn is-confirm"
                            disabled={isSaving}
                            onClick={() => void confirmOrder(order, true)}
                          >
                            {isSaving ? "保存…" : "确认"}
                          </button>
                          <button
                            type="button"
                            className="review-btn is-reopen"
                            disabled={isSaving}
                            onClick={() => void reopenOrder(order, true)}
                          >
                            退回
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  const activeSyncPos = !!(activeOrder && shouldSyncPosition(activeOrder));
  const activePosLegs = activeOrder ? positionOrders(activeOrder) : [];
  const activeEditing = !!(
    activeOrder &&
    (activeSyncPos ? activePosLegs.some((l) => editingIds[l.id]) : editingIds[activeOrder.id])
  );
  const activeLocked = !!(activeOrder && activeOrder.reviewed && !activeEditing);
  const activeSaving = !!(activeOrder && savingIds[activeOrder.id]);
  const activePrevVisible = activeOrder ? findPrevVisibleOrder(activeOrder.id) : undefined;
  const activeFallbackPrev = activeOrder ? prevBackgroundOrderById.get(activeOrder.id) : undefined;
  const activeHasPrevSource = !!(activePrevVisible || activeFallbackPrev);
  const activeEfficiency = activeOrder ? analyzeOrderEfficiency(activeOrder) : null;
  const activeShots = activeOrder
    ? activeSyncPos
      ? [...new Set(activePosLegs.flatMap((l) => l.screenshots ?? []))]
      : activeOrder.screenshots ?? []
    : [];

  return (
    <div
      className={[
        "journal-shell",
        resizing === "x" ? "is-resizing is-resizing-x" : resizing === "y" ? "is-resizing is-resizing-y" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
    <div className="journal-left" ref={leftPaneRef}>
    <div className="journal">
      <form className="toolbar" onSubmit={(event) => event.preventDefault()}>
        <label className="file">
          <input
            type="file"
            accept=".xlsx,.xls,.csv"
            disabled={busy}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              void onFile(file);
            }}
          />
          <span>{busy ? "处理中…" : "上传成交 Excel/CSV"}</span>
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
                {formatAccountOptionLabel(name, accountProfiles[name], count)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="account-profile-btn"
          title="标记各账户的平台、种类、大小与当前状态"
          onClick={() => {
            setAccountModalFocus(selectedAccount || undefined);
            setAccountModalOpen(true);
          }}
        >
          账户标记
          {selectedAccount && accountProfiles[selectedAccount] ? (
            <>
              {formatAccountTag(accountProfiles[selectedAccount]) ? (
                <span className="account-tag-pill is-mini">
                  {formatAccountTag(accountProfiles[selectedAccount])}
                </span>
              ) : null}
              <span
                className={`account-status-pill is-mini ${
                  ACCOUNT_STATUS_META[accountProfiles[selectedAccount].status].className
                }`}
              >
                {ACCOUNT_STATUS_META[accountProfiles[selectedAccount].status].label}
              </span>
            </>
          ) : null}
        </button>
        <label className="account-filter is-compact">
          品种
          <select
            aria-label="按品种筛选"
            value={selectedSymbol}
            onChange={(event) => setSymbolFilter(event.target.value)}
          >
            <option value="">全部（{orders.length}）</option>
            {symbols.map(([name, count]) => (
              <option key={name} value={name}>
                {name}（{count}）
              </option>
            ))}
          </select>
        </label>
        <label className="account-filter is-compact">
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
        <label className="account-filter is-compact">
          顺/逆势
          <select
            aria-label="按顺逆势筛选"
            value={trendFilter}
            onChange={(event) => setTrendFilter(event.target.value as "" | TrendAlignment | "unset")}
          >
            <option value="">全部</option>
            <option value="with_trend">顺势</option>
            <option value="counter_trend">逆势</option>
            <option value="unset">未选</option>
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
        {!positionRows && !pnlSortedRows && sessions.length > 0 ? (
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

      {orders.length > 0 ? (
        <div className="review-mode-bar" role="region" aria-label="复盘状态切换">
          <div className="review-mode-left">
            <div className="review-tabs" role="tablist" aria-label="复盘视图">
              <button
                type="button"
                role="tab"
                aria-selected={reviewMode === "pending"}
                className={reviewMode === "pending" ? "review-tab is-active" : "review-tab"}
                onClick={() => setReviewMode("pending")}
              >
                <span>复盘模式</span>
                <span className="review-tab-count">{reviewCounts.pending}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={reviewMode === "archived"}
                className={reviewMode === "archived" ? "review-tab is-active" : "review-tab"}
                onClick={() => setReviewMode("archived")}
              >
                <span>已归档</span>
                <span className="review-tab-count">{reviewCounts.archived}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={reviewMode === "all"}
                className={reviewMode === "all" ? "review-tab is-active" : "review-tab"}
                onClick={() => setReviewMode("all")}
              >
                <span>全部日志</span>
                <span className="review-tab-count">{reviewCounts.total}</span>
              </button>
            </div>
            <div className="review-sort-group" role="group" aria-label="复盘粒度">
              <span className="review-sort-label">粒度</span>
              <button
                type="button"
                className={
                  viewGranularity === "order"
                    ? "review-sort-btn is-granularity is-active"
                    : "review-sort-btn is-granularity"
                }
                aria-pressed={viewGranularity === "order"}
                title="逐笔展示每条成交明细"
                onClick={() => setViewGranularity("order")}
              >
                逐笔
              </button>
              <button
                type="button"
                className={
                  viewGranularity === "position"
                    ? "review-sort-btn is-granularity is-active"
                    : "review-sort-btn is-granularity"
                }
                aria-pressed={viewGranularity === "position"}
                title="将同头寸（加仓/分批止盈）合并为一条复盘，保存与归档同步到所有子单"
                onClick={() => setViewGranularity("position")}
              >
                按头寸
              </button>
            </div>
            {reviewMode === "pending" ? (
              <div className="review-sort-group" role="group" aria-label="复盘排序">
                <span className="review-sort-label">排序</span>
                <button
                  type="button"
                  className={
                    reviewPnlSort === "profit_desc"
                      ? "review-sort-btn is-profit is-active"
                      : "review-sort-btn is-profit"
                  }
                  aria-pressed={reviewPnlSort === "profit_desc"}
                  title={
                    reviewPnlSort === "profit_desc"
                      ? "当前按盈利最多优先，再次点击恢复默认分组"
                      : "按盈利从高到低排序"
                  }
                  onClick={() => toggleReviewPnlSort("profit_desc")}
                >
                  按盈利
                </button>
                <button
                  type="button"
                  className={
                    reviewPnlSort === "loss_desc"
                      ? "review-sort-btn is-loss is-active"
                      : "review-sort-btn is-loss"
                  }
                  aria-pressed={reviewPnlSort === "loss_desc"}
                  title={
                    reviewPnlSort === "loss_desc"
                      ? "当前按亏损最多优先，再次点击恢复默认分组"
                      : "按亏损从大到小排序"
                  }
                  onClick={() => toggleReviewPnlSort("loss_desc")}
                >
                  按亏损
                </button>
              </div>
            ) : null}
            {reviewMode === "pending" && breakevenPendingOrders.length > 0 ? (
              <div className="review-sort-group" role="group" aria-label="打平单快速处理">
                <button
                  type="button"
                  className={
                    hideBreakeven
                      ? "review-sort-btn is-granularity is-active"
                      : "review-sort-btn is-granularity"
                  }
                  aria-pressed={hideBreakeven}
                  title={`隐藏 |盈亏| < $${BREAKEVEN_PROFIT_THRESHOLD} 的微幅打平单`}
                  onClick={() => setHideBreakeven((v) => !v)}
                >
                  {hideBreakeven
                    ? `已隐藏打平 (${breakevenPendingOrders.length})`
                    : `隐藏打平 (${breakevenPendingOrders.length})`}
                </button>
                {!confirmBatchSkip ? (
                  <button
                    type="button"
                    className="review-sort-btn"
                    title={`一键把当前筛选中的 ${breakevenPendingOrders.length} 笔打平单归档为「打平跳过」`}
                    onClick={() => setConfirmBatchSkip(true)}
                  >
                    跳过打平 ({breakevenPendingOrders.length})
                  </button>
                ) : (
                  <span className="batch-skip-confirm">
                    <span className="review-sort-label">
                      跳过 {breakevenPendingOrders.length} 笔打平单？
                    </span>
                    <button
                      type="button"
                      className="review-btn is-confirm"
                      disabled={batchSkipBusy}
                      onClick={() => void batchSkipBreakeven()}
                    >
                      {batchSkipBusy ? "归档中…" : "确认跳过"}
                    </button>
                    <button
                      type="button"
                      className="review-btn is-reopen"
                      disabled={batchSkipBusy}
                      onClick={() => setConfirmBatchSkip(false)}
                    >
                      取消
                    </button>
                  </span>
                )}
              </div>
            ) : null}
          </div>
          <div className="review-progress">
            <span>
              已复盘 {reviewCounts.archived} / {reviewCounts.total}（{reviewCounts.progressPct}%）
            </span>
            <div className="review-progress-bar" aria-hidden="true">
              <div className="review-progress-fill" style={{ width: `${reviewCounts.progressPct}%` }} />
            </div>
          </div>
        </div>
      ) : null}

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
            <span className="kpi-sub">
              {overview.winCount} 胜 / {overview.lossCount} 负
              {overview.breakevenCount > 0 ? ` / ${overview.breakevenCount} 平` : ""}
              {`（|盈亏| < $${BREAKEVEN_PROFIT_THRESHOLD} 算平）`}
            </span>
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

      {!positionRows && !pnlSortedRows && sessions.length > 1 ? (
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
      ) : filteredOrders.length === 0 ? (
        reviewMode === "pending" && hideBreakeven && breakevenPendingOrders.length > 0 ? (
          <div className="empty-state">
            <p>
              当前待复盘的 {breakevenPendingOrders.length} 笔订单均为微幅打平单（|盈亏| &lt; $
              {BREAKEVEN_PROFIT_THRESHOLD}），已被隐藏。
            </p>
            <div className="empty-actions">
              <button type="button" className="ghost" onClick={() => setHideBreakeven(false)}>
                显示打平单（{breakevenPendingOrders.length}）
              </button>
              <button
                type="button"
                className="ghost"
                disabled={batchSkipBusy}
                onClick={() => void batchSkipBreakeven()}
              >
                {batchSkipBusy ? "归档中…" : `一键跳过归档（${breakevenPendingOrders.length}）`}
              </button>
            </div>
          </div>
        ) : reviewMode === "pending" && reviewCounts.total > 0 && reviewCounts.pending === 0 ? (
          <div className="empty-state">
            <p>当前筛选条件下的订单已全部复盘归档。</p>
            <div className="empty-actions">
              <button type="button" className="ghost" onClick={() => setReviewMode("archived")}>
                查看已归档（{reviewCounts.archived}）
              </button>
              <button type="button" className="ghost" onClick={() => setReviewMode("all")}>
                查看全部日志
              </button>
            </div>
          </div>
        ) : reviewMode === "archived" && reviewCounts.archived === 0 && reviewCounts.total > 0 ? (
          <div className="empty-state">
            <p>还没有已归档的复盘日志，先在复盘模式中处理待复盘订单吧。</p>
            <div className="empty-actions">
              <button type="button" className="ghost" onClick={() => setReviewMode("pending")}>
                进入复盘模式（{reviewCounts.pending}）
              </button>
            </div>
          </div>
        ) : (
          <p className="empty">没有符合筛选条件的订单。</p>
        )
      ) : positionRows ? (
        <section className="session-card" key="position-view">
          <div className="session-header is-static">
            <div className="session-header-left">
              <span className="session-title">
                按头寸合并视图
                {reviewMode === "pending" && reviewPnlSort
                  ? reviewPnlSort === "profit_desc"
                    ? "（盈利最多在前）"
                    : "（亏损最多在前）"
                  : ""}
              </span>
              <span className="session-time-range">
                同头寸加仓/分批止盈已聚合，在右侧编辑或归档会同步整笔头寸
              </span>
            </div>
            <div className="session-header-right">
              <span>{positionRows.length} 个头寸</span>
              <span className={`session-pnl ${moneyClass(overview.netProfit) ?? ""}`}>
                {formatSignedMoney(overview.netProfit)}
              </span>
              <button
                type="button"
                className="review-sort-reset"
                onClick={() => setViewGranularity("order")}
              >
                切回逐笔
              </button>
            </div>
          </div>
          {renderPositionsTable(positionRows)}
        </section>
      ) : pnlSortedRows ? (
        <section className="session-card" key="pnl-sorted">
          <div className="session-header is-static">
            <div className="session-header-left">
              <span className="session-title">
                {reviewPnlSort === "profit_desc"
                  ? "按盈利排序（盈利最多在前）"
                  : "按亏损排序（亏损最多在前）"}
              </span>
              <span className="session-time-range">跨时段统一排序</span>
            </div>
            <div className="session-header-right">
              <span>{overview.orderCount} 笔待复盘</span>
              <span className={`session-pnl ${moneyClass(overview.netProfit) ?? ""}`}>
                {formatSignedMoney(overview.netProfit)}
              </span>
              <button
                type="button"
                className="review-sort-reset"
                onClick={() => setReviewPnlSort(null)}
              >
                恢复按时段
              </button>
            </div>
          </div>
          {renderOrdersTable(pnlSortedRows, "")}
        </section>
      ) : (
        sessions.map((session) => {
          const isCollapsed = !!collapsedSessions[session.sessionId];
          const isShowingAll = !!(
            chartOpen &&
            activeSessionView &&
            activeSessionView.session.sessionId === session.sessionId
          );
          const toggleCollapse = () =>
            setCollapsedSessions((prev) => ({
              ...prev,
              [session.sessionId]: !isCollapsed,
            }));
          return (
            <section className="session-card" id={session.sessionId} key={session.sessionId}>
              <div
                role="button"
                tabIndex={0}
                className={isCollapsed ? "session-header is-collapsed" : "session-header"}
                aria-expanded={!isCollapsed}
                onClick={toggleCollapse}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    toggleCollapse();
                  }
                }}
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
                    <span className="session-account">
                      {session.accounts.map((acc) => {
                        const prof = accountProfiles[acc];
                        const tag = formatAccountTag(prof);
                        const meta = prof ? ACCOUNT_STATUS_META[prof.status] : null;
                        return (
                          <span key={acc} className="session-account-item">
                            <span>{acc}</span>
                            {tag ? <span className="account-tag-pill is-mini">{tag}</span> : null}
                            {meta ? (
                              <span className={`account-status-pill is-mini ${meta.className}`}>
                                {meta.label}
                              </span>
                            ) : null}
                          </span>
                        );
                      })}
                    </span>
                  ) : null}
                </div>
                <div className="session-header-right">
                  <span>
                    {session.orderCount} 笔 · {session.positionCount} 头寸
                  </span>
                  {session.winRate != null ? (
                    <span
                      title={`${session.winCount} 胜 / ${session.lossCount} 负 / ${session.breakevenCount} 平（|盈亏| < $${BREAKEVEN_PROFIT_THRESHOLD} 算平）`}
                    >
                      胜率 {session.winRate}%
                    </span>
                  ) : session.breakevenCount > 0 ? (
                    <span
                      title={`${session.winCount} 胜 / ${session.lossCount} 负 / ${session.breakevenCount} 平（|盈亏| < $${BREAKEVEN_PROFIT_THRESHOLD} 算平）`}
                    >
                      全平
                    </span>
                  ) : null}
                  <span>
                    Scalp {session.scalpCount} / 波段 {session.swingCount}
                  </span>
                  <span className={`session-pnl ${moneyClass(session.netProfit) ?? ""}`}>
                    {formatSignedMoney(session.netProfit)}
                  </span>
                  <button
                    type="button"
                    className={isShowingAll ? "session-show-all-btn is-active" : "session-show-all-btn"}
                    title="在右侧 K 线图中一次标出该时间段内的全部订单"
                    onClick={(event) => {
                      event.stopPropagation();
                      openSessionAll(session);
                    }}
                  >
                    {isShowingAll ? "📊 展示中" : "📊 全部展示"}
                  </button>
                </div>
              </div>

              {!isCollapsed ? renderOrdersTable(session.rows, session.startDate) : null}
            </section>
          );
        })
      )}
    </div>
    {activeOrder && reviewPanelOpen ? (
      <>
      <div
        className="drawer-resize-y"
        role="separator"
        aria-orientation="horizontal"
        aria-label="上下拖动调整日志列表与复盘表单高度"
        title="上下拖动调整日志列表与复盘表单高度（双击恢复默认）"
        onMouseDown={startResizeY}
        onDoubleClick={() => {
          setReviewPanelHeight(360);
          try { localStorage.removeItem("journal-review-height"); } catch { /* ignore */ }
          requestAnimationFrame(notifyChartResize);
        }}
      />
      <section
        className="drawer-review-panel is-left-dock"
        style={{ height: reviewPanelHeight }}
        aria-label="当前订单复盘编辑"
      >
        <div className="left-review-head">
          <div className="left-review-title">
            <span className="left-review-badge">复盘表单</span>
            <strong>
              #{activeOrder.tradeNumber} {activeOrder.symbol} {sideLabel(activeOrder.side)}
            </strong>
            {activeOrder.profit != null ? (
              <span className={moneyClass(activeOrder.profit)}>
                {formatSignedMoney(activeOrder.profit)}
              </span>
            ) : null}
            {activePosLegs.length > 1 ? (
              <span className={activeSyncPos ? "pos-sync-badge" : "muted"}>
                {activeSyncPos
                  ? `头寸联动 · 同步 ${activePosLegs.length} 笔`
                  : `本头寸 ${activePosLegs.length} 笔`}
              </span>
            ) : null}
          </div>
          <div className="left-review-actions">
            {!activeOrder.reviewed ? (
              <>
                <button
                  type="button"
                  className="drawer-confirm-btn"
                  disabled={activeSaving}
                  onClick={() => void confirmOrder(activeOrder)}
                >
                  {activeSaving ? "归档中…" : "确认归档"}
                </button>
                <button
                  type="button"
                  className="drawer-skip-btn"
                  disabled={activeSaving}
                  title="不想复盘这笔订单，直接跳过并进入下一笔（不要求填顺/逆势）"
                  onClick={() => void skipOrderReview(activeOrder)}
                >
                  不复盘
                </button>
              </>
            ) : !activeEditing ? (
              <button type="button" onClick={() => startEditing(activeOrder.id)}>
                编辑
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="drawer-confirm-btn"
                  disabled={activeSaving}
                  onClick={() => void confirmOrder(activeOrder)}
                >
                  {activeSaving ? "保存…" : "确认"}
                </button>
                <button
                  type="button"
                  disabled={activeSaving}
                  onClick={() => void reopenOrder(activeOrder)}
                >
                  退回
                </button>
              </>
            )}
            <button type="button" onClick={() => setReviewPanelOpen(false)}>
              收起
            </button>
          </div>
        </div>

        <div className="drawer-dict-row">
          <div
            className={
              trendErrorOrderId === activeOrder.id && !activeOrder.trendAlignment
                ? "drawer-trend-group is-error"
                : "drawer-trend-group"
            }
          >
            <span className="drawer-dict-label">
              顺/逆势
              <span className="required-star" title="确认归档前必选">*</span>
            </span>
            <div className="trend-segmented" role="group" aria-label="顺势或逆势">
              <button
                type="button"
                disabled={activeLocked}
                className={
                  activeOrder.trendAlignment === "with_trend" ? "trend-btn is-with is-active" : "trend-btn is-with"
                }
                onClick={() => void setTrendAlignment(activeOrder, "with_trend")}
              >
                顺势
              </button>
              <button
                type="button"
                disabled={activeLocked}
                className={
                  activeOrder.trendAlignment === "counter_trend"
                    ? "trend-btn is-counter is-active"
                    : "trend-btn is-counter"
                }
                onClick={() => void setTrendAlignment(activeOrder, "counter_trend")}
              >
                逆势
              </button>
            </div>
          </div>
          {dictGroups.map((group) => {
            const tags = (activeOrder.customFields ?? {})[group.id] ?? [];
            const isPickerOpen = openDictPicker?.groupId === group.id;
            return (
              <div key={group.id} className="drawer-dict-group">
                <span className="drawer-dict-label" title={`在下方输入框输入 /${group.trigger} 也可快速选用`}>
                  {group.name}
                </span>
                <div className="dict-tags">
                  {tags.map((tag) => (
                    <span key={tag} className="dict-tag">
                      <span>{tag}</span>
                      {!activeLocked ? (
                        <button
                          type="button"
                          className="dict-tag-remove"
                          aria-label={`移除 ${tag}`}
                          onClick={() => void removeCustomTag(activeOrder, group.id, tag)}
                        >
                          ×
                        </button>
                      ) : null}
                    </span>
                  ))}
                  {activeLocked && tags.length === 0 ? <span className="muted">—</span> : null}
                  {!activeLocked && group.items.length > 0 ? (
                    <button
                      type="button"
                      className={isPickerOpen ? "dict-picker-trigger is-open" : "dict-picker-trigger"}
                      aria-expanded={isPickerOpen}
                      onClick={(event) => {
                        if (isPickerOpen) {
                          setOpenDictPicker(null);
                          return;
                        }
                        const r = event.currentTarget.getBoundingClientRect();
                        setOpenDictPicker({
                          groupId: group.id,
                          rect: { top: r.top, bottom: r.bottom, left: r.left },
                        });
                      }}
                    >
                      {group.multiSelect ? "+ 多选" : "+ 选择"}
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
          <Link href="/dictionary" className="drawer-dict-link">
            维护字典 →
          </Link>
          <button
            type="button"
            className="drawer-promote-btn"
            disabled={promotingStudy}
            title="将该笔复盘文字与 K 线截图一键沉淀到「学习资料库」"
            onClick={() => void promoteOrderToStudy(activeOrder)}
          >
            {promotingStudy ? "沉淀中…" : "📚 沉淀学习库"}
          </button>
        </div>

        {activeShots.length > 0 ? (
          <div className="drawer-screenshots-strip" aria-label="已保存 K 线截图">
            <span className="drawer-dict-label">K 线截图</span>
            <div className="drawer-shot-list">
              {activeShots.map((file) => (
                <div key={file} className="drawer-shot-thumb">
                  <button
                    type="button"
                    className="drawer-shot-open"
                    title="点击查看大图"
                    onClick={() => setLightboxShot(file)}
                  >
                    <img src={`/api/screenshots/${encodeURIComponent(file)}`} alt={`#${activeOrder.tradeNumber} K 线截图`} />
                  </button>
                  <button
                    type="button"
                    className="drawer-shot-del"
                    aria-label="删除截图"
                    title="删除截图"
                    onClick={() => void deleteOrderScreenshot(activeOrder, file)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="drawer-notes-grid">
          <div className="drawer-field is-full">
            <div className="drawer-field-head">
              <label htmlFor={`drawer-bg-${activeOrder.id}`}>
                市场背景 <span className="muted">（大周期位置 + 小周期结构，如：5m到MM / 1m抛售高潮触EMA）</span>
              </label>
              {!activeLocked ? (
                <button
                  type="button"
                  className="copy-prev-btn"
                  disabled={!activeHasPrevSource}
                  title={
                    activeFallbackPrev
                      ? `复制 #${activeFallbackPrev.tradeNumber} 的市场背景：${activeFallbackPrev.background}`
                      : activePrevVisible
                        ? `复制上一行（#${activePrevVisible.tradeNumber}）的市场背景`
                        : "当前是第一行，没有可沿用的上一行"
                  }
                  onClick={() => void copyPrevBackground(activeOrder, activePrevVisible)}
                >
                  沿用上行
                </button>
              ) : null}
            </div>
            {activeLocked ? (
              <div className={activeOrder.background.trim() ? "drawer-note-readonly" : "drawer-note-readonly is-empty"}>
                {activeOrder.background.trim() || "—"}
              </div>
            ) : (
              <textarea
                id={`drawer-bg-${activeOrder.id}`}
                ref={(el) => {
                  drawerFieldRefs.current.background = el;
                }}
                rows={2}
                placeholder="填写客观市场背景（支持输入 / 触发字典词条）"
                value={getNoteValue(activeOrder, "background")}
                onChange={(event) => handleNoteChange(activeOrder, "background", event.target)}
                onClick={(event) =>
                  syncSlashAtCursor(activeOrder, "background", event.currentTarget.value, event.currentTarget)
                }
                onKeyUp={(event) => {
                  if (
                    event.key !== "ArrowDown" &&
                    event.key !== "ArrowUp" &&
                    event.key !== "Enter" &&
                    event.key !== "Escape" &&
                    event.key !== "Tab"
                  ) {
                    syncSlashAtCursor(activeOrder, "background", event.currentTarget.value, event.currentTarget);
                  }
                }}
                onKeyDown={(event) => handleNoteKeyDown(activeOrder, "background", event)}
                onBlur={() => {
                  setSlashPopup((prev) =>
                    prev?.orderId === activeOrder.id && prev.field === "background" ? null : prev,
                  );
                  void saveNotes(activeOrder);
                }}
              />
            )}
          </div>

          <div className="drawer-field">
            <div className="drawer-field-head">
              <label htmlFor={`drawer-desc-${activeOrder.id}`}>
                入场依据 <span className="muted">（下单理由；支持 /形态 /阶段）</span>
              </label>
            </div>
            {activeLocked ? (
              <div className={activeOrder.description.trim() ? "drawer-note-readonly" : "drawer-note-readonly is-empty"}>
                {activeOrder.description.trim() || "—"}
              </div>
            ) : (
              <textarea
                id={`drawer-desc-${activeOrder.id}`}
                ref={(el) => {
                  drawerFieldRefs.current.description = el;
                }}
                rows={3}
                placeholder="当时为什么点下单？（支持输入 / 触发字典）"
                value={getNoteValue(activeOrder, "description")}
                onChange={(event) => handleNoteChange(activeOrder, "description", event.target)}
                onClick={(event) =>
                  syncSlashAtCursor(activeOrder, "description", event.currentTarget.value, event.currentTarget)
                }
                onKeyUp={(event) => {
                  if (
                    event.key !== "ArrowDown" &&
                    event.key !== "ArrowUp" &&
                    event.key !== "Enter" &&
                    event.key !== "Escape" &&
                    event.key !== "Tab"
                  ) {
                    syncSlashAtCursor(activeOrder, "description", event.currentTarget.value, event.currentTarget);
                  }
                }}
                onKeyDown={(event) => handleNoteKeyDown(activeOrder, "description", event)}
                onBlur={() => {
                  setSlashPopup((prev) =>
                    prev?.orderId === activeOrder.id && prev.field === "description" ? null : prev,
                  );
                  void saveNotes(activeOrder);
                }}
              />
            )}
          </div>

          <div className="drawer-field">
            <div className="drawer-field-head">
              <label htmlFor={`drawer-imp-${activeOrder.id}`}>
                复盘改进 <span className="muted">（可输入 /失败原因 打标）</span>
              </label>
            </div>
            {activeLocked ? (
              <div className={activeOrder.improvement.trim() ? "drawer-note-readonly" : "drawer-note-readonly is-empty"}>
                {activeOrder.improvement.trim() || "—"}
              </div>
            ) : (
              <textarea
                id={`drawer-imp-${activeOrder.id}`}
                ref={(el) => {
                  drawerFieldRefs.current.improvement = el;
                }}
                rows={3}
                placeholder="下次如何改进？（输入 /失败原因 选词并自动归类）"
                value={getNoteValue(activeOrder, "improvement")}
                onChange={(event) => handleNoteChange(activeOrder, "improvement", event.target)}
                onClick={(event) =>
                  syncSlashAtCursor(activeOrder, "improvement", event.currentTarget.value, event.currentTarget)
                }
                onKeyUp={(event) => {
                  if (
                    event.key !== "ArrowDown" &&
                    event.key !== "ArrowUp" &&
                    event.key !== "Enter" &&
                    event.key !== "Escape" &&
                    event.key !== "Tab"
                  ) {
                    syncSlashAtCursor(activeOrder, "improvement", event.currentTarget.value, event.currentTarget);
                  }
                }}
                onKeyDown={(event) => handleNoteKeyDown(activeOrder, "improvement", event)}
                onBlur={() => {
                  setSlashPopup((prev) =>
                    prev?.orderId === activeOrder.id && prev.field === "improvement" ? null : prev,
                  );
                  void saveNotes(activeOrder);
                }}
              />
            )}
          </div>
        </div>
      </section>
      </>
    ) : null}
    </div>
    {chartMounted ? (
      <>
      {chartOpen ? (
        <div
          className="drawer-resize-x"
          role="separator"
          aria-orientation="vertical"
          aria-label="左右拖动调整宽度"
          title="左右拖动调整日志与图表宽度（双击恢复默认）"
          onMouseDown={startResizeX}
          onDoubleClick={() => {
            setDrawerWidth(null);
            try { localStorage.removeItem("journal-drawer-width"); } catch { /* ignore */ }
            requestAnimationFrame(notifyChartResize);
          }}
        />
      ) : null}
      <aside
        ref={drawerRef}
        className={[
          chartOpen ? "chart-drawer" : "chart-drawer is-closed",
          resizing ? "is-resizing" : "",
        ]
          .filter(Boolean)
          .join(" ")}
        style={chartOpen && drawerWidth != null ? { width: drawerWidth, flex: `0 0 ${drawerWidth}px` } : undefined}
        aria-hidden={!chartOpen}
      >
        <header>
          <div className="chart-drawer-meta">
            {activeSessionView ? (
              <>
                <span className="session-chart-badge">时段全部</span>
                <span>{activeSessionView.session.label}</span>
                <span className="muted">{activeSessionView.session.timeRangeText}</span>
                {activeSessionView.symbolBuckets.length > 1 ? (
                  <span className="session-sym-switch" role="group" aria-label="切换时段内品种">
                    {activeSessionView.symbolBuckets.map((bucket) => (
                      <button
                        key={bucket.symbol}
                        type="button"
                        className={
                          bucket.symbol === activeSessionView.activeSymbol
                            ? "session-sym-btn is-active"
                            : "session-sym-btn"
                        }
                        onClick={() => openSessionAll(activeSessionView.session, bucket.symbol)}
                      >
                        {bucket.symbol} {bucket.orders.length}笔
                      </button>
                    ))}
                  </span>
                ) : (
                  <span className="sym-chip">
                    {activeSessionView.activeSymbol} · {activeSessionView.orders.length} 笔
                  </span>
                )}
                <span className={moneyClass(activeSessionView.totalProfit)}>
                  {formatSignedMoney(activeSessionView.totalProfit)}
                </span>
              </>
            ) : activeOrder ? (
              <>
                <span>
                  #{activeOrder.tradeNumber} {activeOrder.symbol} {sideLabel(activeOrder.side)}
                </span>
                {activeOrder.profit != null ? (
                  <span className={moneyClass(activeOrder.profit)}>
                    {formatSignedMoney(activeOrder.profit)}
                  </span>
                ) : null}
                {activePosLegs.length > 1 ? (
                  <span className={activeSyncPos ? "pos-sync-badge" : "muted"}>
                    {activeSyncPos
                      ? `头寸联动 · 同步 ${activePosLegs.length} 笔`
                      : `本头寸 ${activePosLegs.length} 笔`}
                  </span>
                ) : null}
                <button
                  type="button"
                  disabled={activeLocked}
                  className={activeOrder.tradeStyle === "swing" ? "style-pill is-swing" : "style-pill is-scalp"}
                  title={activeLocked ? "已归档，点击编辑后可修改" : "点击切换 Scalp / 波段 (快捷键 S/W)"}
                  onClick={() => void toggleTradeStyle(activeOrder)}
                >
                  {activeOrder.tradeStyle === "swing" ? "波段" : "Scalp"}
                </button>
                <button
                  type="button"
                  className={activeOrder.reviewGrade === "a_plus" ? "grade-btn is-aplus is-active" : "grade-btn is-aplus"}
                  title="标为 ⭐ A+ 经典范例 (快捷键 A)"
                  onClick={() => void toggleReviewGrade(activeOrder, "a_plus")}
                >
                  ⭐ A+
                </button>
                <button
                  type="button"
                  className={
                    activeOrder.reviewGrade === "red_flag" ? "grade-btn is-redflag is-active" : "grade-btn is-redflag"
                  }
                  title="标为 🚩 红牌警示案例 (快捷键 R)"
                  onClick={() => void toggleReviewGrade(activeOrder, "red_flag")}
                >
                  🚩 红牌
                </button>
                {activeLocked ? (
                  <span
                    className={
                      isSkippedGrade(activeOrder.reviewGrade) ? "archived-tag is-skipped" : "archived-tag"
                    }
                  >
                    {archivedLabel(activeOrder.reviewGrade)}
                  </span>
                ) : null}
              </>
            ) : (
              <span>图表</span>
            )}
          </div>
          <div className="chart-drawer-actions">
            {activeSessionView ? (
              activeOrder ? (
                <button type="button" onClick={() => setSessionChartView(null)}>
                  回到单笔
                </button>
              ) : null
            ) : activeOrder ? (
              <>
                <button
                  type="button"
                  disabled={capturingShot}
                  title="截取当前图表画面并保存到本地 (快捷键 C)"
                  onClick={() => void captureChartScreenshot(activeOrder)}
                >
                  {capturingShot ? "截图中…" : "📷 截K线"}
                </button>
                <div className="shortcuts-anchor">
                  <button
                    type="button"
                    aria-expanded={shortcutsOpen}
                    title="查看复盘键盘快捷键"
                    onClick={() => setShortcutsOpen((v) => !v)}
                  >
                    ? 快捷键
                  </button>
                  {shortcutsOpen ? (
                    <div className="shortcuts-popover" role="dialog" aria-label="键盘快捷键说明">
                      <div className="shortcuts-head">
                        <span>复盘快捷键流</span>
                        <button type="button" onClick={() => setShortcutsOpen(false)}>×</button>
                      </div>
                      <ul>
                        <li><kbd>↓</kbd> / <kbd>J</kbd> <span>下一笔待复盘</span></li>
                        <li><kbd>↑</kbd> / <kbd>K</kbd> <span>上一笔待复盘</span></li>
                        <li><kbd>1</kbd> / <kbd>2</kbd> <span>设为顺势 / 逆势</span></li>
                        <li><kbd>S</kbd> / <kbd>W</kbd> <span>切换 Scalp / 波段</span></li>
                        <li><kbd>A</kbd> / <kbd>R</kbd> <span>标记 ⭐ A+ / 🚩 红牌</span></li>
                        <li><kbd>C</kbd> <span>截取当前 K 线图</span></li>
                        <li><kbd>⌘/Ctrl + Enter</kbd> <span>确认归档并跳下一笔</span></li>
                        <li><kbd>Esc</kbd> <span>收起弹窗或抽屉</span></li>
                      </ul>
                    </div>
                  ) : null}
                </div>
                <button type="button" onClick={() => setReviewPanelOpen((v) => !v)}>
                  {reviewPanelOpen ? "收起复盘" : "展开复盘"}
                </button>
                {!activeOrder.reviewed ? (
                  <button
                    type="button"
                    className="drawer-confirm-btn"
                    disabled={activeSaving}
                    onClick={() => void confirmOrder(activeOrder)}
                  >
                    {activeSaving ? "归档中…" : "确认归档"}
                  </button>
                ) : !activeEditing ? (
                  <button type="button" onClick={() => startEditing(activeOrder.id)}>
                    编辑
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="drawer-confirm-btn"
                      disabled={activeSaving}
                      onClick={() => void confirmOrder(activeOrder)}
                    >
                      {activeSaving ? "保存…" : "确认"}
                    </button>
                    <button
                      type="button"
                      disabled={activeSaving}
                      onClick={() => void reopenOrder(activeOrder)}
                    >
                      退回
                    </button>
                  </>
                )}
              </>
            ) : null}
            <button type="button" onClick={() => setChartOpen(false)}>关闭</button>
          </div>
        </header>
        {!activeSessionView && activeOrder && activeEfficiency ? (
          <div className="drawer-efficiency-bar" aria-label="持仓效率与风险指标">
            <span className="eff-metric">
              持仓 <strong>{activeEfficiency.durationLabel}</strong>
            </span>
            <span className="eff-metric">
              MAE <strong className="down">{activeEfficiency.maeMag != null ? `-$${activeEfficiency.maeMag.toFixed(2)}` : "—"}</strong>
            </span>
            <span className="eff-metric">
              MFE <strong className="up">{activeEfficiency.mfeMag != null ? `+$${activeEfficiency.mfeMag.toFixed(2)}` : "—"}</strong>
            </span>
            {activeEfficiency.capturePct != null ? (
              <span className="eff-metric">
                盈利捕获 <strong>{activeEfficiency.capturePct}%</strong>
              </span>
            ) : null}
            <div className="eff-alerts">
              {activeEfficiency.alerts.map((alert) => (
                <span key={alert.label} className={`eff-alert is-${alert.kind}`} title={alert.detail}>
                  {alert.label}：{alert.detail}
                </span>
              ))}
            </div>
          </div>
        ) : null}
        <iframe
          ref={frameRef}
          title="这笔订单的图表"
          src="/chart/static/market_chart.html"
          onLoad={() => {
            if (activeSessionView && activeSessionView.orders.length > 0) {
              postTradesList(activeSessionView.orders);
            } else if (activeOrder) {
              postTrade(activeOrder);
            }
          }}
        />
      </aside>
      </>
    ) : null}
    {importModal ? (
      <ImportConflictModal
        state={importModal}
        busy={busy}
        onCancel={() => setImportModal(null)}
        onConfirmOrders={confirmOrdersImport}
        onConfirmKline={confirmKlineImport}
        onChangeKlineSymbol={changeKlinePreviewSymbol}
      />
    ) : null}
    {slashPopup ? (() => {
      const popupOrder = byId.get(slashPopup.orderId);
      if (!popupOrder) return null;
      const openAbove =
        typeof window !== "undefined" && slashPopup.rect.bottom + 240 > window.innerHeight;
      const top = openAbove ? Math.max(8, slashPopup.rect.top - 234) : slashPopup.rect.bottom + 4;
      const left =
        typeof window !== "undefined"
          ? Math.min(slashPopup.rect.left, Math.max(8, window.innerWidth - 300))
          : slashPopup.rect.left;
      const { match, highlightIndex } = slashPopup;
      return (
        <div
          className="slash-popup"
          role="listbox"
          aria-label="字典快捷选择"
          style={{ top, left }}
        >
          <div className="slash-popup-head">
            <span>
              {match.mode === "groups"
                ? "选择字典字段"
                : `${match.activeGroup?.name ?? ""}（/${match.activeGroup?.trigger ?? ""}）`}
            </span>
            <Link href="/dictionary" className="slash-popup-manage" onMouseDown={(e) => e.preventDefault()}>
              维护字典 →
            </Link>
          </div>
          {match.mode === "groups" ? (
            <div className="slash-popup-list">
              {match.groups.map((group, idx) => (
                <button
                  type="button"
                  key={group.id}
                  className={idx === highlightIndex ? "slash-popup-item is-active" : "slash-popup-item"}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectSlashGroup(group)}
                >
                  <span>{group.name}</span>
                  <span className="slash-popup-meta">
                    /{group.trigger} · {group.items.length}词
                  </span>
                </button>
              ))}
            </div>
          ) : match.items.length === 0 ? (
            <div className="slash-popup-empty">
              没有匹配的词条，可在「维护字典」中添加
            </div>
          ) : (
            <>
              <div className="slash-popup-list">
                {match.items.map((item, idx) => {
                  const group = match.activeGroup;
                  const checked = group
                    ? ((popupOrder.customFields ?? {})[group.id] ?? []).includes(item.label)
                    : false;
                  return (
                    <button
                      type="button"
                      key={item.id}
                      className={[
                        "slash-popup-item",
                        idx === highlightIndex ? "is-active" : "",
                        checked ? "is-selected" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        if (group) {
                          void selectSlashItem(popupOrder, slashPopup.field, group, item);
                        }
                      }}
                    >
                      <span className="slash-item-main">
                        {group?.multiSelect ? (
                          <span className={checked ? "slash-check is-checked" : "slash-check"} aria-hidden="true">
                            {checked ? "✓" : ""}
                          </span>
                        ) : null}
                        <span>{item.label}</span>
                      </span>
                      <span className="slash-popup-meta">
                        {group?.multiSelect ? (checked ? "已选" : "点选") : `存入「${group?.name}」`}
                      </span>
                    </button>
                  );
                })}
              </div>
              {match.activeGroup?.multiSelect ? (
                <div className="slash-popup-footer">
                  <span className="muted">支持多选：可连续勾选，Esc 或点完成收起</span>
                  <button
                    type="button"
                    className="slash-done-btn"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setSlashPopup(null);
                      activeTextareaRef.current?.focus();
                    }}
                  >
                    完成
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
      );
    })() : null}
    {openDictPicker && activeOrder ? (() => {
      const group = dictGroups.find((g) => g.id === openDictPicker.groupId);
      if (!group) return null;
      const selectedTags = (activeOrder.customFields ?? {})[group.id] ?? [];
      const openAbove =
        typeof window !== "undefined" && openDictPicker.rect.bottom + 260 > window.innerHeight;
      const top = openAbove ? Math.max(8, openDictPicker.rect.top - 252) : openDictPicker.rect.bottom + 6;
      const left =
        typeof window !== "undefined"
          ? Math.min(openDictPicker.rect.left, Math.max(8, window.innerWidth - 280))
          : openDictPicker.rect.left;
      return (
        <div
          ref={dictPopoverRef}
          className="dict-picker-popover"
          role="dialog"
          aria-label={`选择${group.name}`}
          style={{ top, left }}
        >
          <div className="slash-popup-head">
            <span>
              {group.name}（{group.multiSelect ? "多选" : "单选"}）
            </span>
            <button
              type="button"
              className="slash-done-btn"
              onClick={() => setOpenDictPicker(null)}
            >
              完成
            </button>
          </div>
          <div className="dict-picker-list">
            {group.items.map((item) => {
              const checked = selectedTags.includes(item.label);
              return (
                <button
                  type="button"
                  key={item.id}
                  className={checked ? "slash-popup-item is-selected" : "slash-popup-item"}
                  onClick={() => void toggleCustomTag(activeOrder, group, item.label)}
                >
                  <span className="slash-item-main">
                    <span className={checked ? "slash-check is-checked" : "slash-check"} aria-hidden="true">
                      {checked ? "✓" : ""}
                    </span>
                    <span>{item.label}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      );
    })() : null}
    {lightboxShot ? (
      <div
        className="screenshot-lightbox"
        role="dialog"
        aria-label="K 线截图预览"
        onClick={() => setLightboxShot(null)}
      >
        <div className="screenshot-lightbox-body" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="screenshot-lightbox-close"
            onClick={() => setLightboxShot(null)}
          >
            关闭 (Esc)
          </button>
          <img
            src={`/api/screenshots/${encodeURIComponent(lightboxShot)}`}
            alt="K 线图大图"
          />
        </div>
      </div>
    ) : null}
    {accountModalOpen ? (
      <AccountProfilesModal
        accounts={accountSummaries}
        profiles={accountProfiles}
        focusAccount={accountModalFocus}
        onSaved={(profile) => {
          setAccountProfiles((prev) => ({ ...prev, [profile.account]: profile }));
        }}
        onClose={() => setAccountModalOpen(false)}
      />
    ) : null}
    </div>
  );
}
