export type Side = "long" | "short";
export type OrderRole = "open" | "add" | "reverse";
export type TradeStyle = "scalp" | "swing";
export type TrendAlignment = "with_trend" | "counter_trend";
export type ReviewGrade = "a_plus" | "red_flag" | "skip_be" | "skip";
export type OrderSource = "live" | "backtest" | "benchmark";
export type MistakeKind = "technical" | "psychology";
export type ReviewWindowOrderMark = "in_window" | "benchmark" | "ideal";
export type ProficiencyTone = "white" | "gray" | "black";

export const ENTRY_SETUP_GROUP_ID = "entry_setup";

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
  source: OrderSource;
  stopPrice: number | null;
  takeProfitPrice: number | null;
  profitInferred: number | null;
  timeIsApproximate: boolean;
}

export interface ReviewMistake {
  id: string;
  windowId: string;
  kind: MistakeKind;
  text: string;
  sortOrder: number;
}

export interface ReviewWindowOrderLink {
  windowId: string;
  orderId: string;
  mark: ReviewWindowOrderMark;
}

export interface ReviewWindow {
  id: string;
  title: string;
  startTime: string;
  endTime: string;
  marketNarrative: string;
  createdAt: string;
  updatedAt: string;
  mistakes: ReviewMistake[];
  orderLinks: ReviewWindowOrderLink[];
}

export interface ReviewWindowSummary {
  id: string;
  title: string;
  startTime: string;
  endTime: string;
  marketNarrative: string;
  createdAt: string;
  updatedAt: string;
  liveCount: number;
  benchmarkCount: number;
  idealCount: number;
  technicalCount: number;
  psychologyCount: number;
}

export function isBenchmarkOrder(order: Pick<Order, "source">): boolean {
  return order.source === "benchmark";
}

export function defaultOrderSourceFields(): Pick<
  Order,
  "source" | "stopPrice" | "takeProfitPrice" | "profitInferred" | "timeIsApproximate"
> {
  return {
    source: "live",
    stopPrice: null,
    takeProfitPrice: null,
    profitInferred: null,
    timeIsApproximate: false,
  };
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

export type AccountStatus = "active" | "passed" | "daily_loss" | "blown" | "payout" | "paused";

export interface AccountProfile {
  account: string;
  platform: string;
  accountType: string;
  accountSize: string;
  status: AccountStatus;
  note: string;
  updatedAt: string;
}
