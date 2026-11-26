/**
 * TVReplay — TradingView Bar Replay 自定义回放层（交互对齐官网）
 *
 * Advanced Charts v31.1.0 没有公开 Bar Replay API；本地库内部 switchToReplay 仍为未实现桩。
 * 因此本模块保留自定义回放数据逻辑，但控件使用“占位式底部 Dock”，不覆盖图表或时间轴：
 *   - 顶部工具栏「回放」开关按钮（widget.createButton 注入，激活时高亮）
 *   - 底部【独立占位】回放控制 Dock（自动缩小图表高度），控件顺序与官网一致：
 *       起点选择 ▸ 播放/暂停 ▸ 前进一步 ▸ 回放速度 ▸ 更新周期 ▸ 跳转到实时 ▸ 退出
 *   - 起点：K线（图上点选）/ 日期… / 最早可用日期 / 随机K线（记住上次方式）
 *   - 速度：0.1x ~ 10x 共 9 档（Nx = 每秒推进 N 根，与官网档位/文案一致）
 *   - 更新周期：本地历史数据粒度等于图表周期，固定为「自动选择周期」，随图表周期联动
 *   - 回放中点击图表任意 K 线 = 拖动回放游标到该处（前进/后退均可）
 *   - 跳转到实时：直接到最后一根，不弹框、不退出；X / Esc：直接退出并静默保存进度
 *   - 回放位置蓝色竖线 + 右侧「未来区域」遮罩；指标只按截至游标的数据计算
 *
 * 依赖：market_datafeed.js（MarketDatafeed，提供 setReplayMode / pushReplayBar）
 */
