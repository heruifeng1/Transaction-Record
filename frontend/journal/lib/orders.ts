import { classifyTradeStyle } from "./classifyTradeStyle";
import { linkPositions } from "./linkPositions";
import { mergeSplitFills } from "./mergeSplitFills";
import { parseNinjaGrid } from "./parseNinja";
import type { Order } from "./types";

export function buildOrders(data: Buffer | Uint8Array): Order[] {
  return classifyTradeStyle(linkPositions(mergeSplitFills(parseNinjaGrid(data))));
}
