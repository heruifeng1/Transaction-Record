import type { Order } from "./types";

interface PositionChain {
  positionId: string;
  rootId: string;
  members: { entryTime: string; exitTime: string }[];
}

/**
 * 同一帐户、品种、方向上，后一笔的入场时间早于头寸里尚未出场的那笔，记为加仓。
 * 入场时间相同也算重叠。加仓的 linkedOrderId 指向该头寸第一笔开仓。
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

  linked.sort((a, b) => {
    const byTime = a.entryTime.localeCompare(b.entryTime);
    if (byTime !== 0) return byTime;
    return a.tradeNumber.localeCompare(b.tradeNumber, undefined, { numeric: true });
  });
  return linked;
}
