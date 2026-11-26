export const JOURNAL_COLUMNS = [
  { id: "role", label: "角色" },
  { id: "tradeStyle", label: "类型" },
  { id: "tradeNumber", label: "编号" },
  { id: "quantity", label: "数量" },
  { id: "entryPrice", label: "入场价" },
  { id: "exitPrice", label: "出场价" },
  { id: "entryTime", label: "入场时间" },
  { id: "exitTime", label: "出场时间" },
  { id: "profit", label: "盈利" },
  { id: "cumulativeNet", label: "累计净利润" },
  { id: "commission", label: "佣金" },
  { id: "clearingFee", label: "清算费" },
  { id: "exchangeFee", label: "交易所费" },
  { id: "ipFee", label: "IP费" },
  { id: "nfaFee", label: "NFA费" },
  { id: "mae", label: "MAE" },
  { id: "mfe", label: "MFE" },
  { id: "etd", label: "ETD" },
  { id: "bars", label: "K线数" },
  { id: "link", label: "关联" },
  { id: "description", label: "描述" },
  { id: "improvement", label: "改进" },
] as const;

export type JournalColumnId = (typeof JOURNAL_COLUMNS)[number]["id"];

export function normalizeVisibleColumns(value: unknown): JournalColumnId[] | null {
  if (!Array.isArray(value)) return null;
  const known = new Set<string>(JOURNAL_COLUMNS.map((column) => column.id));
  const picked = value.filter((id): id is JournalColumnId => typeof id === "string" && known.has(id));
  if (!picked.length) return null;
  return JOURNAL_COLUMNS.map((column) => column.id).filter((id) => picked.includes(id));
}
