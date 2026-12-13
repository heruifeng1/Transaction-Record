import type { Order } from "./types";

export const REVERSE_MAX_GAP_SECONDS = 30;
const REVERSE_MIN_GAP_MS = -2000;

interface PositionChain {
  positionId: string;
  rootId: string;
  members: { entryTime: string; exitTime: string }[];
}

function parseEpochMs(value: string): number {
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

/**
 * 智能识别头寸与加仓/反手关系：
 * 1. 加仓（add）：同一帐户、品种、方向上，后一笔的入场时间早于头寸里尚未出场的那笔，记为加仓，linkedOrderId 指向头寸第一笔开仓。
 * 2. 反手（reverse）：同一帐户、品种上，与手数无关，在前一笔反向单出场前后 [-2s, +30s] 内开立相反方向单（且中间无同向平仓隔断），记为反手，linkedOrderId 指向该反向单。
 */
export function linkPositions(orders: Order[]): Order[] {
  const groups = new Map<string, Order[]>();
  for (const order of orders) {
    const key = `${order.account}\0${order.symbol}\0${order.side}`;
    const list = groups.get(key);
    if (list) list.push(order);
    else groups.set(key, [order]);
  }

  const linked: Order[] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => {
      const byTime = a.entryTime.localeCompare(b.entryTime);
      if (byTime !== 0) return byTime;
      return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
    });

    const chains: PositionChain[] = [];
    for (const order of list) {
      const chain = [...chains].reverse().find((item) =>
        item.members.some((member) => order.entryTime < member.exitTime || order.entryTime === member.entryTime),
      );
      if (!chain) {
        const positionId = `pos:${order.id}`;
        chains.push({
          positionId,
          rootId: order.id,
          members: [{ entryTime: order.entryTime, exitTime: order.exitTime }],
        });
        linked.push({
          ...order,
          role: "open",
          positionId,
          linkedOrderId: null,
        });
        continue;
      }
      chain.members.push({ entryTime: order.entryTime, exitTime: order.exitTime });
      linked.push({
        ...order,
        role: "add",
        positionId: chain.positionId,
        linkedOrderId: chain.rootId,
      });
    }
  }

  // Pass 2: 按 (account, symbol) 检测反手单（时间高度相关，与手数无关）
  const maxGapMs = REVERSE_MAX_GAP_SECONDS * 1000;
  const byAccountSymbol = new Map<string, Order[]>();
  for (const order of linked) {
    const key = `${order.account}\0${order.symbol}`;
    const list = byAccountSymbol.get(key);
    if (list) list.push(order);
    else byAccountSymbol.set(key, [order]);
  }

  for (const list of byAccountSymbol.values()) {
    list.sort((a, b) => {
      const byEntry = a.entryTime.localeCompare(b.entryTime);
      if (byEntry !== 0) return byEntry;
      const byExit = a.exitTime.localeCompare(b.exitTime);
      if (byExit !== 0) return byExit;
      return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
    });

    for (let i = 0; i < list.length; i += 1) {
      const curr = list[i];
      if (curr.role !== "open") continue;
      const currEntryMs = parseEpochMs(curr.entryTime);
      if (!Number.isFinite(currEntryMs)) continue;

      let bestPrev: Order | null = null;
      let bestExitMs = -Infinity;
      let bestAbsGap = Infinity;
      let bestIndex = -1;

      for (let j = 0; j < i; j += 1) {
        const prev = list[j];
        if (prev.side === curr.side) continue;
        const prevExitMs = parseEpochMs(prev.exitTime);
        if (!Number.isFinite(prevExitMs)) continue;
        const gapMs = currEntryMs - prevExitMs;
        if (gapMs < REVERSE_MIN_GAP_MS || gapMs > maxGapMs) continue;

        const hasInterveningSameSide = list.some((mid) => {
          if (mid.id === curr.id || mid.side !== curr.side) return false;
          const midExitMs = parseEpochMs(mid.exitTime);
          return Number.isFinite(midExitMs) && prevExitMs < midExitMs && midExitMs <= currEntryMs;
        });
        if (hasInterveningSameSide) continue;

        const absGap = Math.abs(gapMs);
        const isBetter =
          prevExitMs > bestExitMs ||
          (prevExitMs === bestExitMs &&
            (absGap < bestAbsGap || (absGap === bestAbsGap && j > bestIndex)));
        if (isBetter) {
          bestPrev = prev;
          bestExitMs = prevExitMs;
          bestAbsGap = absGap;
          bestIndex = j;
        }
      }

      if (bestPrev) {
        curr.role = "reverse";
        curr.linkedOrderId = bestPrev.id;
      }
    }
  }

  linked.sort((a, b) => {
    const byTime = a.entryTime.localeCompare(b.entryTime);
    if (byTime !== 0) return byTime;
    return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
  });
  return linked;
}
