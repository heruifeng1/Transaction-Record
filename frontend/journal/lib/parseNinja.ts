import * as XLSX from "xlsx";
import { defaultOrderSourceFields, orderId, type Order, type Side } from "./types";

type Field = keyof Pick<
  Order,
  | "tradeNumber"
  | "symbol"
  | "account"
  | "strategy"
  | "side"
  | "quantity"
  | "entryPrice"
  | "exitPrice"
  | "entryTime"
  | "exitTime"
  | "entryName"
  | "exitName"
  | "profit"
  | "cumulativeNet"
  | "commission"
  | "clearingFee"
  | "exchangeFee"
  | "ipFee"
  | "nfaFee"
  | "mae"
  | "mfe"
  | "etd"
  | "bars"
>;

const POSITIONAL: Field[] = [
  "tradeNumber",
  "symbol",
  "account",
  "strategy",
  "side",
  "quantity",
  "entryPrice",
  "exitPrice",
  "entryTime",
  "exitTime",
  "entryName",
  "exitName",
  "profit",
  "cumulativeNet",
  "commission",
  "clearingFee",
  "exchangeFee",
  "ipFee",
  "nfaFee",
  "mae",
  "mfe",
  "etd",
  "bars",
];

const ALIASES: Record<string, Field> = {
  交易编号: "tradeNumber",
  tradenumber: "tradeNumber",
  品种: "symbol",
  instrument: "symbol",
  symbol: "symbol",
  帐户: "account",
  账户: "account",
  account: "account",
  策略: "strategy",
  strategy: "strategy",
  市场仓位: "side",
  marketpos: "side",
  marketposition: "side",
  数量: "quantity",
  quantity: "quantity",
  qty: "quantity",
  入场价格: "entryPrice",
  entryprice: "entryPrice",
  出场价格: "exitPrice",
  exitprice: "exitPrice",
  入场时间: "entryTime",
  entrytime: "entryTime",
  出场时间: "exitTime",
  exittime: "exitTime",
  入场名称: "entryName",
  entryname: "entryName",
  出场名称: "exitName",
  exitname: "exitName",
  盈利: "profit",
  profit: "profit",
  如何净利润: "cumulativeNet",
  累计净利润: "cumulativeNet",
  cumnetprofit: "cumulativeNet",
  佣金: "commission",
  commission: "commission",
  清算费: "clearingFee",
  clearingfee: "clearingFee",
  交易所费: "exchangeFee",
  exchangefee: "exchangeFee",
  ip费: "ipFee",
  ipfee: "ipFee",
  nfa费: "nfaFee",
  nfafee: "nfaFee",
  mae: "mae",
  mfe: "mfe",
  开始日期: "etd",
  etd: "etd",
  以k线的数量计算: "bars",
  bars: "bars",
};

function normHeader(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s.。:：]+/g, "");
}

function cellText(value: unknown): string {
  if (value == null) return "";
  return String(value).trim();
}

export function parseMoney(value: unknown): number | null {
  if (value == null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  let text = String(value).trim();
  if (!text) return null;
  const wrapped = /^\(.*\)$/.test(text);
  text = text.replace(/[$,\s]/g, "").replace(/[()]/g, "");
  if (!text || text === "-" || text === "+") return null;
  const negative = wrapped || text.startsWith("-");
  text = text.replace(/^[+-]/, "");
  const amount = Number(text);
  if (!Number.isFinite(amount)) return null;
  return negative ? -Math.abs(amount) : amount;
}

function parseQuantity(value: unknown): number | null {
  return parseMoney(value);
}

export function parseTime(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
  }
  const text = cellText(value);
  const match = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!match) throw new Error(`无法解析时间「${text}」`);
  const pad = (part: string) => part.padStart(2, "0");
  return `${match[1]}-${pad(match[2])}-${pad(match[3])}T${pad(match[4])}:${match[5]}:${match[6] ?? "00"}`;
}

export function parseSide(value: unknown): Side {
  const text = cellText(value).toLowerCase();
  if (text === "多头" || text === "long" || text === "buy" || text === "l") return "long";
  if (text === "空头" || text === "short" || text === "sell" || text === "s") return "short";
  throw new Error(`无法识别方向「${cellText(value)}」`);
}

