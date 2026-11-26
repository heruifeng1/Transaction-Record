export type Side = "long" | "short";
export type OrderRole = "open" | "add";
export type TradeStyle = "scalp" | "swing";

/** 一笔 NinjaTrader 成交网格行，加上手填字段和加仓关系。 */
export interface Order {
  id: string;
  tradeNumber: string;
  symbol: string;
  account: string;
  strategy: string;
  side: Side;
  quantity: number | null;
  entryPrice: number | null;
  exitPrice: number | null;
  entryTime: string;
  exitTime: string;
  entryName: string;
  exitName: string;
  profit: number | null;
  cumulativeNet: number | null;
  commission: number | null;
  clearingFee: number | null;
  exchangeFee: number | null;
  ipFee: number | null;
  nfaFee: number | null;
  mae: number | null;
  mfe: number | null;
  etd: number | null;
  bars: number | null;
  description: string;
  improvement: string;
  role: OrderRole;
  tradeStyle: TradeStyle;
  positionId: string;
  linkedOrderId: string | null;
}

export function orderId(account: string, tradeNumber: string, symbol: string): string {
  return `${account}::${tradeNumber}::${symbol}`;
}
