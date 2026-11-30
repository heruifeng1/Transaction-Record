"use client";

import { useMemo, useRef, useState } from "react";
import { groupOrdersIntoSessions, rootSymbol } from "@/lib/groupSessions";
import type { Order } from "@/lib/types";

const WEEK_MINUTES = 7 * 1440;
const WEEKDAY_SHORT = ["一", "二", "三", "四", "五", "六", "日"] as const;

function signedMoney(value: number | null): string {
  if (value == null) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function toInput(value: string): string {
  return value.slice(0, 16);
}

function addDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function mondayOf(dateStr: string): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay();
  const offset = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + offset);
  return dt.toISOString().slice(0, 10);
}

function minutesOfDay(iso: string): number {
  const hh = Number(iso.slice(11, 13)) || 0;
  const mm = Number(iso.slice(14, 16)) || 0;
  return hh * 60 + mm;
}

function minutesFromMonday(iso: string, monday: string): number {
  const dayIndex = Math.round(
    (Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) - Date.parse(`${monday}T00:00:00Z`)) / 86400000,
  );
  return dayIndex * 1440 + minutesOfDay(iso);
}

function timeAtWeek(monday: string, minutes: number): string {
  const clamped = Math.max(0, Math.min(WEEK_MINUTES - 1, Math.round(minutes)));
  const dayOffset = Math.floor(clamped / 1440);
  const inDay = clamped % 1440;
  const date = addDays(monday, dayOffset);
  const hh = String(Math.floor(inDay / 60)).padStart(2, "0");
  const mm = String(inDay % 60).padStart(2, "0");
  return `${date}T${hh}:${mm}`;
}

function weekRangeStyle(
  monday: string,
  startTime: string,
  endTime: string,
): { left: string; width: string } | null {
  if (!startTime || !endTime) return null;
  const weekEnd = addDays(monday, 6);
  if (startTime.slice(0, 10) > weekEnd || endTime.slice(0, 10) < monday) return null;
  const startMin = startTime.slice(0, 10) < monday ? 0 : minutesFromMonday(startTime, monday);
  const endMin = endTime.slice(0, 10) > weekEnd ? WEEK_MINUTES : minutesFromMonday(endTime, monday);
  return {
    left: `${(startMin / WEEK_MINUTES) * 100}%`,
    width: `${(Math.max(endMin - startMin, 20) / WEEK_MINUTES) * 100}%`,
  };
}

function pctFromEvent(el: HTMLElement, clientX: number): number {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
}

