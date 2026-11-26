#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
策略历史K线回测工具
============================
通过项目统一 Provider 层读取历史K线（moomoo 美股 / 本地美股）。

用法示例：
    python3 strategy_backtest.py MOOMOO:US.QQQ --resolution 1D --start 2025-01-01 --end 2026-08-10
    python3 strategy_backtest.py MOOMOO:US.SPY --resolution 60 --start 2026-01-01 --end 2026-08-10 --fast 12 --slow 26

未写交易所前缀时，使用服务器当前保存的数据源。
策略示例为双均线，信号在上一根收盘确定、下一根开盘执行，避免未来函数。
"""

from __future__ import annotations

import argparse
import csv
import math
import os
import sys
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple


def simple_moving_average(values: List[float], period: int) -> List[Optional[float]]:
    """简单移动平均；窗口不足时返回 None。"""
    if period <= 1:
        return [float(v) for v in values]
    out: List[Optional[float]] = [None] * len(values)
    s = 0.0
    for i, v in enumerate(values):
        s += v
        if i >= period:
            s -= values[i - period]
        if i >= period - 1:
            out[i] = s / period
    return out


def load_history_bars(manager: Any, symbol: str, resolution: str,
                      start: str, end: str) -> List[Dict]:
    """通过统一 ProviderManager 拉取历史K线（毫秒时间戳，升序）。"""
    from providers.utils import normalize_resolution

    resolved = manager.resolve(symbol)
    if resolved is None:
        raise ValueError(f"无法解析品种: {symbol}")
    provider, ref = resolved
    res = normalize_resolution(resolution)
    start_dt = datetime.strptime(start, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    end_dt = datetime.strptime(end, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    end_dt = end_dt.replace(hour=23, minute=59, second=59)
    bars = provider.history(ref.symbol, res, int(start_dt.timestamp()), int(end_dt.timestamp()) + 1, 0)
    bars.sort(key=lambda b: b["time"])
    return bars


def run_moving_average_strategy(
    bars: List[Dict],
    fast: int,
    slow: int,
    initial_cash: float,
    commission: float,
) -> Tuple[List[Dict], List[Dict], List[Dict], List[Dict]]:
    """双均线回测。返回 (equity_rows, trades, stats, indicators)。"""
    closes = [b["close"] for b in bars]
    fast_ma = simple_moving_average(closes, fast)
    slow_ma = simple_moving_average(closes, slow)

    cash = float(initial_cash)
    shares = 0.0
    position = 0  # 0=空仓 1=持多
    equity_rows: List[Dict] = []
    trades: List[Dict] = []
    entry: Optional[Dict] = None

    for i, bar in enumerate(bars):
        o, c = bar["open"], bar["close"]
        # 用 bar i-1 收盘信号在 bar i 开盘执行（无未来函数）
        if i >= 1 and fast_ma[i - 1] is not None and slow_ma[i - 1] is not None:
            f, s = fast_ma[i - 1], slow_ma[i - 1]
            f2, s2 = fast_ma[i - 2], slow_ma[i - 2]
            if position == 0 and f2 is not None and s2 is not None and f > s and f2 <= s2:
                qty = int(cash * (1 - commission) // o)
                if qty > 0:
                    cost = qty * o
                    cash -= cost * (1 + commission)
                    shares = float(qty)
                    position = 1
                    entry = {
                        "entry_time": bar["time"],
                        "entry_price": o,
                        "qty": qty,
                        "entry_cost": cost * (1 + commission),
                    }
            elif position == 1 and f2 is not None and s2 is not None and f < s and f2 >= s2:
                proceeds = shares * o
                cash += proceeds * (1 - commission)
                pnl = proceeds * (1 - commission) - entry["entry_cost"]
                trades.append({
                    **entry,
                    "exit_time": bar["time"],
                    "exit_price": o,
                    "pnl": round(pnl, 2),
                    "ret_pct": round(pnl / entry["entry_cost"] * 100, 2),
                    "forced": False,
                })
                shares = 0.0
                position = 0
                entry = None

        equity = cash + shares * c
        equity_rows.append({
            "time": bar["time"],
            "close": c,
            "fast_ma": fast_ma[i] if fast_ma[i] is not None else "",
            "slow_ma": slow_ma[i] if slow_ma[i] is not None else "",
            "cash": round(cash, 2),
            "shares": shares,
            "equity": round(equity, 2),
        })

    # 结束时仍持仓：按最后一根收盘价强制平仓（计入统计，标记 forced）
    if position == 1 and entry is not None and bars:
        last = bars[-1]
        proceeds = shares * last["close"]
        cash += proceeds * (1 - commission)
        pnl = proceeds * (1 - commission) - entry["entry_cost"]
        trades.append({
            **entry,
            "exit_time": last["time"],
            "exit_price": last["close"],
            "pnl": round(pnl, 2),
            "ret_pct": round(pnl / entry["entry_cost"] * 100, 2),
            "forced": True,
        })
        shares = 0.0
        position = 0
        entry = None
        # The last equity row was recorded before the forced exit, so replace
        # it with the actual post-commission cash balance used by statistics.
        equity_rows[-1]["cash"] = round(cash, 2)
        equity_rows[-1]["shares"] = 0.0
        equity_rows[-1]["equity"] = round(cash, 2)

    stats = compute_backtest_stats(equity_rows, trades, bars, initial_cash)
    indicators = [{"time": b["time"], "fast_ma": fast_ma[i], "slow_ma": slow_ma[i]}
                  for i, b in enumerate(bars)]
    return equity_rows, trades, stats, indicators


def compute_backtest_stats(
    equity_rows: List[Dict],
    trades: List[Dict],
    bars: List[Dict],
    initial_cash: float,
) -> Dict:
    """汇总回测统计指标。"""
    if not equity_rows:
        return {}
    final_equity = float(equity_rows[-1]["equity"])
    total_return = final_equity / initial_cash - 1
    bh_return = bars[-1]["close"] / bars[0]["close"] - 1

    peak = -float("inf")
    max_dd = 0.0
    for row in equity_rows:
        eq = float(row["equity"])
        peak = max(peak, eq)
        if peak > 0:
            max_dd = max(max_dd, (peak - eq) / peak)

    wins = [t for t in trades if t["pnl"] > 0]
    losses = [t for t in trades if t["pnl"] <= 0]
    gross_win = sum(t["pnl"] for t in wins)
    gross_loss = abs(sum(t["pnl"] for t in losses))

    days = max(1, (equity_rows[-1]["time"] - equity_rows[0]["time"]) / 86400000)
    annualized = (final_equity / initial_cash) ** (365.0 / days) - 1 if final_equity > 0 else -1.0

    return {
        "initial_cash": round(initial_cash, 2),
        "final_equity": round(final_equity, 2),
        "total_return": round(total_return * 100, 2),
        "buy_hold_return": round(bh_return * 100, 2),
        "annualized_return": round(annualized * 100, 2),
        "max_drawdown": round(max_dd * 100, 2),
        "num_trades": len(trades),
        "win_rate": round(len(wins) / len(trades) * 100, 2) if trades else 0.0,
        "profit_factor": round(gross_win / gross_loss, 2) if gross_loss > 0 else float("inf"),
        "avg_trade_return": round(sum(t["ret_pct"] for t in trades) / len(trades), 2) if trades else 0.0,
        "bars": len(bars),
    }


def write_csv(path: str, rows: List[Dict]) -> None:
    if not rows:
        return
    with open(path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)


def format_utc_timestamp(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%SZ")


def write_equity_svg(path: str, equity_rows: List[Dict], initial_cash: float,
              symbol: str, resolution: str, stats: Dict) -> None:
    """无第三方依赖的 SVG 资金曲线（策略 vs 买入持有）。"""
    if len(equity_rows) < 2:
        return
    W, H, PAD = 900, 360, 46
    eqs = [float(r["equity"]) for r in equity_rows]
    bh = [initial_cash * (float(r["close"]) / equity_rows[0]["close"]) for r in equity_rows]
    lo = min(min(eqs), min(bh))
    hi = max(max(eqs), max(bh))
    rng = (hi - lo) or 1.0

    def pts(vals):
        return " ".join(
            f"{PAD + i * (W - 2 * PAD) / (len(vals) - 1):.1f},"
            f"{H - PAD - (v - lo) / rng * (H - 2 * PAD):.1f}"
            for i, v in enumerate(vals)
        )

    n = len(equity_rows)
    first = format_utc_timestamp(equity_rows[0]["time"])
    last = format_utc_timestamp(equity_rows[-1]["time"])
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
  <rect width="100%" height="100%" fill="#14161a"/>
  <text x="{PAD}" y="26" fill="#e8eaf0" font-family="Arial" font-size="14">
    {symbol} {resolution}  回测资金曲线 | 总收益 {stats.get('total_return', '')}% | 最大回撤 {stats.get('max_drawdown', '')}% | {first} → {last}
  </text>
  <line x1="{PAD}" y1="{H-PAD}" x2="{W-PAD}" y2="{H-PAD}" stroke="#3a3f4b"/>
  <line x1="{PAD}" y1="{PAD}" x2="{PAD}" y2="{H-PAD}" stroke="#3a3f4b"/>
  <text x="{PAD}" y="{H-PAD+18}" fill="#9aa0ad" font-family="Arial" font-size="11">{first}</text>
  <text x="{W-PAD-120}" y="{H-PAD+18}" fill="#9aa0ad" font-family="Arial" font-size="11">{last}</text>
  <polyline points="{pts(bh)}" fill="none" stroke="#5b6472" stroke-width="1.5" stroke-dasharray="5 4"/>
  <polyline points="{pts(eqs)}" fill="none" stroke="#2f81f7" stroke-width="2"/>
  <circle cx="{W-PAD-8}" cy="20" r="4" fill="#5b6472"/>
  <text x="{W-PAD}" y="24" fill="#9aa0ad" font-family="Arial" font-size="12">买入持有</text>
  <circle cx="{W-PAD-8}" cy="44" r="4" fill="#2f81f7"/>
  <text x="{W-PAD}" y="48" fill="#9aa0ad" font-family="Arial" font-size="12">策略</text>
</svg>"""
    with open(path, "w", encoding="utf-8") as f:
        f.write(svg)


