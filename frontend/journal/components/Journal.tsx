"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { JOURNAL_COLUMNS, type JournalColumnId } from "@/lib/columns";
import {
  BREAKEVEN_PROFIT_THRESHOLD,
  groupOrdersIntoSessions,
  rootSymbol,
  summarizeWinRate,
  type SessionOrderRow,
} from "@/lib/groupSessions";
import type { OrderImportDecisions, OrderImportPreview } from "@/lib/importDiff";
import {
  applySlashSelection,
  detectSlashCommand,
  removeCustomFieldValue,
  toggleCustomFieldValue,
  type SlashMatch,
} from "@/lib/slashDict";
import type { DictGroup, DictItem, Order, TradeStyle, TrendAlignment } from "@/lib/types";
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
type ReviewMode = "pending" | "archived" | "all";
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
}: {
  initialOrders: Order[];
  initialVisibleIds: ColumnId[];
  initialDictGroups: DictGroup[];
}) {
  const router = useRouter();
  const [orders, setOrders] = useState(initialOrders);
  const [dictGroups, setDictGroups] = useState(initialDictGroups);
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
  const [editingIds, setEditingIds] = useState<Record<string, boolean>>({});
  const [savingIds, setSavingIds] = useState<Record<string, boolean>>({});
  const [reviewPanelOpen, setReviewPanelOpen] = useState(true);
  const [drawerWidth, setDrawerWidth] = useState<number | null>(null);
  const [reviewPanelHeight, setReviewPanelHeight] = useState<number>(360);
  const [resizing, setResizing] = useState<null | "x" | "y">(null);
  const [newestFirst, setNewestFirst] = useState(true);
  const [collapsedSessions, setCollapsedSessions] = useState<Record<string, boolean>>({});
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [visibleIds, setVisibleIds] = useState<ColumnId[]>(initialVisibleIds);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const columnPickerRef = useRef<HTMLDivElement>(null);
  const activeTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const drawerFieldRefs = useRef<Partial<Record<NoteField, HTMLTextAreaElement | null>>>({});
  const patchSeqRef = useRef<Record<string, number>>({});
  const dictPopoverRef = useRef<HTMLDivElement>(null);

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
      const drawerHeight = drawerRef.current?.clientHeight ?? window.innerHeight - 48;
      const maxHeight = Math.max(220, drawerHeight - 180);
      const next = Math.round(Math.min(Math.max(150, startHeight + (startY - moveEvent.clientY)), maxHeight));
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
    const trades = positionOrders(order).map(chartTrade);
    frame.postMessage(
      { type: "journal:focus-order", trade: trades[0] ?? chartTrade(order), trades },
      window.location.origin,
    );
    frame.postMessage({ type: "journal:panel-visible" }, window.location.origin);
  }

  function openOrder(order: Order, focusField?: NoteField) {
    setChartMounted(true);
    setChartOpen(true);
    setActiveId(order.id);
    if (focusField) {
      setReviewPanelOpen(true);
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
    if (!chartOpen || !activeOrder) return;
    postTrade(activeOrder);
  }, [chartOpen, activeOrder]);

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

  const filteredOrders = useMemo(() => {
    if (reviewMode === "pending") return baseFilteredOrders.filter((order) => !order.reviewed);
    if (reviewMode === "archived") return baseFilteredOrders.filter((order) => order.reviewed);
    return baseFilteredOrders;
  }, [baseFilteredOrders, reviewMode]);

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

      const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [field]: nextText, customFields: nextCustomFields }),
      });
      if (patchSeqRef.current[order.id] !== seq) return;
      if (!response.ok) {
        const payload = (await response.json()) as { error?: string };
        setError(payload.error || "写入字典字段失败");
        setOrders((prev) =>
          prev.map((row) => (row.id === order.id ? { ...row, ...previousSnapshot } : row)),
        );
        return;
      }
      const updated = (await response.json()) as Order;
      if (patchSeqRef.current[order.id] !== seq) return;
      setOrders((prev) => prev.map((row) => (row.id === order.id ? updated : row)));
      clearOrderDrafts(order.id, [field]);
      setStatus(`已记录「${group.name}」：${item.label}`);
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

    const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [field]: nextText, customFields: nextCustomFields }),
    });
    if (patchSeqRef.current[order.id] !== seq) return;
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      setError(payload.error || "写入字典字段失败");
      setOrders((prev) =>
        prev.map((row) => (row.id === order.id ? { ...row, ...previousSnapshot } : row)),
      );
      return;
    }
    const updated = (await response.json()) as Order;
    if (patchSeqRef.current[order.id] !== seq) return;
    setOrders((prev) => prev.map((row) => (row.id === order.id ? updated : row)));
    setStatus(
      added ? `已勾选「${group.name}」：${item.label}（可继续多选）` : `已取消「${group.name}」：${item.label}`,
    );
  }

  async function patchCustomFields(order: Order, nextCustomFields: Record<string, string[]>, successMsg?: string) {
    const previous = order.customFields ?? {};
    const seq = (patchSeqRef.current[order.id] ?? 0) + 1;
    patchSeqRef.current[order.id] = seq;
    setError("");
    setOrders((prev) =>
      prev.map((item) => (item.id === order.id ? { ...item, customFields: nextCustomFields } : item)),
    );
    const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ customFields: nextCustomFields }),
    });
    if (patchSeqRef.current[order.id] !== seq) return;
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      setError(payload.error || "字段更新失败");
      setOrders((prev) =>
        prev.map((item) => (item.id === order.id ? { ...item, customFields: previous } : item)),
      );
      return;
    }
    const updated = (await response.json()) as Order;
    if (patchSeqRef.current[order.id] !== seq) return;
    setOrders((prev) => prev.map((item) => (item.id === order.id ? updated : item)));
    if (successMsg) setStatus(successMsg);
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
    const background = getNoteValue(order, "background");
    const description = getNoteValue(order, "description");
    const improvement = getNoteValue(order, "improvement");
    if (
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
    setOrders((prev) =>
      prev.map((item) =>
        item.id === order.id ? { ...item, background, description, improvement } : item,
      ),
    );
    const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ background, description, improvement }),
    });
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      setError(payload.error || "保存失败");
      setOrders((prev) =>
        prev.map((item) => (item.id === order.id ? { ...item, ...previousSnapshot } : item)),
      );
      return;
    }
    clearOrderDrafts(order.id);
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
    const prevStyle = order.tradeStyle;
    const nextStyle: TradeStyle = order.tradeStyle === "swing" ? "scalp" : "swing";
    setError("");
    setOrders((prev) =>
      prev.map((item) => (item.id === order.id ? { ...item, tradeStyle: nextStyle } : item)),
    );
    const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tradeStyle: nextStyle }),
    });
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      setError(payload.error || "类型更新失败");
      setOrders((prev) =>
        prev.map((item) => (item.id === order.id ? { ...item, tradeStyle: prevStyle } : item)),
      );
    }
  }

  async function setTrendAlignment(order: Order, nextTrend: TrendAlignment) {
    if (order.reviewed && !editingIds[order.id]) return;
    if (order.trendAlignment === nextTrend) return;
    const prevTrend = order.trendAlignment;
    setError("");
    if (trendErrorOrderId === order.id) setTrendErrorOrderId(null);
    setOrders((prev) =>
      prev.map((item) => (item.id === order.id ? { ...item, trendAlignment: nextTrend } : item)),
    );
    const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trendAlignment: nextTrend }),
    });
    if (!response.ok) {
      const payload = (await response.json()) as { error?: string };
      setError(payload.error || "顺/逆势更新失败");
      setOrders((prev) =>
        prev.map((item) => (item.id === order.id ? { ...item, trendAlignment: prevTrend } : item)),
      );
    }
  }

  function startEditing(orderId: string) {
    setError("");
    setEditingIds((prev) => ({ ...prev, [orderId]: true }));
  }

  async function confirmOrder(order: Order) {
    if (savingIds[order.id]) return;
    if (!order.trendAlignment) {
      setTrendErrorOrderId(order.id);
      setError(`#${order.tradeNumber} 确认归档前必须先选择「顺势」或「逆势」`);
      openOrder(order);
      setReviewPanelOpen(true);
      return;
    }
    const { background, description, improvement } = readRowNotes(order);
    setSavingIds((prev) => ({ ...prev, [order.id]: true }));
    setError("");
    if (trendErrorOrderId === order.id) setTrendErrorOrderId(null);
    try {
      const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ background, description, improvement, reviewed: true }),
      });
      const payload = (await response.json()) as Order & { error?: string };
      if (!response.ok) {
        throw new Error(payload.error || "确认归档失败");
      }
      setOrders((prev) => prev.map((item) => (item.id === order.id ? payload : item)));
      clearOrderDrafts(order.id);
      setEditingIds((prev) => {
        if (!prev[order.id]) return prev;
        const next = { ...prev };
        delete next[order.id];
        return next;
      });
      setStatus(`已确认归档 #${order.tradeNumber}`);
      if (reviewMode === "pending" && chartOpen && activeId === order.id) {
        const orderedQueue = sessions.flatMap((s) => s.rows.map((r) => r.order));
        const idx = orderedQueue.findIndex((item) => item.id === order.id);
        const remaining = orderedQueue.filter((item) => item.id !== order.id && !item.reviewed);
        const nextOrder =
          idx >= 0
            ? orderedQueue.slice(idx + 1).find((item) => !item.reviewed) ?? remaining[0] ?? null
            : remaining[0] ?? null;
        setActiveId(nextOrder?.id ?? null);
      }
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

  async function reopenOrder(order: Order) {
    if (savingIds[order.id]) return;
    setSavingIds((prev) => ({ ...prev, [order.id]: true }));
    setError("");
    try {
      const response = await fetch(`/api/orders/${encodeURIComponent(order.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewed: false }),
      });
      const payload = (await response.json()) as Order & { error?: string };
      if (!response.ok) {
        throw new Error(payload.error || "退回失败");
      }
      setOrders((prev) => prev.map((item) => (item.id === order.id ? payload : item)));
      clearOrderDrafts(order.id);
      setEditingIds((prev) => {
        if (!prev[order.id]) return prev;
        const next = { ...prev };
        delete next[order.id];
        return next;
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
            {linked ? `开仓 #${linked.tradeNumber}` : ""}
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

  return (
    <div
      className={[
        "journal-shell",
        resizing === "x" ? "is-resizing is-resizing-x" : resizing === "y" ? "is-resizing is-resizing-y" : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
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

      {orders.length > 0 ? (
        <div className="review-mode-bar" role="region" aria-label="复盘状态切换">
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
        reviewMode === "pending" && reviewCounts.total > 0 && reviewCounts.pending === 0 ? (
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
                        {activeDictColumns.map((group) => (
                          <th key={`dict:${group.id}`} title={`输入 /${group.trigger} 自动填充`}>
                            {group.name}
                          </th>
                        ))}
                        <th>复盘</th>
                      </tr>
                    </thead>
                    <tbody>
                      {session.rows.map((row, rowIndex) => {
                        const { order } = row;
                        const prevVisibleOrder = rowIndex > 0 ? session.rows[rowIndex - 1].order : undefined;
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
                            </td>
                            {visibleColumns.map((column) =>
                              renderCell(column.id, row, linked, session.startDate, prevVisibleOrder),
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
                                  <button
                                    type="button"
                                    className="review-btn is-confirm"
                                    disabled={isSaving}
                                    onClick={() => void confirmOrder(order)}
                                  >
                                    {isSaving ? "保存…" : "确认"}
                                  </button>
                                ) : !isEditing ? (
                                  <>
                                    <span className="archived-tag">已归档</span>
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
              ) : null}
            </section>
          );
        })
      )}
    </div>
    {chartMounted ? (() => {
      const activeEditing = !!(activeOrder && editingIds[activeOrder.id]);
      const activeLocked = !!(activeOrder && activeOrder.reviewed && !activeEditing);
      const activeSaving = !!(activeOrder && savingIds[activeOrder.id]);
      const activePrevVisible = activeOrder ? findPrevVisibleOrder(activeOrder.id) : undefined;
      const activeFallbackPrev = activeOrder ? prevBackgroundOrderById.get(activeOrder.id) : undefined;
      const activeHasPrevSource = !!(activePrevVisible || activeFallbackPrev);
      return (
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
            {activeOrder ? (
              <>
                <span>
                  #{activeOrder.tradeNumber} {activeOrder.symbol} {sideLabel(activeOrder.side)}
                </span>
                {activeOrder.profit != null ? (
                  <span className={moneyClass(activeOrder.profit)}>
                    {formatSignedMoney(activeOrder.profit)}
                  </span>
                ) : null}
                {positionOrders(activeOrder).length > 1 ? (
                  <span className="muted">本头寸 {positionOrders(activeOrder).length} 笔</span>
                ) : null}
                <button
                  type="button"
                  disabled={activeLocked}
                  className={activeOrder.tradeStyle === "swing" ? "style-pill is-swing" : "style-pill is-scalp"}
                  title={activeLocked ? "已归档，点击编辑后可修改" : "点击切换 Scalp / 波段"}
                  onClick={() => void toggleTradeStyle(activeOrder)}
                >
                  {activeOrder.tradeStyle === "swing" ? "波段" : "Scalp"}
                </button>
                {activeLocked ? <span className="archived-tag">已归档</span> : null}
              </>
            ) : (
              <span>图表</span>
            )}
          </div>
          <div className="chart-drawer-actions">
            {activeOrder ? (
              <>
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
        <iframe
          ref={frameRef}
          title="这笔订单的图表"
          src="/chart/static/market_chart.html"
          onLoad={() => {
            if (activeOrder) postTrade(activeOrder);
          }}
        />
        {activeOrder && reviewPanelOpen ? (
          <>
          <div
            className="drawer-resize-y"
            role="separator"
            aria-orientation="horizontal"
            aria-label="上下拖动调整图表与复盘区高度"
            title="上下拖动调整图表与复盘输入区高度（双击恢复默认）"
            onMouseDown={startResizeY}
            onDoubleClick={() => {
              setReviewPanelHeight(360);
              try { localStorage.removeItem("journal-review-height"); } catch { /* ignore */ }
              requestAnimationFrame(notifyChartResize);
            }}
          />
          <section
            className="drawer-review-panel"
            style={{ height: reviewPanelHeight }}
            aria-label="当前订单复盘编辑"
          >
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
            </div>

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
      </aside>
      </>
      );
    })() : null}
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
    </div>
  );
}