export default function OrderTimeline({
  orders,
  startTime,
  endTime,
  onRangeChange,
}: {
  orders: Order[];
  startTime: string;
  endTime: string;
  onRangeChange: (start: string, end: string) => void;
}) {
  const liveOrders = useMemo(
    () =>
      orders
        .filter((order) => order.source !== "benchmark")
        .sort((a, b) => a.entryTime.localeCompare(b.entryTime)),
    [orders],
  );
  const sessions = useMemo(() => groupOrdersIntoSessions(liveOrders), [liveOrders]);
  const denseSessions = sessions.filter((s) => s.densityTag === "密集").slice(0, 8);

  const weeks = useMemo(() => {
    const map = new Map<string, Order[]>();
    for (const order of liveOrders) {
      const monday = mondayOf(order.entryTime.slice(0, 10));
      const list = map.get(monday) ?? [];
      list.push(order);
      map.set(monday, list);
    }
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [liveOrders]);

  const [hover, setHover] = useState<{ order: Order; x: number; y: number } | null>(null);
  const dragRef = useRef<{ monday: string; originPct: number; el: HTMLElement } | null>(null);
  const [draft, setDraft] = useState<{ monday: string; a: number; b: number } | null>(null);
  const clickMode = useRef<"start" | "end">("start");

  function applyRange(start: string, end: string) {
    const a = toInput(start);
    const b = toInput(end);
    if (a <= b) onRangeChange(a, b);
    else onRangeChange(b, a);
  }

  function selectOrder(order: Order) {
    const entry = toInput(order.entryTime);
    const exit = toInput(order.exitTime || order.entryTime);
    if (clickMode.current === "start" || !startTime) {
      applyRange(entry, exit > entry ? exit : entry);
      clickMode.current = "end";
      return;
    }
    if (exit < startTime) applyRange(entry, startTime);
    else applyRange(startTime, exit);
    clickMode.current = "start";
  }

  function finishDrag(monday: string, aPct: number, bPct: number) {
    const lo = Math.min(aPct, bPct);
    const hi = Math.max(aPct, bPct);
    if (hi - lo < 0.004) return false;
    applyRange(timeAtWeek(monday, lo * WEEK_MINUTES), timeAtWeek(monday, hi * WEEK_MINUTES));
    clickMode.current = "start";
    return true;
  }

  if (liveOrders.length === 0) {
    return <p className="analytics-empty">还没有实盘成交，导入日志后会出现时间轴。</p>;
  }

  return (
    <div className="order-timeline">
      <div className="order-timeline-head">
        <strong>成交时间轴（周）</strong>
        <span>周一到周日一条轴，0 点前后的单挨在一起。点两笔或拖选划区间；密集时段可一键套上。</span>
      </div>
      {denseSessions.length > 0 ? (
        <div className="order-timeline-sessions">
          {denseSessions.map((session) => (
            <button
              key={session.sessionId}
              type="button"
              className="order-timeline-session"
              onClick={() => applyRange(session.startTime, session.endTime)}
            >
              密集 · {session.shortLabel} · {session.orderCount}笔 · {signedMoney(session.netProfit)}
            </button>
          ))}
        </div>
      ) : null}
      <div className="order-timeline-days">
        {weeks.map(([monday, weekOrders]) => {
          const sunday = addDays(monday, 6);
          const rangeStyle = weekRangeStyle(monday, startTime, endTime);
          return (
            <div key={monday} className="order-timeline-day is-week">
              <div className="order-timeline-date">
                {monday.slice(5)}
                <br />
                {sunday.slice(5)}
              </div>
              <div
                className="order-timeline-track"
                onPointerDown={(event) => {
                  if ((event.target as HTMLElement).closest(".order-timeline-mark")) return;
                  const el = event.currentTarget;
                  const pct = pctFromEvent(el, event.clientX);
                  dragRef.current = { monday, originPct: pct, el };
                  setDraft({ monday, a: pct, b: pct });
                  el.setPointerCapture(event.pointerId);
                }}
                onPointerMove={(event) => {
                  const drag = dragRef.current;
                  if (!drag || drag.monday !== monday) return;
                  setDraft({ monday, a: drag.originPct, b: pctFromEvent(drag.el, event.clientX) });
                }}
                onPointerUp={(event) => {
                  const drag = dragRef.current;
                  if (!drag || drag.monday !== monday) return;
                  const endPct = pctFromEvent(drag.el, event.clientX);
                  const used = finishDrag(monday, drag.originPct, endPct);
                  if (!used) {
                    const t = timeAtWeek(monday, endPct * WEEK_MINUTES);
                    if (clickMode.current === "start" || !startTime) {
                      applyRange(t, t);
                      clickMode.current = "end";
                    } else {
                      applyRange(startTime, t);
                      clickMode.current = "start";
                    }
                  }
                  dragRef.current = null;
                  setDraft(null);
                }}
              >
                {WEEKDAY_SHORT.map((label, index) => (
                  <span
                    key={label}
                    className="order-timeline-hour"
                    style={{ left: `${((index * 1440) / WEEK_MINUTES) * 100}%` }}
                  >
                    {label}
                  </span>
                ))}
                {rangeStyle ? <div className="order-timeline-range" style={rangeStyle} /> : null}
                {draft && draft.monday === monday ? (
                  <div
                    className="order-timeline-range is-draft"
                    style={{
                      left: `${Math.min(draft.a, draft.b) * 100}%`,
                      width: `${Math.abs(draft.b - draft.a) * 100}%`,
                    }}
                  />
                ) : null}
                {weekOrders.map((order) => {
                  const left = (minutesFromMonday(order.entryTime, monday) / WEEK_MINUTES) * 100;
                  const inRange =
                    startTime &&
                    endTime &&
                    order.entryTime.slice(0, 16) >= startTime &&
                    order.entryTime.slice(0, 16) <= endTime;
                  const cls =
                    order.profit == null || Math.abs(order.profit) < 5
                      ? "is-flat"
                      : order.profit > 0
                        ? "is-up"
                        : "is-down";
                  return (
                    <button
                      key={order.id}
                      type="button"
                      className={`order-timeline-mark ${cls}${inRange ? " is-in-range" : ""}`}
                      style={{ left: `${left}%` }}
                      onClick={(event) => {
                        event.stopPropagation();
                        selectOrder(order);
                      }}
                      onMouseEnter={(event) => {
                        const rect = event.currentTarget.getBoundingClientRect();
                        setHover({ order, x: rect.left + rect.width / 2, y: rect.top });
                      }}
                      onMouseLeave={() => setHover(null)}
                      aria-label={`#${order.tradeNumber} ${order.entryTime.slice(0, 16)}`}
                    />
                  );
                })}
              </div>
              <div className="order-timeline-count">{weekOrders.length}</div>
            </div>
          );
        })}
      </div>
      {hover ? (
        <div className="order-timeline-tip" style={{ left: hover.x, top: hover.y }}>
          #{hover.order.tradeNumber} {rootSymbol(hover.order.symbol)} {hover.order.side === "long" ? "多" : "空"}
          <br />
          {hover.order.entryTime.replace("T", " ").slice(0, 16)} · {signedMoney(hover.order.profit)}
        </div>
      ) : null}
    </div>
  );
}
