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
  contract: "symbol",
  帐户: "account",
  账户: "account",
  account: "account",
  策略: "strategy",
  strategy: "strategy",
  市场仓位: "side",
  marketpos: "side",
  marketposition: "side",
  side: "side",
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
  netpnl: "profit",
  如何净利润: "cumulativeNet",
  累计净利润: "cumulativeNet",
  cumnetprofit: "cumulativeNet",
  佣金: "commission",
  commission: "commission",
  清算费: "clearingFee",
  clearingfee: "clearingFee",
  交易所费: "exchangeFee",
  exchangefee: "exchangeFee",
  fees: "exchangeFee",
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

const HYPERPROP_MARKERS = new Set(["contract", "netpnl", "entrytimeutc", "journaldaylocal"]);
const NINJA_MARKERS = new Set([
  "交易编号",
  "tradenumber",
  "品种",
  "instrument",
  "市场仓位",
  "marketpos",
  "marketposition",
  "累计净利润",
  "cumnetprofit",
]);

function normHeader(value: unknown): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_.。:：]+/g, "");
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
  const normed = header.map(normHeader);
  normed.forEach((name, index) => {
    const field = ALIASES[name];
    if (field && !map.has(field)) map.set(field, index);
  });

  if (!map.has("profit")) {
    const grossIdx = normed.indexOf("grosspnl");
    if (grossIdx >= 0) map.set("profit", grossIdx);
  }

  const isHyperProp = normed.some((name) => HYPERPROP_MARKERS.has(name));
  const isNinja = normed.some((name) => NINJA_MARKERS.has(name));

  if (!isHyperProp && isNinja) {
    const used = new Set(map.values());
    POSITIONAL.forEach((field, index) => {
      if (!map.has(field) && index < header.length && !used.has(index)) {
        map.set(field, index);
        used.add(index);
      }
    });
  }
  return map;
}

function findHeaderIndex(rows: unknown[][]): number {
  const index = rows.findIndex((row) => {
    const normed = row.map(normHeader);
    const hasNamed = normed.some(
      (name) =>
        name === "交易编号" ||
        name === "tradenumber" ||
        name === "品种" ||
        name === "instrument" ||
        name === "contract" ||
        name === "netpnl",
    );
    if (hasNamed) return true;
    return normed.includes("entrytime") && normed.includes("side");
  });
  if (index < 0) {
    throw new Error("没有找到表头。请上传 NinjaTrader 成交网格 Excel 或 HyperProp 导出的 CSV。");
  }
  return index;
}

function readCell(row: unknown[], columns: Map<Field, number>, field: Field): unknown {
  const index = columns.get(field);
  if (index == null) return "";
  return row[index];
}

export function parseCsvRows(text: string): string[][] {
  const clean = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          currentCell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      currentRow.push(currentCell);
      currentCell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") i += 1;
      currentRow.push(currentCell);
      currentCell = "";
      if (currentRow.some((cell) => cell.trim() !== "")) {
        rows.push(currentRow);
      }
      currentRow = [];
    } else {
      currentCell += ch;
    }
  }

  if (currentCell !== "" || currentRow.length > 0) {
    currentRow.push(currentCell);
    if (currentRow.some((cell) => cell.trim() !== "")) {
      rows.push(currentRow);
    }
  }
  return rows;
}

function isExcelBinary(data: Buffer | Uint8Array): boolean {
  if (data.length < 4) return false;
  // ZIP (.xlsx) or OLE2 compound file (.xls)
  const isZip = data[0] === 0x50 && data[1] === 0x4b;
  const isOle = data[0] === 0xd0 && data[1] === 0xcf && data[2] === 0x11 && data[3] === 0xe0;
  return isZip || isOle;
}

export function rowsToOrders(rows: unknown[][]): Order[] {
  const headerIndex = findHeaderIndex(rows);
  const columns = headerMap(rows[headerIndex] ?? []);
  const required: Field[] = ["symbol", "side", "entryTime", "exitTime"];
  for (const field of required) {
    if (!columns.has(field)) throw new Error(`表头缺少「${field}」列`);
  }

  const hasTradeNumberColumn = columns.has("tradeNumber");
  const orders: Order[] = [];
  rows.slice(headerIndex + 1).forEach((row, offset) => {
    const line = headerIndex + offset + 2;
    if (row.every((cell) => cellText(cell) === "")) return;
    try {
      const tradeNumber = cellText(readCell(row, columns, "tradeNumber"));
      const symbol = cellText(readCell(row, columns, "symbol"));
      const account = cellText(readCell(row, columns, "account"));
      if (!symbol) return;
      if (hasTradeNumberColumn && !tradeNumber) return;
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

  // HyperProp CSV 等无交易编号格式：按时间正序排列，为每个账户分配递增编号并计算累计净盈亏
  if (!hasTradeNumberColumn || orders.some((o) => !o.tradeNumber)) {
    orders.sort((a, b) => {
      const byEntry = a.entryTime.localeCompare(b.entryTime);
      if (byEntry !== 0) return byEntry;
      const byExit = a.exitTime.localeCompare(b.exitTime);
      if (byExit !== 0) return byExit;
      const byEntryPrice = (a.entryPrice ?? 0) - (b.entryPrice ?? 0);
      if (byEntryPrice !== 0) return byEntryPrice;
      const byExitPrice = (a.exitPrice ?? 0) - (b.exitPrice ?? 0);
      if (byExitPrice !== 0) return byExitPrice;
      return a.side.localeCompare(b.side);
    });
    const nextNum = new Map<string, number>();
    const runningNet = new Map<string, number>();
    for (const order of orders) {
      if (!order.tradeNumber) {
        const seq = (nextNum.get(order.account) ?? 0) + 1;
        nextNum.set(order.account, seq);
        order.tradeNumber = String(seq);
      }
      order.id = orderId(order.account, order.tradeNumber, order.symbol);
      if (order.cumulativeNet == null && order.profit != null) {
        const nextTotal = Math.round(((runningNet.get(order.account) ?? 0) + order.profit) * 100) / 100;
        runningNet.set(order.account, nextTotal);
        order.cumulativeNet = nextTotal;
      }
    }
  }

  return orders;
}

export function parseNinjaGrid(data: Buffer | Uint8Array): Order[] {
  if (!isExcelBinary(data)) {
    const text = Buffer.from(data).toString("utf8");
    const rows = parseCsvRows(text);
    return rowsToOrders(rows);
  }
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
