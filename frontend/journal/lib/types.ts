export type Side = "long" | "short";
export type OrderRole = "open" | "add";
export type TradeStyle = "scalp" | "swing";
export type TrendAlignment = "with_trend" | "counter_trend";
export type ReviewGrade = "a_plus" | "red_flag" | "skip_be";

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
  background: string;
  description: string;
  improvement: string;
  role: OrderRole;
  tradeStyle: TradeStyle;
  trendAlignment: TrendAlignment | null;
  reviewed: boolean;
  reviewGrade: ReviewGrade | null;
  screenshots: string[];
  customFields: Record<string, string[]>;
  positionId: string;
  linkedOrderId: string | null;
}

export interface DictItem {
  id: string;
  groupId: string;
  label: string;
  sortOrder: number;
}

export interface DictGroup {
  id: string;
  name: string;
  trigger: string;
  multiSelect: boolean;
  showAsColumn: boolean;
  sortOrder: number;
  items: DictItem[];
}

export function orderId(account: string, tradeNumber: string, symbol: string): string {
  return `${account}::${tradeNumber}::${symbol}`;
}