function headerMap(header: unknown[]): Map<Field, number> {
  const map = new Map<Field, number>();
  header.forEach((cell, index) => {
    const field = ALIASES[normHeader(cell)];
    if (field && !map.has(field)) map.set(field, index);
  });
  const used = new Set(map.values());
  POSITIONAL.forEach((field, index) => {
    if (!map.has(field) && index < header.length && !used.has(index)) {
      map.set(field, index);
      used.add(index);
    }
  });
  return map;
}

function findHeaderIndex(rows: unknown[][]): number {
  const index = rows.findIndex((row) =>
    row.some((cell) => {
      const name = normHeader(cell);
      return name === "交易编号" || name === "tradenumber" || name === "品种" || name === "instrument";
    }),
  );
  if (index < 0) throw new Error("没有找到表头。请上传 NinjaTrader 成交网格导出的 Excel。");
  return index;
}

function readCell(row: unknown[], columns: Map<Field, number>, field: Field): unknown {
  const index = columns.get(field);
  if (index == null) return "";
  return row[index];
}

export function rowsToOrders(rows: unknown[][]): Order[] {
  const headerIndex = findHeaderIndex(rows);
  const columns = headerMap(rows[headerIndex] ?? []);
  const required: Field[] = ["tradeNumber", "symbol", "side", "entryTime", "exitTime"];
  for (const field of required) {
    if (!columns.has(field)) throw new Error(`表头缺少「${field}」列`);
  }

  const orders: Order[] = [];
  rows.slice(headerIndex + 1).forEach((row, offset) => {
    const line = headerIndex + offset + 2;
    if (row.every((cell) => cellText(cell) === "")) return;
    try {
      const tradeNumber = cellText(readCell(row, columns, "tradeNumber"));
      const symbol = cellText(readCell(row, columns, "symbol"));
      const account = cellText(readCell(row, columns, "account"));
      if (!tradeNumber || !symbol) return;
      const entryTime = parseTime(readCell(row, columns, "entryTime"));
      const exitTime = parseTime(readCell(row, columns, "exitTime"));
      orders.push({
        id: orderId(account, tradeNumber, symbol),
        tradeNumber,
        symbol,
        account,
        strategy: cellText(readCell(row, columns, "strategy")),
        side: parseSide(readCell(row, columns, "side")),
        quantity: parseQuantity(readCell(row, columns, "quantity")),
        entryPrice: parseMoney(readCell(row, columns, "entryPrice")),
        exitPrice: parseMoney(readCell(row, columns, "exitPrice")),
        entryTime,
        exitTime,
        entryName: cellText(readCell(row, columns, "entryName")),
        exitName: cellText(readCell(row, columns, "exitName")),
        profit: parseMoney(readCell(row, columns, "profit")),
        cumulativeNet: parseMoney(readCell(row, columns, "cumulativeNet")),
        commission: parseMoney(readCell(row, columns, "commission")),
        clearingFee: parseMoney(readCell(row, columns, "clearingFee")),
        exchangeFee: parseMoney(readCell(row, columns, "exchangeFee")),
        ipFee: parseMoney(readCell(row, columns, "ipFee")),
        nfaFee: parseMoney(readCell(row, columns, "nfaFee")),
        mae: parseMoney(readCell(row, columns, "mae")),
        mfe: parseMoney(readCell(row, columns, "mfe")),
        etd: parseMoney(readCell(row, columns, "etd")),
        bars: parseQuantity(readCell(row, columns, "bars")),
        background: "",
        description: "",
        improvement: "",
        role: "open",
        tradeStyle: "scalp",
        trendAlignment: null,
        reviewed: false,
        reviewGrade: null,
        screenshots: [],
        customFields: {},
        positionId: "",
        linkedOrderId: null,
        ...defaultOrderSourceFields(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "解析失败";
      throw new Error(`第 ${line} 行：${message}`);
    }
  });

  if (orders.length === 0) throw new Error("表格里没有成交记录");
  return orders;
}

export function parseNinjaGrid(data: Buffer | Uint8Array): Order[] {
  const workbook = XLSX.read(data, { type: "buffer", cellDates: true });
  const name = workbook.SheetNames[0];
  if (!name) throw new Error("Excel 里没有工作表");
  const sheet = workbook.Sheets[name];
  if (!sheet) throw new Error("Excel 里没有工作表");
  const rows = XLSX.utils.sheet_to_json(sheet, {
    header: 1,
    raw: true,
    defval: "",
    blankrows: false,
  }) as unknown[][];
  return rowsToOrders(rows);
}