def print_backtest_report(symbol: str, resolution: str, stats: Dict) -> None:
    print("=" * 62)
    print(f"回测结果  {symbol}  {resolution}")
    print("=" * 62)
    print(f"K线数量          : {stats.get('bars', 0)}")
    print(f"初始资金          : {stats.get('initial_cash', 0):,.2f}")
    print(f"期末资金          : {stats.get('final_equity', 0):,.2f}")
    print(f"策略总收益        : {stats.get('total_return', 0)}%")
    print(f"买入持有收益      : {stats.get('buy_hold_return', 0)}%")
    print(f"年化收益(365天)   : {stats.get('annualized_return', 0)}%")
    print(f"最大回撤          : {stats.get('max_drawdown', 0)}%")
    print(f"交易次数          : {stats.get('num_trades', 0)}")
    print(f"胜率              : {stats.get('win_rate', 0)}%")
    print(f"盈亏比            : {stats.get('profit_factor', 0)}")
    print(f"单笔平均收益      : {stats.get('avg_trade_return', 0)}%")
    print("=" * 62)


def main() -> int:
    import market_data_server
    from providers.utils import normalize_resolution

    parser = argparse.ArgumentParser(description="moomoo / 本地 历史K线策略回测")
    parser.add_argument("symbol", help="品种，如 MOOMOO:US.QQQ / LOCAL:US.QQQ；无前缀则使用服务器当前数据源")
    parser.add_argument("--resolution", default="1D", help="周期：1/3/5/15/30/60/120/240/360/720/1D/1W/1M")
    parser.add_argument("--start", default="2025-01-01", help="开始日期 yyyy-MM-dd")
    parser.add_argument("--end", default=datetime.now().strftime("%Y-%m-%d"), help="结束日期 yyyy-MM-dd")
    parser.add_argument("--fast", type=int, default=10, help="快线周期（默认 10）")
    parser.add_argument("--slow", type=int, default=30, help="慢线周期（默认 30）")
    parser.add_argument("--initial", type=float, default=100000.0, help="初始资金（默认 100000）")
    parser.add_argument("--commission", type=float, default=0.0005, help="单边手续费率（默认 0.0005）")
    parser.add_argument("--outdir", default="backtest_out", help="输出目录（默认 backtest_out）")
    args = parser.parse_args()

    if args.fast >= args.slow:
        print("错误：--fast 必须小于 --slow")
        return 1

    try:
        market_data_server.apply_selected_data_source()
        res = normalize_resolution(args.resolution)
        bars = load_history_bars(market_data_server.PROVIDER_MANAGER, args.symbol, res, args.start, args.end)
        if not bars:
            print("错误：没有取到K线数据，请检查交易所网络、品种与周期。")
            return 1

        equity_rows, trades, stats, _ = run_moving_average_strategy(
            bars, args.fast, args.slow, args.initial, args.commission
        )
        print_backtest_report(args.symbol, res, stats)

        os.makedirs(args.outdir, exist_ok=True)
        safe_symbol = args.symbol.replace('.', '_').replace(':', '_').replace('/', '_')
        base = os.path.join(args.outdir, f"{safe_symbol}_{res}")
        write_csv(base + "_equity.csv", equity_rows)
        write_csv(base + "_trades.csv", trades)
        write_equity_svg(base + "_curve.svg", equity_rows, args.initial, args.symbol, res, stats)
        print(f"资金曲线: {base}_curve.svg")
        print(f"明细CSV : {base}_equity.csv / {base}_trades.csv")
        return 0
    except Exception as exc:  # noqa: BLE001
        print(f"回测失败: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