(function (global) {
  "use strict";

  var STORE_KEY = "tv_replay_state_v1";
  var METHOD_KEY = "tv_replay_method_v1";

  // 周期 -> 全量历史回看天数
  var LOOKBACK_DAYS = {
    "1": 60, "5": 365, "15": 730, "30": 1095, "60": 1825, "240": 3650,
    "D": 7300, "1D": 7300, "W": 7300, "1W": 7300, "M": 10950, "1M": 10950
  };
  // 回放首次载入只取足够大的固定根数，避免 moomoo 日线/周线一次翻几十页历史。
  // 控件会立即出现；数据在后台载入。
  var REPLAY_COUNTBACK = {
    "1": 3000, "5": 3000, "15": 3000, "30": 3000, "60": 3000, "240": 2500,
    "D": 2200, "1D": 2200, "W": 1500, "1W": 1500, "M": 1000, "1M": 1000
  };

  var RES_LABELS = {
    "1": "1分", "5": "5分", "15": "15分", "30": "30分", "60": "1时", "240": "4时",
    "1D": "日线", "1W": "周线", "1M": "月线",
    "D": "日线", "W": "周线", "M": "月线"
  };

  // 官网回放速度档位：数值=每秒推进的K线根数；hint 为官网右侧说明文案
  var SPEED_OPTIONS = [
    { v: 10,  h: "每1秒更新10次" },
    { v: 7,   h: "每1秒更新7次" },
    { v: 5,   h: "每1秒更新5次" },
    { v: 3,   h: "每1秒更新3次" },
    { v: 1,   h: "每1秒更新1次" },
    { v: 0.5, h: "每2秒更新1次" },
    { v: 0.3, h: "每3秒更新1次" },
    { v: 0.2, h: "每5秒更新1次" },
    { v: 0.1, h: "每10秒更新1次" }
  ];

  var ICON = {
    replay: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>',
    dice: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M8 8h.01M16 16h.01M12 12h.01M16 8h.01M8 16h.01"/></svg>',
    play: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>',
    // 前进一步（下一帧）
    step: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6h2v12h-2z"/></svg>',
    // 跳转到实时（快进到末尾）
    realtime: '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><path d="M4 5.5v13L12 12zM13 5.5v13l8-6.5zM20.5 5.5h1.5v13h-1.5z"/></svg>',
    caret: '<span class="tv-replay-caret"></span>',
    close: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>'
  };

  // ---------------- 样式（深色，与图表库主题统一） ----------------
  var CSS = [
    // 回放 Dock 作为 body 的 flex 子元素占用真实布局高度，不再覆盖 K 线或时间轴。
    ".tv-replay-dock{flex:0 0 auto;width:100%;background:var(--app-panel,#1e222d);border-top:1px solid var(--app-border,#363a45);color:var(--app-text,#d1d4dc);box-shadow:0 -3px 14px var(--app-shadow,rgba(0,0,0,.35));z-index:40;}",
    ".tv-replay-dock[hidden]{display:none;}",
    ".tv-replay-bar{position:relative;display:flex;align-items:center;justify-content:center;gap:3px;min-height:44px;width:100%;padding:4px 10px;background:transparent;color:var(--app-text,#d1d4dc);font-size:12px;white-space:nowrap;overflow-x:auto;overflow-y:visible;scrollbar-width:none;}",
    ".tv-replay-bar::-webkit-scrollbar{display:none;}",
    ".tv-replay-bar[hidden]{display:none;}",
    ".tv-replay-sep{width:1px;height:18px;background:var(--app-border,#363a45);flex:none;margin:0 3px;}",
    ".tv-replay-group{display:flex;align-items:center;gap:4px;flex:none;}",
    ".tv-replay-select-wrap{position:relative;flex:none;}",
    ".tv-replay-btn{background:transparent;color:var(--app-text,#d1d4dc);border:0;cursor:pointer;font:inherit;border-radius:6px;}",
    ".tv-replay-select{display:inline-flex;align-items:center;gap:5px;height:30px;padding:0 8px;white-space:nowrap;color:var(--app-text,#d1d4dc);}",
    ".tv-replay-select:hover{background:var(--app-hover,rgba(255,255,255,.07));}",
    ".tv-replay-select .tv-replay-method-ico{display:inline-flex;color:var(--app-text-2,#9598a1);}",
    ".tv-replay-caret{width:0;height:0;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid var(--app-text-2,#9598a1);margin-left:1px;}",
    // 下拉菜单临时向上弹出；关闭后不占用图表空间。
    ".tv-replay-menu{position:absolute;bottom:40px;left:0;min-width:188px;background:var(--app-panel,#1e222d);border:1px solid var(--app-border,#363a45);border-radius:8px;box-shadow:0 10px 28px var(--app-shadow,rgba(0,0,0,.45));padding:5px;z-index:60;max-height:320px;overflow:auto;}",
    ".tv-replay-menu.right-align{left:auto;right:0;}",
    ".tv-replay-menu[hidden]{display:none;}",
    ".tv-replay-menu .m-title{padding:5px 9px 6px;color:var(--app-muted,#787b86);font-size:11px;}",
    ".tv-replay-menu button{display:flex;align-items:center;justify-content:space-between;gap:22px;width:100%;text-align:left;padding:7px 9px;color:var(--app-text,#d1d4dc);background:transparent;border:0;cursor:pointer;font:inherit;font-size:12px;white-space:nowrap;border-radius:5px;}",
    ".tv-replay-menu button:hover{background:var(--app-hover,rgba(255,255,255,.07));}",
    ".tv-replay-menu button.active .m-main{color:#2962ff;}",
    ".tv-replay-menu button .m-hint{color:var(--app-muted,#787b86);font-size:11px;font-weight:400;}",
    ".tv-replay-menu .m-note{padding:6px 9px 4px;color:var(--app-muted,#787b86);font-size:11px;line-height:1.5;white-space:normal;}",
    ".tv-replay-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;flex:none;border:0;background:transparent;color:var(--app-text,#d1d4dc);cursor:pointer;border-radius:6px;padding:0;}",
    ".tv-replay-icon-btn:hover:not(:disabled){background:var(--app-hover,rgba(255,255,255,.09));}",
    ".tv-replay-icon-btn:disabled{opacity:.32;cursor:default;}",
    ".tv-replay-play-btn{display:inline-flex;align-items:center;justify-content:center;width:31px;height:31px;flex:none;border:0;background:#2962ff;color:#fff;cursor:pointer;border-radius:50%;padding:0;margin:0 2px;box-shadow:0 2px 8px rgba(41,98,255,.35);}",
    ".tv-replay-play-btn:hover:not(:disabled){background:#1e53e5;}",
    ".tv-replay-play-btn:disabled{background:var(--app-panel-2,#2a2e39);color:var(--app-muted,#787b86);opacity:1;cursor:default;box-shadow:none;}",
    ".tv-replay-bar[aria-busy=\"true\"] .tv-replay-btn,.tv-replay-bar[aria-busy=\"true\"] .tv-replay-icon-btn,.tv-replay-bar[aria-busy=\"true\"] .tv-replay-play-btn{pointer-events:none;opacity:.55}",
    // 起点提示也在 Dock 内占位，选择 K 线时不会盖住主图。
    ".tv-replay-hint{display:flex;align-items:center;justify-content:center;gap:10px;min-height:34px;padding:5px 10px;background:var(--app-panel-2,#2a2e39);border-bottom:1px solid var(--app-border,#363a45);font-size:12px;color:var(--app-text,#d1d4dc);}",
    ".tv-replay-hint[hidden]{display:none;}",
    ".tv-replay-hint-text{color:var(--app-text-2,#b2b5be);}",
    ".tv-replay-hint .tv-replay-hint-time{color:#2962ff;font-variant-numeric:tabular-nums;}",
    ".tv-replay-hint-cancel{height:26px;padding:0 12px;border:0;border-radius:5px;background:transparent;color:var(--app-text-2,#b2b5be);cursor:pointer;font:inherit;font-size:12px;}",
    ".tv-replay-hint-cancel:hover{background:var(--app-hover,rgba(255,255,255,.07));color:var(--app-text,#fff);}",
    ".tv-replay-dialog-mask{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);}",
    ".tv-replay-dialog-mask[hidden]{display:none;}",
    ".tv-replay-dialog{width:380px;max-width:calc(100vw - 32px);background:var(--app-panel,#1e222d);border:1px solid var(--app-border,#363a45);border-radius:10px;padding:20px;color:var(--app-text,#d1d4dc);box-shadow:0 18px 44px var(--app-shadow,rgba(0,0,0,.45));position:relative;box-sizing:border-box;}",
    ".tv-replay-dialog-title{font-size:15px;font-weight:600;color:var(--app-text,#fff);margin-bottom:9px;}",
    ".tv-replay-dialog-text{font-size:13px;color:var(--app-text-2,#b2b5be);line-height:1.6;margin-bottom:16px;}",
    ".tv-replay-dialog-actions{display:flex;justify-content:flex-end;gap:10px;}",
    ".tv-replay-btn-primary{height:32px;padding:0 18px;border:0;border-radius:5px;background:#2962ff;color:#fff;cursor:pointer;font:inherit;font-size:13px;}",
    ".tv-replay-btn-primary:hover{background:#1e53e5;}",
    ".tv-replay-btn-ghost{height:32px;padding:0 16px;border:1px solid var(--app-border,#363a45);border-radius:5px;background:transparent;color:var(--app-text,#d1d4dc);cursor:pointer;font:inherit;font-size:13px;}",
    ".tv-replay-btn-ghost:hover{background:var(--app-hover,rgba(255,255,255,.07));}",
    ".tv-replay-dialog-close{position:absolute;top:9px;right:9px;width:26px;height:26px;display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:var(--app-muted,#787b86);cursor:pointer;border-radius:5px;}",
    ".tv-replay-dialog-close:hover{color:var(--app-text,#d1d4dc);background:var(--app-hover,rgba(255,255,255,.07));}",
    ".tv-replay-toast{position:fixed;left:50%;bottom:64px;transform:translateX(-50%);z-index:9998;padding:9px 18px;background:var(--app-panel,#1e222d);border:1px solid var(--app-border,#363a45);border-radius:7px;color:var(--app-text,#d1d4dc);font-size:12px;box-shadow:0 10px 28px var(--app-shadow,rgba(0,0,0,.45));}",
    ".tv-replay-toast[hidden]{display:none;}",
    "@media (max-width:767px){.tv-replay-bar{justify-content:center;flex-wrap:wrap;min-height:46px;padding:5px 6px;overflow:visible;white-space:normal;row-gap:2px}.tv-replay-hint{justify-content:flex-start;overflow-x:auto;white-space:nowrap}.tv-replay-select{height:30px;padding:0 6px}.tv-replay-menu{bottom:40px}.tv-replay-toast{bottom:86px;max-width:88vw;text-align:center}}"
  ].join("\n");

  // ---------------- 控制条 DOM（顺序对齐官网） ----------------
  var BAR_HTML =
    // 1) 起点选择
    '<div class="tv-replay-group">' +
      '<div class="tv-replay-select-wrap">' +
        '<button type="button" class="tv-replay-btn tv-replay-select" id="tv-replay-method" title="选择回放起点">' +
          '<span class="tv-replay-method-ico">' + ICON.dice + '</span>' +
          '<span id="tv-replay-method-label">选择随机K线</span>' + ICON.caret +
        '</button>' +
        '<div class="tv-replay-menu" id="tv-replay-method-menu" hidden>' +
          '<div class="m-title">选择起点</div>' +
          '<button type="button" data-method="click"><span class="m-main">K线</span></button>' +
          '<button type="button" data-method="date"><span class="m-main">日期…</span></button>' +
          '<button type="button" data-method="first"><span class="m-main">最早可用日期</span></button>' +
          '<button type="button" data-method="random"><span class="m-main">随机K线</span></button>' +
        '</div>' +
      '</div>' +
    '</div>' +
    // 2) 播放 / 3) 前进一步
    '<button type="button" class="tv-replay-play-btn" id="tv-replay-play" title="播放/暂停（空格键）">' + ICON.play + '</button>' +
    '<button type="button" class="tv-replay-icon-btn" id="tv-replay-step" title="前进一根K线（→ 键）">' + ICON.step + '</button>' +
    '<div class="tv-replay-sep"></div>' +
    // 4) 速度 / 5) 更新周期
    '<div class="tv-replay-group">' +
      '<div class="tv-replay-select-wrap">' +
        '<button type="button" class="tv-replay-btn tv-replay-select" id="tv-replay-speed" title="回放速度">' +
          '<span id="tv-replay-speed-label">1x</span>' + ICON.caret +
        '</button>' +
        '<div class="tv-replay-menu" id="tv-replay-speed-menu" hidden>' +
          '<div class="m-title">回放速度</div>' +
        '</div>' +
      '</div>' +
      '<div class="tv-replay-select-wrap">' +
        '<button type="button" class="tv-replay-btn tv-replay-select" id="tv-replay-res" title="更改交易日间隔">' +
          '<span id="tv-replay-res-label">日线</span>' + ICON.caret +
        '</button>' +
        '<div class="tv-replay-menu right-align" id="tv-replay-res-menu" hidden>' +
          '<div class="m-title">更新周期</div>' +
          '<button type="button" data-res="1"><span class="m-main">1分</span></button>' +
          '<button type="button" data-res="5"><span class="m-main">5分</span></button>' +
          '<button type="button" data-res="15"><span class="m-main">15分</span></button>' +
          '<button type="button" data-res="30"><span class="m-main">30分</span></button>' +
          '<button type="button" data-res="60"><span class="m-main">1时</span></button>' +
          '<button type="button" data-res="240"><span class="m-main">4时</span></button>' +
          '<button type="button" data-res="1D"><span class="m-main">日</span></button>' +
          '<button type="button" data-res="1W"><span class="m-main">周</span></button>' +
          '<button type="button" data-res="1M"><span class="m-main">月</span></button>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div class="tv-replay-sep"></div>' +
    // 6) 跳转到实时 / 7) 退出
    '<button type="button" class="tv-replay-icon-btn" id="tv-replay-realtime" title="跳转到实时图表">' + ICON.realtime + '</button>' +
    '<button type="button" class="tv-replay-icon-btn" id="tv-replay-exit" title="退出K线回放">' + ICON.close + '</button>';

  var DIALOG_RESUME_HTML =
    '<div class="tv-replay-dialog" role="dialog">' +
      '<div class="tv-replay-dialog-title">继续上次的回放吗？</div>' +
      '<div class="tv-replay-dialog-text">已为您保留上次的回放进度，您可以从中断处继续，也可以开始一次新的回放。</div>' +
      '<div class="tv-replay-dialog-actions">' +
        '<button type="button" class="tv-replay-btn-primary" id="tv-replay-resume">继续</button>' +
        '<button type="button" class="tv-replay-btn-ghost" id="tv-replay-resume-new">开始新的</button>' +
      '</div>' +
      '<button type="button" class="tv-replay-dialog-close" id="tv-replay-resume-close" title="关闭">' + ICON.close + '</button>' +
    '</div>';

  var HINT_HTML =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#5b8cff" stroke-width="2" stroke-linecap="round" style="flex:none"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M20 4l-8 8"/><path d="M16 4l4 4"/></svg>' +
    '<span class="tv-replay-hint-text" id="tv-replay-hint-text">点击图表上的K线以选择回放起点</span>' +
    '<span class="tv-replay-hint-time" id="tv-replay-hint-time"></span>' +
    '<button type="button" class="tv-replay-hint-cancel" id="tv-replay-hint-cancel">取消</button>';

  function normRes(r) {
    r = String(r || "").toUpperCase();
    if (r === "D" || r === "1D") return "1D";
    if (r === "W" || r === "1W") return "1W";
    if (r === "M" || r === "1M") return "1M";
    return String(parseInt(r, 10) || r);
  }

  function fmtDateUTC(d) {
    var p = function (x) { return String(x).padStart(2, "0"); };
    return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate());
  }

  function fmtDateTimeUTC(ms) {
    var d = new Date(ms);
    var p = function (x) { return String(x).padStart(2, "0"); };
    return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate()) +
      " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes());
  }

  function resolutionToMs(res) {
    var r = normRes(res);
    if (r === "1D") return 86400000;
    if (r === "1W") return 7 * 86400000;
    if (r === "1M") return 30 * 86400000;
    return parseInt(r, 10) * 60000;
  }

  function speedLabel(v) { return (v % 1 === 0 ? String(v) : v.toFixed(1).replace(/0$/, "")) + "x"; }
  function speedIntervalMs(v) { return Math.max(40, Math.round(1000 / v)); }

  function loadLastMethod() {
    try { var m = localStorage.getItem(METHOD_KEY); return m || "random"; } catch (e) { return "random"; }
  }
  function saveLastMethod(m) {
    try { localStorage.setItem(METHOD_KEY, m); } catch (e) { /* ignore */ }
  }

  function createReplayModule(opts) {
    opts = opts || {};
    var widget = opts.widget;
    var datafeed = opts.datafeed;
    var apiBase = String(opts.apiBase || "http://127.0.0.1:8001").replace(/\/+$/, "");
    var extendedTime = !!opts.extendedTime;
    var onStateChange = typeof opts.onStateChange === "function" ? opts.onStateChange : null;
    var onDataReloaded = typeof opts.onDataReloaded === "function" ? opts.onDataReloaded : null;

    var chart = null;
    var headerBtn = null;
    var barsCache = {};
    var earliestBarsCache = {};
    var els = {};
    var toastTimer = null;
    var overlayUpdateTimer = null;
    var destroyed = false;

    var overlay = { lineId: null, creatingLine: false };

    var S = {
      active: false,
      playing: false,
      loading: false,
      pendingClick: false,
      method: "random",
      symbol: null,
      res: null,
      allBars: [],
      startIndex: 0,
      posIndex: 0,
      speed: 1,
      timer: null,
      saved: null,
      crosshairTime: null,
      crossSub: null
    };
    var pendingRestoreSnapshot = null;

    function captureSnapshot() {
      if (!S.active || !S.allBars || !S.allBars.length) return null;
      return {
        active: true,
        symbol: S.symbol,
        res: S.res,
        method: S.method,
        speed: S.speed,
        playing: !!S.playing,
        bars: S.allBars,
        startIndex: S.startIndex,
        posIndex: S.posIndex,
        startTime: S.allBars[S.startIndex] ? S.allBars[S.startIndex].time : null,
        posTime: S.allBars[S.posIndex] ? S.allBars[S.posIndex].time : null
      };
    }

    function applySnapshot(snapshot) {
      if (!snapshot || !snapshot.active) return false;
      if (!chart || !els.bar) { pendingRestoreSnapshot = snapshot; return false; }
      var bars = snapshot.bars;
      if (!Array.isArray(bars) || !bars.length) {
        beginReplay("resume", { posMs: snapshot.posTime, startMs: snapshot.startTime });
        return true;
      }
      S.method = snapshot.method || "resume";
      S.speed = Number(snapshot.speed || 1) || 1;
      updateMethodLabel();
      updateSpeedLabel();
      var idx = Number.isFinite(Number(snapshot.posIndex)) ? Number(snapshot.posIndex) : findClosestIndex(bars, snapshot.posTime, "nearest");
      var startIdx = Number.isFinite(Number(snapshot.startIndex)) ? Number(snapshot.startIndex) : findClosestIndex(bars, snapshot.startTime, "nearest");
      enterAt(bars, idx, startIdx);
      // 重建图表后保持暂停，避免用户添加指标时回放突然自行继续。
      return true;
    }

    function notifyState(active) {
      if (destroyed || !onStateChange) return;
      try { onStateChange(!!active, { symbol: S.symbol, resolution: S.res, loading: S.loading }); } catch (e) { /* ignore */ }
    }

    function notifyDataReloaded(reason) {
      if (!onDataReloaded) return;
      try {
        var done = false;
        var fire = function () {
          if (done) return;
          done = true;
          try { onDataReloaded({ reason: reason || "replay", active: !!S.active, symbol: S.symbol, resolution: S.res }); } catch (e0) {}
        };
        if (chart && typeof chart.dataReady === "function") {
          var ready = chart.dataReady(fire);
          if (ready === true) fire();
          setTimeout(fire, 1200);
        } else {
          setTimeout(fire, 300);
        }
      } catch (e) { /* ignore */ }
    }

    // ---------------- DOM ----------------

    function buildDOM() {
      var style = document.createElement("style");
      style.id = "tv-replay-style";
      style.textContent = CSS;
      document.head.appendChild(style);

      var chartEl = document.getElementById("chart") || document.body;

      var dock = document.createElement("div");
      dock.id = "tv-replay-dock";
      dock.className = "tv-replay-dock";
      dock.hidden = true;
      document.body.appendChild(dock);
      els.dock = dock;

      var hint = document.createElement("div");
      hint.id = "tv-replay-hint";
      hint.className = "tv-replay-hint";
      hint.hidden = true;
      hint.innerHTML = HINT_HTML;
      dock.appendChild(hint);
      els.hint = hint;

      var bar = document.createElement("div");
      bar.id = "tv-replay-bar";
      bar.className = "tv-replay-bar";
      bar.hidden = true;
      bar.innerHTML = BAR_HTML;
      dock.appendChild(bar);
      els.bar = bar;
      els.iframe = chartEl.querySelector("iframe");
      els.hintText = hint.querySelector("#tv-replay-hint-text");
      els.hintTime = hint.querySelector("#tv-replay-hint-time");
      els.hintCancel = hint.querySelector("#tv-replay-hint-cancel");

      var dateInput = document.createElement("input");
      dateInput.type = "date";
      dateInput.id = "tv-replay-date-input";
      dateInput.style.cssText = "position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;";
      chartEl.appendChild(dateInput);
      els.dateInput = dateInput;

      var resumeMask = document.createElement("div");
      resumeMask.id = "tv-replay-resume-dialog";
      resumeMask.className = "tv-replay-dialog-mask";
      resumeMask.hidden = true;
      resumeMask.innerHTML = DIALOG_RESUME_HTML;
      document.body.appendChild(resumeMask);
      els.resumeMask = resumeMask;

      var toast = document.createElement("div");
      toast.id = "tv-replay-toast";
      toast.className = "tv-replay-toast";
      toast.hidden = true;
      document.body.appendChild(toast);
      els.toast = toast;

      els.methodBtn = document.getElementById("tv-replay-method");
      els.methodLabel = document.getElementById("tv-replay-method-label");
      els.methodMenu = document.getElementById("tv-replay-method-menu");
      els.speedBtn = document.getElementById("tv-replay-speed");
      els.speedLabel = document.getElementById("tv-replay-speed-label");
      els.speedMenu = document.getElementById("tv-replay-speed-menu");
      els.resBtn = document.getElementById("tv-replay-res");
      els.resLabel = document.getElementById("tv-replay-res-label");
      els.resMenu = document.getElementById("tv-replay-res-menu");
      els.playBtn = document.getElementById("tv-replay-play");
      els.stepBtn = document.getElementById("tv-replay-step");
      els.realtimeBtn = document.getElementById("tv-replay-realtime");
      els.exitBtn = document.getElementById("tv-replay-exit");

      // 速度菜单（档位 + 官网式右侧说明）
      SPEED_OPTIONS.forEach(function (o) {
        var b = document.createElement("button");
        b.type = "button";
        b.dataset.speed = String(o.v);
        b.innerHTML = '<span class="m-main">' + speedLabel(o.v) + '</span><span class="m-hint">' + o.h + '</span>';
        els.speedMenu.appendChild(b);
      });
    }

    // ---------------- 顶部「回放」开关按钮 ----------------

    function compactMobileHeaderGap() {
      if (!headerBtn || !headerBtn.ownerDocument) return;
      var mobile = window.innerWidth <= 767;
      try {
        var node = headerBtn;
        for (var i = 0; i < 4 && node && node.parentElement; i++) {
          var parent = node.parentElement;
          if (mobile) {
            node.style.marginLeft = "0";
            node.style.paddingLeft = "0";
          } else {
            node.style.marginLeft = "";
            node.style.paddingLeft = "";
          }
          // TradingView 某些移动布局会在自定义按钮前保留一个空分隔槽。
          // 仅隐藏没有任何可见文字/交互元素、宽度很小的紧邻兄弟节点。
          var prev = node.previousElementSibling;
          if (prev) {
            var r = prev.getBoundingClientRect();
            var hasInteractive = !!prev.querySelector("button,[role=button],input,a,[id^=header-toolbar-]");
            var hasText = String(prev.textContent || "").trim().length > 0;
            if (mobile && !hasInteractive && !hasText && r.width > 0 && r.width <= 28) {
              prev.dataset.tvReplayGapHidden = "1";
              prev.style.display = "none";
            } else if (!mobile && prev.dataset && prev.dataset.tvReplayGapHidden === "1") {
              prev.style.display = "";
              delete prev.dataset.tvReplayGapHidden;
            }
          }
          node = parent;
        }
      } catch (e) { /* ignore */ }
    }

    function createHeaderButton() {
      if (!widget.createButton) return;
      try { headerBtn = widget.createButton({ align: "left", useTradingViewStyle: false }); } catch (e) { return; }
      headerBtn.setAttribute("title", "K线回放");
      headerBtn.setAttribute("aria-label", "K线回放");
      headerBtn.innerHTML = ICON.replay + "<span style=\"margin-left:5px\">回放</span>";
      headerBtn.style.cssText =
        "display:inline-flex;align-items:center;justify-content:center;gap:2px;height:34px;padding:0 8px;" +
        "color:inherit;font-size:12px;line-height:1;cursor:pointer;background:transparent;border:0;border-radius:5px;" +
        "transition:background .15s,color .15s;";
      headerBtn.addEventListener("click", function () { onHeaderToggle(); });
      updateHeaderBtnState();
      [0, 50, 180, 500].forEach(function (delay) { setTimeout(compactMobileHeaderGap, delay); });
    }

    function updateHeaderBtnState() {
      if (!headerBtn) return;
      if (S.active) {
        headerBtn.style.background = "#2962ff";
        headerBtn.style.color = "#fff";
      } else {
        headerBtn.style.background = "transparent";
        headerBtn.style.color = "inherit";
      }
    }

    function onHeaderToggle() {
      if (S.active) exitReplay(true);          // 再次点击：直接退出（静默保存进度）
      else startReplayFlow();
    }

    // ---------------- 数据 ----------------

    function fetchEarliestBars(symbol, res) {
      var key = symbol + ":" + res;
      if (earliestBarsCache[key]) return Promise.resolve(earliestBarsCache[key]);
      var qs = new URLSearchParams({
        symbol: symbol,
        resolution: res,
        countback: REPLAY_COUNTBACK[res] || 2200
      });
      return fetch(apiBase + "/api/history/earliest?" + qs.toString(), { headers: { "Accept": "application/json" } })
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.json();
        })
        .then(function (data) {
          var bars = [];
          if (data && data.s === "ok" && data.t && data.t.length) {
            for (var i = 0; i < data.t.length; i++) {
              bars.push({
                time: data.t[i], open: data.o[i], high: data.h[i],
                low: data.l[i], close: data.c[i], volume: data.v[i]
              });
            }
            bars.sort(function (a, b) { return a.time - b.time; });
            earliestBarsCache[key] = bars;
          } else if (data && data.s === "no_data") {
            throw new Error("交易所没有返回可用的最早历史K线");
          } else {
            throw new Error((data && data.errmsg) || "最早历史数据获取失败");
          }
          return bars;
        })
        .catch(function (e) {
          toast((e && e.message) || "最早历史数据获取失败");
          return [];
        });
    }

    function fetchAllBars(symbol, res) {
      var key = symbol + ":" + res;
      if (barsCache[key]) return Promise.resolve(barsCache[key]);
      var days = LOOKBACK_DAYS[res] || 365;
      var now = new Date();
      var start = new Date(now.getTime() - days * 86400000);
      var qs = new URLSearchParams({
        symbol: symbol,
        resolution: res,
        from: Math.floor(start.getTime() / 1000),
        to: Math.floor(now.getTime() / 1000),
        countback: REPLAY_COUNTBACK[res] || 2200,
        extended_time: extendedTime ? 1 : 0
      });
      return fetch(apiBase + "/api/history?" + qs.toString(), { headers: { "Accept": "application/json" } })
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.json();
        })
        .then(function (data) {
          var bars = [];
          if (data && data.s === "ok" && data.t && data.t.length) {
            for (var i = 0; i < data.t.length; i++) {
              bars.push({
                time: data.t[i], open: data.o[i], high: data.h[i],
                low: data.l[i], close: data.c[i], volume: data.v[i]
              });
            }
            bars.sort(function (a, b) { return a.time - b.time; });
            barsCache[key] = bars;
          } else if (data && data.s === "no_data") {
            barsCache[key] = [];
          } else {
            throw new Error((data && data.errmsg) || "历史数据获取失败");
          }
          return bars;
        })
        .catch(function (e) {
          toast((e && e.message) || "历史数据获取失败");
          return [];
        });
    }

    function findClosestIndex(bars, timeMs, mode) {
      if (!bars || !bars.length) return 0;
      var lo = 0, hi = bars.length - 1;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (bars[mid].time < timeMs) lo = mid + 1;
        else hi = mid;
      }
      if (mode === "nearest" && lo > 0) {
        var prevGap = timeMs - bars[lo - 1].time;
        var curGap = bars[lo].time - timeMs;
        if (prevGap <= curGap) lo = lo - 1;
      }
      return lo;
    }

    // ---------------- 覆盖层：蓝色回放竖线 + 未来区域遮罩 ----------------

    function getVisiblePriceRange() {
      try {
        var ps = chart.getPriceScaleById("right");
        if (ps && ps.getVisiblePriceRange) return ps.getVisiblePriceRange();
      } catch (e) { /* ignore */ }
      return null;
    }

    function getVisibleRangeSeconds() {
      try {
        var r = chart.getVisibleRange();
        if (r) return { from: r.from, to: r.to };
      } catch (e) { /* ignore */ }
      return null;
    }

    var shapeOpts0 = { disableSelection: true, disableSave: true, disableUndo: true, lock: true };

    // 竖线只创建一次；移动用单点图形的 setPoints（vertical_line 无 setTime）
    function moveLine(tSec) {
      if (!overlay.lineId) return false;
      try {
        var sh = chart.getShapeById(overlay.lineId);
        if (sh && sh.setPoints) sh.setPoints([{ time: tSec }]);
        else if (sh && sh.setTime) sh.setTime(tSec);
        return true;
      } catch (e) {
        // 移动失败：先彻底删除旧实体再重建，避免图形残留堆叠（梳子线根因）
        try { chart.removeEntity(overlay.lineId, { disableUndo: true }); } catch (e2) { /* ignore */ }
        overlay.lineId = null;
        return false;
      }
    }

    function ensureLine(tSec) {
      if (overlay.lineId || overlay.creatingLine) return;
      overlay.creatingLine = true;
      Promise.resolve().then(function () {
        return chart.createShape({ time: tSec }, Object.assign({}, shapeOpts0, {
          shape: "vertical_line",
          overrides: {
            linecolor: "#2962ff", linewidth: 1, linestyle: 2,
            showLabel: false, extendTop: true, extendBottom: true
          }
        }));
      }).then(function (id) {
        overlay.lineId = id; overlay.creatingLine = false;
        moveLine(tSec); // 异步创建完成后落位到当前游标
      }, function () { overlay.creatingLine = false; });
    }

    function createOverlayShapes() {
      if (!S.active || !S.allBars.length) return;
      ensureLine(S.allBars[S.posIndex].time / 1000);
    }

    function removeOverlayShapes() {
      if (overlay.lineId) {
        try { chart.removeEntity(overlay.lineId, { disableUndo: true }); } catch (e) { /* ignore */ }
        overlay.lineId = null;
      }
      overlay.creatingLine = false;
    }

    function updateOverlayShapesTo(tSec) {
      if (!S.active) return;
      if (overlay.lineId) {
        if (!moveLine(tSec)) ensureLine(tSec);
      } else {
        ensureLine(tSec);
      }
    }

    function updateOverlayShapes() {
      if (!S.active || !S.allBars.length) return;
      updateOverlayShapesTo(S.allBars[S.posIndex].time / 1000);
    }

    function scheduleOverlayUpdate() {
      if (overlayUpdateTimer) return;
      overlayUpdateTimer = setTimeout(function () {
        overlayUpdateTimer = null;
        updateOverlayShapes();
      }, 50);
    }

    // ---------------- 回放流程 ----------------

    function setReplayLoading(loading) {
      S.loading = !!loading;
      if (!els.bar) return;
      els.bar.setAttribute("aria-busy", loading ? "true" : "false");
      if (els.methodLabel) {
        if (loading) els.methodLabel.textContent = "正在载入回放数据…";
        else updateMethodLabel();
      }
      if (els.playBtn) els.playBtn.disabled = !!loading || !S.active;
      if (els.stepBtn) els.stepBtn.disabled = !!loading || !S.active;
      showBar();
    }

    function startReplayFlow() {
      showBar();
      setReplayLoading(true);
      var sym = chart ? chart.symbol() : null;
      var res = chart ? chart.resolution() : null;
      if (!sym || !res) return;
      S.symbol = sym;
      S.res = normRes(res);
      S.saved = loadSaved();
      if (S.saved && S.saved.symbol === S.symbol &&
          normRes(S.saved.res) === S.res &&
          (!!S.saved.extended) === extendedTime) {
        setReplayLoading(false);
        els.resumeMask.hidden = false;                 // 官网：有保存进度时询问是否继续
      } else {
        beginReplay(loadLastMethod(), {});
      }
    }

    function beginReplay(method, extra) {
      extra = extra || {};
      stopTimer();
      showBar();
      setReplayLoading(method !== "click");
      S.method = method;
      S.symbol = chart ? chart.symbol() : S.symbol;
      S.res = normRes(chart ? chart.resolution() : S.res);
      saveLastMethod(method);
      updateMethodLabel();
      updateResLabel();

      if (method === "click") { setReplayLoading(false); enterClickSelection(); return; }

      var loadPromise = method === "first"
        ? fetchEarliestBars(S.symbol, S.res)
        : fetchAllBars(S.symbol, S.res);
      loadPromise.then(function (bars) {
        setReplayLoading(false);
        if (!bars || !bars.length) { toast("没有可用K线数据，无法开始回放"); return; }
        var idx, startIdx;
        if (method === "first") {
          idx = 0;
          toast("已定位最早可用日期：" + fmtDateTimeUTC(bars[0].time));
        } else if (method === "date" && extra.dateMs != null) {
          idx = findClosestIndex(bars, extra.dateMs, "nearest");
        } else if (method === "resume" && extra.posMs != null) {
          idx = findClosestIndex(bars, extra.posMs, "nearest");
          startIdx = extra.startMs != null ? findClosestIndex(bars, extra.startMs, "nearest") : idx;
        } else {
          // 随机起点，但保证右侧仍有足够K线可播放
          var tail = Math.min(bars.length - 1, 60);
          idx = Math.floor(Math.random() * (bars.length - tail)) + 10;
          idx = Math.max(10, Math.min(idx, bars.length - tail - 1));
        }
        enterAt(bars, idx, startIdx);
      });
    }

    function enterAt(bars, idx, startIdx) {
      setReplayLoading(false);
      if (!bars || !bars.length) return;
      idx = Math.max(0, Math.min(idx, bars.length - 1));
      if (startIdx == null) startIdx = idx;
      startIdx = Math.max(0, Math.min(startIdx, bars.length - 1));
      S.allBars = bars;
      S.startIndex = startIdx;
      S.posIndex = idx;
      S.active = true;
      S.playing = false;
      stopTimer();
      notifyState(true);

      if (datafeed.setReplayMode) datafeed.setReplayMode({ endTimeMs: bars[idx].time });

      attachCrosshair();
      attachIframeClick();
      removeOverlayShapes();
      createOverlayShapes();
      showBar();
      updateHeaderBtnState();
      updateTransportState();
      updatePlayIcon();
      positionAt(idx);
    }

    // 初次进入：以 idx 为右端，左侧铺一段历史，右侧留白（官网观感）
    function positionAt(idx) {
      var bars = S.allBars;
      if (!bars.length) return;
      var lo = Math.max(0, idx - 200);
      var fromSec = bars[lo].time / 1000;
      var toSec = bars[idx].time / 1000 + resolutionToMs(S.res) / 1000 * 12;
      try {
        var p = chart.setVisibleRange({ from: fromSec, to: toSec });
        if (p && p.catch) p.catch(function () { /* ignore */ });
      } catch (e) { /* ignore */ }
      try { widget.resetCache(); } catch (e) { /* ignore */ }
      try { chart.resetData(); } catch (e) { /* ignore */ }
      notifyDataReloaded("enter");
      setTimeout(function () { applyRightOffset(); scheduleOverlayUpdate(); }, 260);
      setTimeout(function () { applyRightOffset(); scheduleOverlayUpdate(); }, 700);
    }

    function applyRightOffset() {
      try {
        var ts = chart.getTimeScale();
        var w = ts.width(), spacing = ts.barSpacing();
        if (!w || !spacing) return;
        var k = Math.max(5, Math.round((w / spacing) * 0.18));
        ts.setRightOffset(k);
      } catch (e) { /* ignore */ }
    }

    // 回放中拖动/点击游标：重建到指定索引（支持后退），默认不改变视图
    function seekToIndex(idx, keepView) {
      if (!S.active || !S.allBars.length) return;
      var last = S.allBars.length - 1;
      idx = Math.max(0, Math.min(idx, last));
      S.posIndex = idx;
      if (datafeed.setReplayMode) datafeed.setReplayMode({ endTimeMs: S.allBars[idx].time });
      if (!keepView) {
        try { widget.resetCache(); } catch (e) { /* ignore */ }
        try { chart.resetData(); } catch (e) { /* ignore */ }
        notifyDataReloaded("seek");
      }
      updateTransportState();
      scheduleOverlayUpdate();
    }

    // 播放时让回放游标保持在视图右侧，图表向左滚动（对齐官网）
    function followCursor() {
      try {
        var vr = chart.getVisibleRange();
        if (!vr) return;
        var span = vr.to - vr.from;
        var curSec = S.allBars[S.posIndex].time / 1000;
        if (curSec > vr.to - span * 0.22) {
          var to = curSec + span * 0.30;
          var p = chart.setVisibleRange({ from: to - span, to: to });
          if (p && p.catch) p.catch(function () { /* ignore */ });
        }
      } catch (e) { /* ignore */ }
    }

    // 播放/步进：向前推进一根（优先实时回调追加，失败则重建）
    function step(delta) {
      if (!S.active || !S.allBars.length) return;
      var lastIdx = S.allBars.length - 1;
      var next = Math.max(0, Math.min(S.posIndex + delta, lastIdx));
      if (next === S.posIndex) {
        if (S.playing && S.posIndex >= lastIdx) pause();
        updateTransportState();
        return;
      }
      if (delta < 0) { seekToIndex(next); if (S.posIndex >= lastIdx) pause(); return; }

      S.posIndex = next;
      var pushed = datafeed.pushReplayBar(S.symbol, S.res, S.allBars[next]);
      if (datafeed.setReplayMode) datafeed.setReplayMode({ endTimeMs: S.allBars[next].time });
      if (!pushed) {
        seekToIndex(next);
      } else if (S.playing) {
        followCursor();
      }
      if (S.posIndex >= lastIdx) pause();
      updateTransportState();
      scheduleOverlayUpdate();
    }

    function startTickTimer() {
      stopTimer();
      S.timer = setInterval(function () {
        step(1);
        if (S.posIndex >= S.allBars.length - 1) pause();
      }, speedIntervalMs(S.speed));
    }

    function play() {
      if (!S.active || S.playing) return;
      if (!S.allBars.length) return;
      if (S.posIndex >= S.allBars.length - 1) { restart(); return; } // 到末尾后再播放：从起点重播
      S.playing = true;
      updatePlayIcon();
      startTickTimer();
    }

    function pause() {
      S.playing = false;
      stopTimer();
      updatePlayIcon();
    }

    function togglePlay() { if (S.playing) pause(); else play(); }

    function stopTimer() { if (S.timer) { clearInterval(S.timer); S.timer = null; } }

    function restart() {
      if (!S.active || !S.allBars.length) return;
      pause();
      enterAt(S.allBars, S.startIndex, S.startIndex);
    }

    // 跳转到实时：直接到最后一根并显示全部，不弹框、不退出
    function jumpToRealtime() {
      if (!S.active || !S.allBars.length) return;
      pause();
      var lastIdx = S.allBars.length - 1;
      S.posIndex = lastIdx;
      var bar = S.allBars[lastIdx];
      if (datafeed.setReplayMode) datafeed.setReplayMode({ endTimeMs: bar.time });
      // 视图右端对齐到最后一根
      try {
        var vr = chart.getVisibleRange();
        var span = (vr && vr.to && vr.from) ? (vr.to - vr.from) : 200 * resolutionToMs(S.res) / 1000;
        var toSec = bar.time / 1000 + resolutionToMs(S.res) / 1000 * 4;
        var p = chart.setVisibleRange({ from: toSec - span, to: toSec });
        if (p && p.catch) p.catch(function () { /* ignore */ });
      } catch (e) { /* ignore */ }
      try { widget.resetCache(); } catch (e) { /* ignore */ }
      try { chart.resetData(); } catch (e) { /* ignore */ }
      notifyDataReloaded("jump-realtime");
      setTimeout(function () {
        try { chart.setRightOffset(2); } catch (e) { /* ignore */ }
        scheduleOverlayUpdate();
      }, 300);
      updateTransportState();
    }

    // 回放中切换了图表周期：按同一时间重新对齐回放（官网回放中可改周期、进度连续）
    function realignAfterResChange() {
      if (!S.active) return;
      var newRes = normRes(chart.resolution());
      if (newRes === S.res) return;
      var wasPlaying = S.playing;
      pause();
      var keepTime = S.allBars.length ? S.allBars[S.posIndex].time : Date.now();
      S.res = newRes;
      updateResLabel();
      fetchAllBars(S.symbol, S.res).then(function (bars) {
        if (!bars || !bars.length) { toast("该周期没有可用K线数据"); return; }
        var idx = findClosestIndex(bars, keepTime, "nearest");
        S.allBars = bars;
        S.startIndex = idx;
        S.posIndex = idx;
        if (datafeed.setReplayMode) datafeed.setReplayMode({ endTimeMs: bars[idx].time });
        removeOverlayShapes();
        createOverlayShapes();
        positionAt(idx);
        updateTransportState();
        if (wasPlaying) play();
      });
    }

    function gotoTime(ms) {
      if (!S.active || !S.allBars.length) return;
      pause();
      seekToIndex(findClosestIndex(S.allBars, ms, "nearest"));
    }

    function exitReplay(save) {
      pause();
      if (save) saveState();
      S.active = false;
      S.playing = false;
      notifyState(false);
      S.pendingClick = false;
      S.allBars = [];
      S.crosshairTime = null;
      detachCrosshair();
      removeOverlayShapes();
      detachIframeClick();
      if (datafeed.setReplayMode) datafeed.setReplayMode(null);
      hideBar();
      hideHint();
      els.resumeMask.hidden = true;
      updateHeaderBtnState();
      try { widget.resetCache(); } catch (e) { /* ignore */ }
      try { chart.resetData(); } catch (e) { /* ignore */ }
      notifyDataReloaded("exit");
      setTimeout(function () { try { chart.setRightOffset(0); } catch (e) { /* ignore */ } }, 350);
    }

    // ---------------- 选择K线 / 回放中点击游标定位 ----------------

    function attachCrosshair() {
      if (S.crossSub || !chart.crossHairMoved) return;
      try {
        S.crossSub = chart.crossHairMoved().subscribe(null, function (p) {
          if (p && typeof p.time === "number") {
            S.crosshairTime = p.time * 1000;
            if (S.pendingClick) {
              updateClickHint();
              if (overlay.lineId) updateOverlayShapesTo(p.time);
            }
          }
        });
      } catch (e) { /* ignore */ }
    }

    function detachCrosshair() {
      if (S.crossSub) {
        try { S.crossSub.unsubscribe(); } catch (e) { /* ignore */ }
        S.crossSub = null;
      }
    }

    function enterClickSelection() {
      S.pendingClick = true;
      attachCrosshair();
      attachIframeClick();
      showBar();
      updateHeaderBtnState();
      showHint("点击图表上的K线以选择回放起点");
      updateTransportState();
    }

    function updateClickHint() {
      els.hintTime.textContent = S.crosshairTime != null ? fmtDateTimeUTC(S.crosshairTime) : "";
    }

    function finishClickSelection() {
      S.pendingClick = false;
      hideHint();
    }

    function onChartClick(e) {
      if (!S.active && !S.pendingClick) return;
      e.preventDefault ? e.preventDefault() : (e.returnValue = false);

      // 回放中点击图表 = 把回放游标移到该K线（等价官网拖动竖线，可前进/后退）
      if (S.active && !S.pendingClick) {
        var t0 = S.crosshairTime;
        if (t0 == null) return;
        // 点击位置超出数据范围（最后一根K线右侧 / 第一根左侧的空白）时不响应：
        // 避免 nearest 吸附到边缘 bar，造成"点击空白却跳到最新"（对齐官网）
        if (t0 < S.allBars[0].time || t0 > S.allBars[S.allBars.length - 1].time) return;
        var i = findClosestIndex(S.allBars, t0, "nearest");
        seekToIndex(i);
        return;
      }

      if (S.pendingClick) {
        var t = S.crosshairTime;
        if (t == null) { toast("请移动十字光标到目标K线后再点击"); return; }
        finishClickSelection();
        fetchAllBars(S.symbol, S.res).then(function (bars) {
          if (!bars || !bars.length) { toast("没有可用K线数据，无法开始回放"); return; }
          if (t < bars[0].time || t > bars[bars.length - 1].time) { toast("请点击数据范围内的K线"); return; }
          var idx = findClosestIndex(bars, t, "nearest");
          enterAt(bars, idx, idx);
        });
      }
    }

    function attachIframeClick() {
      if (!els.iframe) els.iframe = document.querySelector("#chart iframe");
      if (!els.iframe) return;
      var idoc = null;
      try { idoc = els.iframe.contentDocument || (els.iframe.contentWindow && els.iframe.contentWindow.document); } catch (e) { /* ignore */ }
      if (idoc && !els._iframeClickBound) {
        idoc.addEventListener("click", onChartClick, true);
        els._iframeClickBound = true;
      }
    }

    function detachIframeClick() {
      if (!els.iframe) return;
      var idoc = null;
      try { idoc = els.iframe.contentDocument || (els.iframe.contentWindow && els.iframe.contentWindow.document); } catch (e) { /* ignore */ }
      if (idoc && els._iframeClickBound) {
        idoc.removeEventListener("click", onChartClick, true);
        els._iframeClickBound = false;
      }
    }

    // ---------------- 保存 / 恢复 ----------------

    function saveState() {
      if (!S.active || !S.allBars.length) return;
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify({
          symbol: S.symbol,
          res: S.res,
          extended: extendedTime,
          method: S.method,
          posTime: S.allBars[S.posIndex].time,
          startTime: S.allBars[S.startIndex].time,
          savedAt: Date.now()
        }));
      } catch (e) { /* ignore */ }
    }

    function loadSaved() {
      try {
        var raw = localStorage.getItem(STORE_KEY);
        return raw ? JSON.parse(raw) : null;
      } catch (e) { return null; }
    }

    function clearSaved() {
      try { localStorage.removeItem(STORE_KEY); } catch (e) { /* ignore */ }
    }

    // ---------------- UI 更新 ----------------

    function notifyLayoutChanged() {
      // Charting Library 使用 autosize；Dock 高度变化后触发一次 resize，确保 iframe 立即重算。
      setTimeout(function () {
        try { window.dispatchEvent(new Event("resize")); } catch (e) { /* ignore */ }
      }, 0);
    }

    function syncDockVisibility() {
      if (!els.dock) return;
      var visible = !!((els.bar && !els.bar.hidden) || (els.hint && !els.hint.hidden));
      if (els.dock.hidden === !visible) return;
      els.dock.hidden = !visible;
      notifyLayoutChanged();
    }

    function showBar() { els.bar.hidden = false; syncDockVisibility(); }
    function hideBar() { els.bar.hidden = true; syncDockVisibility(); }

    function showHint(text) {
      if (text) els.hintText.textContent = text;
      els.hint.hidden = false;
      syncDockVisibility();
    }
    function hideHint() {
      els.hint.hidden = true;
      els.hintTime.textContent = "";
      syncDockVisibility();
    }

    function toast(msg) {
      if (!els.toast) return;
      els.toast.textContent = msg;
      els.toast.hidden = false;
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { els.toast.hidden = true; }, 2400);
    }

    function updateMethodLabel() {
      var labels = { random: "选择随机K线", click: "K线", date: "选择日期", first: "最早可用日期" };
      els.methodLabel.textContent = labels[S.method] || "选择随机K线";
      els.methodMenu.querySelectorAll("button").forEach(function (b) {
        b.classList.toggle("active", b.dataset.method === S.method);
      });
    }

    function updateSpeedLabel() {
      els.speedLabel.textContent = speedLabel(S.speed);
      els.speedMenu.querySelectorAll("button").forEach(function (b) {
        b.classList.toggle("active", Number(b.dataset.speed) === S.speed);
      });
    }

    function updateResLabel() {
      els.resLabel.textContent = RES_LABELS[S.res] || S.res;
    }

    function updateTransportState() {
      var atEnd = !S.allBars.length || S.posIndex >= S.allBars.length - 1;
      els.stepBtn.disabled = S.loading || atEnd;
      els.playBtn.disabled = S.loading || S.pendingClick || !S.active;
    }

    function updatePlayIcon() {
      els.playBtn.innerHTML = S.playing ? ICON.pause : ICON.play;
      els.playBtn.title = S.playing ? "暂停（空格键）" : "播放/暂停（空格键）";
    }

    // ---------------- 事件绑定 ----------------

    function closeAllMenus() {
      [els.methodMenu, els.speedMenu, els.resMenu].forEach(function (m) { m.hidden = true; });
    }

    function toggleMenu(menu) {
      var willShow = menu.hidden;
      closeAllMenus();
      menu.hidden = !willShow;
    }

    function bindEvents() {
      els.methodBtn.addEventListener("click", function (e) { e.stopPropagation(); toggleMenu(els.methodMenu); });
      els.speedBtn.addEventListener("click", function (e) { e.stopPropagation(); toggleMenu(els.speedMenu); });
      els.resBtn.addEventListener("click", function (e) { e.stopPropagation(); toggleMenu(els.resMenu); });
      document.addEventListener("click", function () { closeAllMenus(); });

      els.methodMenu.querySelectorAll("button").forEach(function (b) {
        b.addEventListener("click", function (e) {
          e.stopPropagation();
          var m = b.dataset.method;
          els.methodMenu.hidden = true;
          if (m === "date") {
            els.dateInput.value = "";
            els.dateInput.onchange = function () {
              if (!els.dateInput.value) return;
              var p = els.dateInput.value.split("-");
              var ms = Date.UTC(+p[0], +p[1] - 1, +p[2]);
              els.dateInput.onchange = null;
              // 已在回放中：直接跳到所选日期；未进入：选日期后进入
              if (S.active) {
                fetchAllBars(S.symbol, S.res).then(function () { gotoTime(ms); });
              } else {
                beginReplay("date", { dateMs: ms });
              }
            };
            try { els.dateInput.showPicker(); } catch (e2) { els.dateInput.focus(); }
          } else if (S.active && (m === "random" || m === "first" || m === "click")) {
            // 回放中切换起点方式：重新定位
            if (m === "click") {
              S.method = "click"; saveLastMethod("click"); updateMethodLabel();
              enterClickSelection();
            } else {
              beginReplay(m, {});
            }
          } else {
            beginReplay(m, {});
          }
        });
      });

      els.speedMenu.querySelectorAll("button").forEach(function (b) {
        b.addEventListener("click", function (e) {
          e.stopPropagation();
          els.speedMenu.hidden = true;
          S.speed = Number(b.dataset.speed);
          updateSpeedLabel();
          if (S.playing) startTickTimer();
        });
      });

      // 更新周期：切换图表周期，回放按同一时间在新周期数据上重对齐（与官网一致）
      els.resMenu.querySelectorAll("button").forEach(function (b) {
        b.addEventListener("click", function (e) {
          e.stopPropagation();
          els.resMenu.hidden = true;
          var res = b.dataset.res;
          if (!res) return;
          try { chart.setResolution(res); } catch (err) { /* ignore */ }
        });
      });

      els.playBtn.addEventListener("click", togglePlay);
      els.stepBtn.addEventListener("click", function () { step(1); });
      els.exitBtn.addEventListener("click", function () { exitReplay(true); });
      els.realtimeBtn.addEventListener("click", jumpToRealtime);

      els.hintCancel.addEventListener("click", function () {
        finishClickSelection();
        if (!S.active) { /* 尚未真正开始：不激活 */ S.pendingClick = false; hideHint(); }
      });

      // 继续上次回放
      document.getElementById("tv-replay-resume").addEventListener("click", function () {
        els.resumeMask.hidden = true;
        var saved = S.saved;
        beginReplay("resume", { posMs: saved && saved.posTime, startMs: saved && saved.startTime });
      });
      document.getElementById("tv-replay-resume-new").addEventListener("click", function () {
        els.resumeMask.hidden = true;
        clearSaved();
        S.saved = null;
        beginReplay(loadLastMethod(), {});
      });
      document.getElementById("tv-replay-resume-close").addEventListener("click", function () {
        els.resumeMask.hidden = true;
      });

      // 回放中切换品种：数据不同，退出回放
      try {
        chart.onSymbolChanged().subscribe(null, function () {
          if (destroyed || !S.active) return;
          var sym = chart.symbol();
          if (sym === S.symbol) return;
          exitReplay(false);
        });
      } catch (e) { /* ignore */ }
      // 回放中切换周期：保持进度、按同时间重新对齐
      try {
        chart.onIntervalChanged().subscribe(null, function () { if (!destroyed) realignAfterResChange(); });
      } catch (e) { /* ignore */ }

      document.addEventListener("keydown", function (e) {
        if (destroyed) return;
        if (S.pendingClick && e.key === "Escape") {
          e.preventDefault();
          finishClickSelection();
          if (!S.active) hideHint();
          return;
        }
        if (!S.active) return;
        var t = e.target;
        if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
        if (e.code === "Space") {
          e.preventDefault();
          if (!S.pendingClick) togglePlay();
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          if (!S.pendingClick) step(1);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          if (!S.pendingClick) step(-1);
        } else if (e.key === "Escape") {
          e.preventDefault();
          exitReplay(true);
        }
      });

      window.addEventListener("resize", function () {
        if (destroyed) return;
        compactMobileHeaderGap();
        if (S.active) scheduleOverlayUpdate();
      });
    }

    // Widget 为注册新版 Pine 指标而重建时，静默销毁旧 Replay 实例。
    // 与 exitReplay() 不同：这里绝不通知“退出回放”、不恢复实时 datafeed，避免
    // 模拟交易/菜单短暂切回实时状态，也避免用户看到控件闪烁后自动退出。
    function suspendForRebuild() {
      var snap = captureSnapshot();
      destroyed = true;
      try { pause(); } catch (e0) { /* ignore */ }
      S.active = false;
      S.playing = false;
      S.pendingClick = false;
      S.crosshairTime = null;
      try { detachCrosshair(); } catch (e1) { /* ignore */ }
      try { removeOverlayShapes(); } catch (e2) { /* ignore */ }
      try { detachIframeClick(); } catch (e3) { /* ignore */ }
      if (overlayUpdateTimer) { clearTimeout(overlayUpdateTimer); overlayUpdateTimer = null; }
      if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
      // Replay Dock/弹窗挂在 body，不随 TradingView iframe 自动销毁，必须主动移除，
      // 否则重建后会出现重复 id，新的 Replay 实例可能绑定到旧控件。
      [els.dock, els.resumeMask, els.toast].forEach(function (node) {
        try { if (node && node.parentNode) node.parentNode.removeChild(node); } catch (e4) { /* ignore */ }
      });
      try {
        document.querySelectorAll("#tv-replay-style").forEach(function (node) {
          if (node && node.parentNode) node.parentNode.removeChild(node);
        });
      } catch (e5) { /* ignore */ }
      return snap;
    }

    // ---------------- 对外接口 ----------------

    function init() {
      if (!widget || !datafeed || destroyed) return;
      widget.onChartReady(function () {
        chart = widget.chart();
        buildDOM();
        bindEvents();
        S.speed = 1;
        updateMethodLabel();
        updateSpeedLabel();
        updateResLabel();
        widget.headerReady().then(function () { createHeaderButton(); });
        if (pendingRestoreSnapshot) {
          var snap = pendingRestoreSnapshot;
          pendingRestoreSnapshot = null;
          setTimeout(function () { applySnapshot(snap); }, 0);
        }
      });
    }

    return {
      init: init,
      enter: function (method, extra) { beginReplay(method || "random", extra || {}); },
      exit: function (save) { exitReplay(!!save); },
      isActive: function () { return !destroyed && S.active; },
      snapshot: captureSnapshot,
      suspendForRebuild: suspendForRebuild,
      restoreSnapshot: function (snapshot) { return applySnapshot(snapshot); }
    };
  }

  global.TVReplay = { create: createReplayModule };
})(typeof window !== "undefined" ? window : globalThis);
