import { BREAKEVEN_PROFIT_THRESHOLD } from "./groupSessions";
import type { Order } from "./types";

export interface EfficiencyAlert {
  kind: "danger" | "warn" | "good" | "muted";
  label: string;
  detail: string;
}

export interface OrderEfficiency {
  durationSeconds: number;
  durationLabel: string;
  maeMag: number | null;
  mfeMag: number | null;
  etdMag: number | null;
  capturePct: number | null;
  alerts: EfficiencyAlert[];
}

function parseIsoMs(value: string): number {
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
  const ms = Date.parse(hasZone ? value : `${value}Z`);
  return Number.isFinite(ms) ? ms : 0;
}

export function formatHoldingDuration(seconds: number): string {
  const clean = Math.max(0, Math.round(seconds));
  if (clean < 60) return `${clean}秒`;
  const mins = Math.floor(clean / 60);
  const secs = clean % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}分${secs}秒` : `${mins}分钟`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}小时${remMins}分` : `${hours}小时`;
}

/**
 * 基于 NinjaTrader 导出的 MAE / MFE / 盈亏 / 持仓时长做持仓效率诊断。
 * 注意 NinjaTrader 中文网格导出中 MAE/MFE 多为正数美元幅度，这里统一取绝对值。
 */
export function analyzeOrderEfficiency(order: Pick<Order, "profit" | "mae" | "mfe" | "etd" | "entryTime" | "exitTime">): OrderEfficiency {
  const entryMs = parseIsoMs(order.entryTime);
  const exitMs = parseIsoMs(order.exitTime);
  const durationSeconds = entryMs && exitMs && exitMs >= entryMs ? Math.round((exitMs - entryMs) / 1000) : 0;
  const durationLabel = formatHoldingDuration(durationSeconds);

  const maeMag = order.mae != null && Number.isFinite(order.mae) ? Math.abs(order.mae) : null;
  const mfeMag = order.mfe != null && Number.isFinite(order.mfe) ? Math.abs(order.mfe) : null;
  const etdMag = order.etd != null && Number.isFinite(order.etd) ? Math.abs(order.etd) : null;

  let capturePct: number | null = null;
  if (order.profit != null && order.profit > 0 && mfeMag != null && mfeMag > 0) {
    capturePct = Math.min(100, Math.round((order.profit / mfeMag) * 100));
  }

  const alerts: EfficiencyAlert[] = [];
  const profit = order.profit;

  if (profit != null && profit >= 0 && maeMag != null && maeMag >= Math.max(40, profit * 1.5)) {
    alerts.push({
      kind: "danger",
      label: "扛单翻红",
      detail: `最大浮亏曾达 -$${maeMag.toFixed(2)}，靠扛单才回本/赚 $${profit.toFixed(2)}`,
    });
  } else if (profit != null && profit < 0 && maeMag != null && maeMag >= 100) {
    alerts.push({
      kind: "danger",
      label: "重度浮亏",
      detail: `MAE 达 -$${maeMag.toFixed(2)}，止损过宽或未果断砍仓`,
    });
  }

  if (
    profit != null &&
    profit > 0 &&
    mfeMag != null &&
    mfeMag >= 20 &&
    capturePct != null &&
    capturePct < 55 &&
    mfeMag - profit >= 15
  ) {
    alerts.push({
      kind: "warn",
      label: "利润回吐",
      detail: `最高浮盈 $${mfeMag.toFixed(2)}，仅落袋 $${profit.toFixed(2)}（捕获率 ${capturePct}%）`,
    });
  } else if (
    profit != null &&
    profit < -BREAKEVEN_PROFIT_THRESHOLD &&
    mfeMag != null &&
    mfeMag >= 30 &&
    (maeMag == null || Math.abs(mfeMag - maeMag) > 1)
  ) {
    alerts.push({
      kind: "warn",
      label: "浮盈转亏",
      detail: `曾有 $${mfeMag.toFixed(2)} 浮盈，未及时止盈或推保本，最终亏 -$${Math.abs(profit).toFixed(2)}`,
    });
  }

  if (
    profit != null &&
    profit >= 15 &&
    capturePct != null &&
    capturePct >= 75 &&
    (maeMag == null || maeMag <= Math.max(25, profit * 0.6))
  ) {
    alerts.push({
      kind: "good",
      label: "执行干净",
      detail: `高捕获率 ${capturePct}%，且入场后逆向波动较小`,
    });
  }

  if (profit != null && Math.abs(profit) < BREAKEVEN_PROFIT_THRESHOLD) {
    alerts.push({
      kind: "muted",
      label: "微幅打平",
      detail: `净盈亏在 ±$${BREAKEVEN_PROFIT_THRESHOLD} 内，适合批量跳过聚焦大盈/大亏单`,
    });
  }

  return {
    durationSeconds,
    durationLabel,
    maeMag,
    mfeMag,
    etdMag,
    capturePct,
    alerts,
  };
}
