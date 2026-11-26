/**
 * PineEditor —— 仿 TradingView 官网的 Pine 脚本编辑器（本地 Charting Library 版）
 *
 * 说明：官方 Charting Library 的 Pine 编译/编辑功能是禁用桩，因此本项目在页面层
 * 实现一套与官网交互一致的编辑器：底部绿色 Pine 按钮、右侧浮动面板、脚本下拉、
 * 添加到图表、脚本日志（编译错误/警告）、策略回测与买卖标记。
 * 指标通过 custom_indicators_getter 注册为 CustomIndicator 后经 createStudy 上图表；
 * 策略通过 PineRuntime.runBacktest 回测并把买卖点以 createShape 画在图表上。
 *
 * 依赖：static/pine_runtime.js（PineRuntime）
 * 页面契约：custom_indicators_getter 在 Widget 初始化时调用 PineEditor.libraryStudies(PineJS)
 *           预注册本地 Pine 指标；已注册脚本直接 createStudy，只有新/变更脚本才回退重建。
 */
(function (global) {
  "use strict";

  // Pine 源码、当前脚本和最近指标均由服务器持久化；浏览器本地存储不再作为 Pine 数据源。
  var NS_STYLE = "__pineNamespace";

  // ================================================================ 工具函数

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, html) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html !== undefined && html !== null) n.innerHTML = html;
    return n;
  }
  function esc(s) {
    return String(s === undefined || s === null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function pad2(x) { return String(x).padStart(2, "0"); }
  function fmtClock(ms) {
    var d = new Date(ms);
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }
  function fmtDate(ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
  }
  function uid() {
    return "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }
  function isNum(v) { return typeof v === "number" && isFinite(v); }

  // ================================================================ 模块状态

  var state = {
    widget: null,
    datafeed: null,
    apiBase: "",
    replay: null,
    chartEl: null,
    showToggle: true,
    built: false,
    open: false,
    collapsed: false,
    busy: false,
    current: null,       // {id, name, code, createdAt, updatedAt}
    dirty: false,
    compile: null,       // 最近一次编译结果
    compileTimer: null,
    lastErrorKey: null,  // 自动编译去重
    errLine: 0,           // 当前错误行（用于高亮定位）
    log: [],             // {type, time, text, line}
    backtest: null,      // 最近一次回测结果
    shapes: [],          // 编辑器创建的图形 id
    obs: null,
    boundWidget: null,
    scripts: [],
    scriptsLoaded: false,
    currentId: null,
    lastStudyId: null,
    lastStudyTitle: null,
    compileSeq: 0,
    serverWrite: Promise.resolve()
  };

  // ================================================================ 样式

  var CSS = [
    ".pe-toggle{position:fixed;right:12px;bottom:12px;z-index:90;display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 12px;border:0;border-radius:5px;background:#089981;color:#fff;font:600 13px/1 -apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.4);}",
    ".pe-toggle:hover{background:#068f7a;}",
    ".pe-toggle svg{display:block;}",
    ".pe-toggle.pe-above-replay{bottom:62px;}",
    ".pe-panel{position:fixed;top:40px;right:0;bottom:0;z-index:80;display:flex;flex-direction:column;width:min(480px,96vw);min-width:360px;background:#131722;border-left:1px solid #2a2e39;box-shadow:-8px 0 28px rgba(0,0,0,.45);color:#d1d4dc;font:13px/1.5 -apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;}",
    ".pe-titlebar{display:flex;align-items:center;justify-content:space-between;padding:6px 10px;background:#131722;border-bottom:1px solid #2a2e39;flex:none;font-size:13px;font-weight:600;color:#d1d4dc;}",
    ".pe-titlebar .pe-tb-title{font-weight:600;}",
    ".pe-titlebar .pe-tb-actions{display:flex;align-items:center;gap:2px;}",
    ".pe-lang{color:#787b86;font-variant-numeric:tabular-nums;white-space:nowrap;border:0;background:transparent;font:inherit;cursor:pointer;padding:1px 4px;border-radius:3px;}",
    ".pe-lang:hover{background:rgba(255,255,255,.07);color:#d1d4dc;}",
    ".pe-vlink{color:#2962ff;text-decoration:none;cursor:pointer;white-space:nowrap;font-size:11px;margin-left:8px;}",
    ".pe-vlink:hover{text-decoration:underline;}",
    ".pe-panel[hidden],.pe-collapsed[hidden],.pe-menu[hidden],.pe-mask[hidden],.pe-toast[hidden]{display:none!important;}",
    ".pe-header{display:flex;align-items:center;gap:8px;padding:8px 10px;background:#1e222d;border-bottom:1px solid #2a2e39;flex:none;}",
    ".pe-script-box{position:relative;flex:1;min-width:0;}",
    ".pe-script-btn{display:flex;align-items:center;gap:6px;width:100%;max-width:240px;padding:5px 8px;border:0;border-radius:4px;background:transparent;color:#d1d4dc;cursor:pointer;font:inherit;white-space:nowrap;}",
    ".pe-script-btn:hover{background:rgba(255,255,255,.06);}",
    ".pe-script-name{overflow:hidden;text-overflow:ellipsis;}",
    ".pe-caret{width:0;height:0;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid #9598a1;flex:none;}",
    ".pe-menu{position:absolute;top:32px;left:0;min-width:210px;max-height:320px;overflow:auto;background:#1e222d;border:1px solid #2a2e39;border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.5);padding:4px 0;z-index:120;}",
    ".pe-menu.pe-menu-right{left:auto;right:0;top:32px;min-width:170px;}",
    ".pe-menu-title{padding:6px 12px;font-size:11px;color:#787b86;text-transform:uppercase;letter-spacing:.4px;}",
    ".pe-menu button{display:block;width:100%;text-align:left;padding:7px 12px;color:#d1d4dc;background:transparent;border:0;cursor:pointer;font:inherit;font-size:12px;white-space:nowrap;}",
    ".pe-menu button:hover{background:rgba(255,255,255,.07);}",
    ".pe-menu button .pe-menu-date{float:right;color:#787b86;font-size:11px;margin-left:12px;}",
    ".pe-menu-sep{height:1px;background:#2a2e39;margin:4px 0;}",
    ".pe-actions{display:flex;align-items:center;gap:6px;flex:none;}",
    ".pe-btn{height:28px;padding:0 12px;border:1px solid #363a45;border-radius:4px;background:transparent;color:#d1d4dc;cursor:pointer;font:inherit;font-size:12px;white-space:nowrap;}",
    ".pe-btn:hover{background:rgba(255,255,255,.06);}",
    ".pe-btn.pe-add{background:#2962ff;border-color:#2962ff;color:#fff;font-weight:600;}",
    ".pe-btn.pe-add:hover{background:#1e53e5;}",
    ".pe-btn:disabled{opacity:.5;cursor:default;}",
    ".pe-more-box{position:relative;}",
    ".pe-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:4px;background:transparent;color:#d1d4dc;cursor:pointer;font-size:14px;padding:0;}",
    ".pe-icon-btn:hover{background:rgba(255,255,255,.08);}",
    ".pe-body{flex:1;min-height:0;position:relative;}",
    ".pe-code-wrap{position:absolute;inset:0;display:flex;}",
    ".pe-lines{flex:none;width:44px;overflow:hidden;padding:12px 8px 12px 10px;text-align:right;color:#4b5160;background:#181c26;border-right:1px solid #262b36;user-select:none;font:13px/1.65 'SF Mono',Consolas,'Courier New',monospace;white-space:pre;}",
    ".pe-code-area{position:relative;flex:1;min-width:0;overflow:hidden;}",
    ".pe-highlight,.pe-code{position:absolute;inset:0;margin:0;padding:12px 14px;font:13px/1.65 'SF Mono',Consolas,'Courier New',monospace;white-space:pre;overflow:auto;tab-size:2;}",
    ".pe-highlight{color:#d1d4dc;pointer-events:none;z-index:0;background:transparent;}",
    ".pe-line-mark{position:absolute;left:0;right:0;display:none;background:rgba(239,83,80,.18);border-left:3px solid #ef5350;pointer-events:none;z-index:0;}",
    ".pe-code{background:transparent;color:transparent;caret-color:#d1d4dc;border:0;outline:none;resize:none;z-index:1;-webkit-text-fill-color:transparent;}",
    ".pe-code::selection{background:rgba(41,98,255,.35);-webkit-text-fill-color:transparent;}",
    ".tk-kw{color:#2962ff;font-weight:600;}",
    ".tk-str{color:#26a69a;}",
    ".tk-num{color:#b2b5be;}",
    ".tk-cmt{color:#787b86;font-style:italic;}",
    ".tk-fn{color:#ff9800;}",
    ".tk-ns{color:#43a047;}",
    ".tk-const{color:#ef5350;}",
    ".pe-statusbar{display:flex;align-items:center;gap:12px;padding:6px 12px;background:#1e222d;border-top:1px solid #2a2e39;font-size:11px;color:#787b86;flex:none;white-space:nowrap;}",
    ".pe-ver{color:#787b86;}",
    ".pe-status{flex:1;overflow:hidden;text-overflow:ellipsis;}",
    ".pe-status.ok{color:#26a69a;}",
    ".pe-status.err{color:#ef5350;}",
    ".pe-status.warn{color:#ffb74d;}",
    ".pe-status.busy{color:#ffb74d;}",
    ".pe-status button{margin-left:8px;padding:1px 8px;border:1px solid #ef5350;border-radius:3px;background:transparent;color:#ef5350;cursor:pointer;font-size:11px;}",
    ".pe-pos{color:#787b86;font-variant-numeric:tabular-nums;}",
    ".pe-collapsed{position:fixed;right:0;bottom:0;z-index:80;display:flex;align-items:center;gap:8px;padding:0 12px;height:34px;background:#1e222d;border:1px solid #2a2e39;border-right:0;border-bottom:0;border-radius:6px 0 0 0;color:#d1d4dc;font-size:12px;cursor:pointer;}",
    ".pe-collapsed:hover{background:#2a2e39;}",
    ".pe-mask{position:fixed;inset:0;z-index:200;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;}",
    ".pe-modal{width:min(760px,92vw);max-height:80vh;display:flex;flex-direction:column;background:#1e222d;border:1px solid #363a45;border-radius:8px;box-shadow:0 12px 40px rgba(0,0,0,.6);}",
    ".pe-modal-head{display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid #2a2e39;font-weight:600;color:#d1d4dc;}",
    ".pe-tabs{display:flex;gap:2px;padding:6px 10px 0;border-bottom:1px solid #2a2e39;}",
    ".pe-tab{padding:7px 14px;border:0;background:transparent;color:#787b86;cursor:pointer;font:inherit;font-size:12px;border-bottom:2px solid transparent;}",
    ".pe-tab.active{color:#d1d4dc;border-bottom-color:#2962ff;}",
    ".pe-modal-body{overflow:auto;padding:12px 14px;min-height:220px;max-height:56vh;}",
    ".pe-log-line{padding:4px 0;font-size:12px;line-height:1.6;border-bottom:1px solid rgba(42,46,57,.6);white-space:pre-wrap;}",
    ".pe-log-line .pe-log-time{color:#787b86;margin-right:8px;}",
    ".pe-log-line.err{color:#ef5350;}",
    ".pe-log-line.active{background:rgba(41,98,255,.14);border-left:2px solid #2962ff;padding-left:6px;}",
    ".pe-log-line.warn{color:#ffb74d;}",
    ".pe-log-line.success{color:#26a69a;}",
    ".pe-log-line.info{color:#d1d4dc;}",
    ".pe-empty{color:#787b86;text-align:center;padding:36px 0;font-size:12px;}",
    ".pe-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:14px;}",
    ".pe-stat{background:#131722;border:1px solid #2a2e39;border-radius:6px;padding:10px 12px;}",
    ".pe-stat .k{color:#787b86;font-size:11px;margin-bottom:4px;}",
    ".pe-stat .v{font-size:16px;font-weight:600;color:#d1d4dc;}",
    ".pe-stat .v.up{color:#26a69a;}",
    ".pe-stat .v.down{color:#ef5350;}",
    ".pe-table{width:100%;border-collapse:collapse;font-size:12px;}",
    ".pe-table th,.pe-table td{padding:6px 8px;text-align:left;border-bottom:1px solid #2a2e39;white-space:nowrap;}",
    ".pe-table th{color:#787b86;font-weight:500;}",
    ".pe-table .up{color:#26a69a;}",
    ".pe-table .down{color:#ef5350;}",
    ".pe-hint{color:#787b86;font-size:11px;margin-top:10px;line-height:1.7;}",
    ".pe-name-box{width:min(380px,90vw);background:#1e222d;border:1px solid #363a45;border-radius:8px;padding:18px;box-shadow:0 12px 40px rgba(0,0,0,.6);}",
    ".pe-name-title{font-weight:600;margin-bottom:12px;color:#d1d4dc;}",
    ".pe-name-box input{width:100%;box-sizing:border-box;padding:8px 10px;background:#131722;border:1px solid #363a45;border-radius:4px;color:#d1d4dc;font:inherit;outline:none;}",
    ".pe-name-box input:focus{border-color:#2962ff;}",
    ".pe-name-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:14px;}",
    ".pe-name-actions button{padding:6px 14px;border:1px solid #363a45;border-radius:4px;background:transparent;color:#d1d4dc;cursor:pointer;font:inherit;font-size:12px;}",
    ".pe-name-actions button.primary{background:#2962ff;border-color:#2962ff;color:#fff;}",
    ".pe-confirm-box{width:min(420px,90vw);background:#1e222d;border:1px solid #363a45;border-radius:8px;padding:18px;box-shadow:0 12px 40px rgba(0,0,0,.6);color:#d1d4dc;}",
    ".pe-confirm-title{font-weight:600;margin-bottom:8px;}",
    ".pe-confirm-text{color:#9598a1;font-size:12px;margin-bottom:16px;line-height:1.6;}",
    ".pe-confirm-actions{display:flex;justify-content:flex-end;gap:8px;}",
    ".pe-confirm-actions button{padding:6px 14px;border:1px solid #363a45;border-radius:4px;background:transparent;color:#d1d4dc;cursor:pointer;font:inherit;font-size:12px;}",
    ".pe-confirm-actions button.danger{background:#ef5350;border-color:#ef5350;color:#fff;}",
    ".pe-toast{position:fixed;left:50%;bottom:56px;transform:translateX(-50%);z-index:300;padding:9px 16px;border-radius:5px;background:#2a2e39;color:#d1d4dc;font-size:12px;box-shadow:0 4px 16px rgba(0,0,0,.45);}",
    ".pe-toast.err{background:#4a1f23;color:#ff8a80;}",
    ".pe-toast.ok{background:#143c34;color:#80cbc4;}"
  ].join("");

  // ================================================================ 语法高亮

  var KEYWORDS = { var: 1, if: 1, else: 1, true: 1, false: 1, and: 1, or: 1, not: 1, for: 1, while: 1, break: 1, continue: 1, return: 1, import: 1, export: 1 };
  var NS_LIST = ["ta", "strategy", "math", "color", "input", "barstate", "syminfo", "shape", "location", "size", "display", "format", "line", "str", "request", "plot", "hline", "linestyle", "plotstyle"];
  var FUNCS = ["sma", "ema", "rma", "wma", "vwma", "swma", "rsi", "macd", "atr", "tr", "stdev", "dev", "variance", "roc", "percentrank", "rising", "falling", "cross", "crossover", "crossunder", "highest", "lowest", "highestbars", "lowestbars", "cum", "change", "momentum", "linreg", "sar", "alma", "stoch", "tsi", "median", "range", "sum", "correlation", "vwap", "plot", "plotshape", "plotchar", "plotarrow", "hline", "fill", "bgcolor", "barcolor", "alertcondition", "na", "nz", "fixnan", "tostring", "indicator", "strategy", "abs", "sqrt", "pow", "exp", "log", "log10", "sign", "floor", "ceil", "round", "sin", "cos", "tan", "atan", "max", "min"];

  function highlight(src) {
    src = String(src || "");
    var out = "";
    var i = 0, n = src.length;
    while (i < n) {
      var ch = src[i];
      if (ch === "/" && src[i + 1] === "/") {
        var e = src.indexOf("\n", i);
        if (e < 0) e = n;
        out += '<span class="tk-cmt">' + esc(src.slice(i, e)) + "</span>";
        i = e;
      } else if (ch === "/" && src[i + 1] === "*") {
        var e2 = src.indexOf("*/", i + 2);
        if (e2 < 0) e2 = n - 2;
        out += '<span class="tk-cmt">' + esc(src.slice(i, e2 + 2)) + "</span>";
        i = e2 + 2;
      } else if (ch === "'" || ch === "\"") {
        var q = ch, j = i + 1;
        while (j < n && src[j] !== q) {
          if (src[j] === "\\") j++;
          j++;
        }
        j = Math.min(j + 1, n);
        out += '<span class="tk-str">' + esc(src.slice(i, j)) + "</span>";
        i = j;
      } else if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] || ""))) {
        var m = /^(\d+(\.\d+)?|\.\d+)/.exec(src.slice(i));
        if (m) {
          out += '<span class="tk-num">' + esc(m[0]) + "</span>";
          i += m[0].length;
          continue;
        }
        out += esc(ch); i++;
      } else if (/[A-Za-z_]/.test(ch)) {
        var m2 = /^[A-Za-z_]\w*/.exec(src.slice(i));
        var word = m2[0];
        i += word.length;
        var cls = "";
        if (KEYWORDS[word]) cls = word === "true" || word === "false" ? "tk-const" : "tk-kw";
        else if (FUNCS.indexOf(word) >= 0) cls = "tk-fn";
        else if (NS_LIST.indexOf(word) >= 0) cls = "tk-ns";
        if (cls) out += '<span class="' + cls + '">' + esc(word) + "</span>";
        else out += esc(word);
      } else {
        out += esc(ch);
        i++;
      }
    }
    return out;
  }

  function highlightNow() {
    if (!els.highlight || !els.code) return;
    els.highlight.innerHTML = highlight(els.code.value) + "\n";
    els.highlight.scrollTop = els.code.scrollTop;
    els.highlight.scrollLeft = els.code.scrollLeft;
    renderLineNumbers();
    renderErrorMark();
  }

  // ================================================================ 行号 / 错误定位

  function lineHeightPx() {
    if (!els.code) return 21.45;
    var lh = parseFloat(getComputedStyle(els.code).lineHeight);
    return isFinite(lh) && lh > 0 ? lh : 21.45;
  }

  function renderLineNumbers() {
    if (!els.lines || !els.code) return;
    var n = els.code.value.split("\n").length;
    var h = "";
    for (var i = 1; i <= n; i++) h += i + "\n";
    els.lines.textContent = h;
    els.lines.scrollTop = els.code.scrollTop;
  }

  function renderErrorMark() {
    if (!els.lineMark || !els.code) return;
    var ln = state.errLine || 0;
    if (!ln || !state.open) {
      els.lineMark.style.display = "none";
      return;
    }
    var lh = lineHeightPx();
    var top = 12 + (ln - 1) * lh - els.code.scrollTop;
    els.lineMark.style.display = "block";
    els.lineMark.style.top = top + "px";
    els.lineMark.style.height = lh + "px";
  }

  function locateLine(ln) {
    if (!els.code || !ln || !isFinite(ln)) return false;
    ln = Math.max(1, Math.floor(ln));
    var lines = els.code.value.split("\n");
    var pos = 0;
    for (var i = 0; i < ln - 1 && i < lines.length; i++) pos += lines[i].length + 1;
    state.errLine = ln;
    var lh = lineHeightPx();
    var lineTop = 12 + (ln - 1) * lh;
    var viewH = els.code.clientHeight || 200;
    els.code.focus();
    els.code.setSelectionRange(pos, pos);
    els.code.scrollTop = Math.max(0, lineTop - viewH / 2 + lh);
    els.highlight.scrollTop = els.code.scrollTop;
    els.highlight.scrollLeft = els.code.scrollLeft;
    if (els.lines) els.lines.scrollTop = els.code.scrollTop;
    renderErrorMark();
    updatePos();
    return true;
  }

  // ================================================================ 脚本存储

  function pineApiBase() {
    return String(state.apiBase || global.__apiBase || (global.location && global.location.origin) || "").replace(/\/+$/, "");
  }

  function pineFetch(path, options) {
    options = options || {};
    options.headers = Object.assign({ "Accept": "application/json" }, options.headers || {});
    return fetch(pineApiBase() + path, options).then(function (resp) {
      return resp.json().catch(function () { return {}; }).then(function (data) {
        if (!resp.ok || !data || data.s !== "ok") {
          throw new Error((data && data.errmsg) || ("HTTP " + resp.status));
        }
        return data;
      });
    });
  }

  function migrateLegacyBrowserScripts(data) {
    // 升级到服务器存储时仅执行一次：若服务器仍只有 seed 脚本，而旧浏览器保存过
    // 自定义脚本，则先上传服务器；成功后才删除旧 Pine localStorage 键。
    try {
      var serverScripts = Array.isArray(data.scripts) ? data.scripts : [];
      var serverHasCustom = serverScripts.some(function (s) { return s && String(s.id || "").indexOf("seed") !== 0; });
      if (serverHasCustom) return Promise.resolve(data);
      var raw = localStorage.getItem("tv_pine_scripts_v1");
      if (!raw) return Promise.resolve(data);
      var legacy = JSON.parse(raw);
      if (!Array.isArray(legacy) || !legacy.length) return Promise.resolve(data);
      var legacyHasCustom = legacy.some(function (s) { return s && String(s.id || "").indexOf("seed") !== 0; });
      if (!legacyHasCustom) return Promise.resolve(data);
      var currentId = localStorage.getItem("tv_pine_current_v1") || (legacy[0] && legacy[0].id) || null;
      return pineFetch("/api/pine/scripts", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scripts: legacy, current_id: currentId })
      }).then(function (saved) {
        var lastId = null, lastTitle = null;
        try {
          var lastRaw = localStorage.getItem("tv_pine_last_study_v1");
          var last = lastRaw ? JSON.parse(lastRaw) : null;
          var compiled = last && last.compiled;
          if (compiled) {
            lastTitle = compiled.title || null;
            var src = String(compiled.src || "");
            var match = src ? legacy.find(function (sc) { return String(sc && sc.code || "") === src; }) : null;
            lastId = match && match.id || null;
          }
        } catch (e0) { /* ignore legacy last-study parse */ }
        var finish = function (result) {
          try {
            localStorage.removeItem("tv_pine_scripts_v1");
            localStorage.removeItem("tv_pine_current_v1");
            localStorage.removeItem("tv_pine_last_study_v1");
          } catch (e1) { /* ignore cleanup */ }
          return result;
        };
        if (lastId) {
          return pineFetch("/api/pine/state", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ last_study_id: lastId, last_study_title: lastTitle })
          }).then(function () {
            saved.last_study_id = lastId;
            saved.last_study_title = lastTitle;
            return finish(saved);
          }, function () { return finish(saved); });
        }
        return finish(saved);
      });
    } catch (e) {
      return Promise.resolve(data);
    }
  }

  function hydrateScripts() {
    return pineFetch("/api/pine/scripts").then(migrateLegacyBrowserScripts).then(function (data) {
      state.scripts = Array.isArray(data.scripts) ? data.scripts : [];
      state.currentId = data.current_id || (state.scripts[0] && state.scripts[0].id) || null;
      state.lastStudyId = data.last_study_id || null;
      state.lastStudyTitle = data.last_study_title || null;
      global.__pineLastStudyTitle = state.lastStudyTitle;
      state.scriptsLoaded = true;
      return state.scripts;
    });
  }

  function loadScripts() { return state.scripts || []; }

  function saveScripts(arr) {
    state.scripts = Array.isArray(arr) ? arr : [];
    var body = JSON.stringify({ scripts: state.scripts, current_id: state.currentId || null });
    state.serverWrite = Promise.resolve(state.serverWrite).catch(function () { /* keep queue alive */ }).then(function () {
      return pineFetch("/api/pine/scripts", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: body
      });
    }).then(function (data) {
      state.scripts = Array.isArray(data.scripts) ? data.scripts : state.scripts;
      state.currentId = data.current_id || state.currentId;
      return data;
    });
    return state.serverWrite;
  }

  function rememberCurrent(id) {
    state.currentId = id || null;
    state.serverWrite = Promise.resolve(state.serverWrite).catch(function () {}).then(function () {
      return pineFetch("/api/pine/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current_id: state.currentId })
      });
    });
    return state.serverWrite;
  }

  function lastCurrentId() { return state.currentId || ""; }

  function setLastStudyServer(scriptId, title) {
    state.lastStudyId = scriptId || null;
    state.lastStudyTitle = title || null;
    global.__pineLastStudyTitle = state.lastStudyTitle;
    state.serverWrite = Promise.resolve(state.serverWrite).catch(function () {}).then(function () {
      return pineFetch("/api/pine/state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ last_study_id: state.lastStudyId, last_study_title: state.lastStudyTitle })
      });
    });
    return state.serverWrite;
  }

  function getScripts() { return loadScripts(); }

  function persistCurrent() {
    var arr = getScripts().slice();
    if (!state.current || !state.current.id) return Promise.resolve();
    if (els && els.code) state.current.code = els.code.value;
    var now = Date.now();
    var found = false;
    for (var i = 0; i < arr.length; i++) {
      if (arr[i].id === state.current.id) {
        arr[i] = {
          id: state.current.id,
          name: state.current.name,
          code: state.current.code,
          createdAt: state.current.createdAt || now,
          updatedAt: now
        };
        found = true;
        break;
      }
    }
    if (!found) {
      state.current.createdAt = state.current.createdAt || now;
      arr.unshift({
        id: state.current.id, name: state.current.name, code: state.current.code,
        createdAt: state.current.createdAt, updatedAt: now
      });
    }
    state.current.updatedAt = now;
    state.currentId = state.current.id;
    state.dirty = false;
    return saveScripts(arr);
  }

  function scriptMenuHtml() {
    var arr = getScripts().slice().sort(function (a, b) { return b.updatedAt - a.updatedAt; });
    var h = '<div class="pe-menu-title">最近用过</div>';
    arr.forEach(function (s) {
      var d = new Date(s.updatedAt);
      h += '<button data-id="' + esc(s.id) + '">' + esc(s.name) +
        '<span class="pe-menu-date">' + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + "</span></button>";
    });
    h += '<div class="pe-menu-sep"></div>';
    h += '<button data-act="new">新建脚本</button>';
    return h;
  }

  function syncScriptMenu() {
    if (!els.scriptMenu) return;
    els.scriptMenu.innerHTML = scriptMenuHtml();
    els.scriptName.textContent = state.current ? state.current.name + (state.dirty ? " *" : "") : "未命名脚本";
  }

  // ================================================================ 状态栏 / 日志

  function setStatus(text, cls) {
    if (!els.status) return;
    els.status.textContent = text;
    els.status.className = "pe-status" + (cls ? " " + cls : "");
    if (cls === "err" && text.indexOf("错误") >= 0 && !els.status.querySelector("button")) {
      var btn = el("button", null, "查看");
      btn.addEventListener("click", function () { showLogs("logs"); });
      els.status.appendChild(btn);
    }
  }

  function pushLog(type, text, line) {
    state.log.push({ type: type, time: Date.now(), text: text, line: line || 0 });
    if (state.log.length > 400) state.log.splice(0, state.log.length - 400);
  }

  function updatePos() {
    if (!els.code) return;
    var v = els.code.value;
    var caret = els.code.selectionStart || 0;
    var line = 1, col = 1;
    for (var i = 0; i < caret; i++) {
      if (v[i] === "\n") { line++; col = 1; } else col++;
    }
    if (els.posBtn) els.posBtn.textContent = "线形图 " + line + ", Col " + col;
    else if (els.pos) els.pos.textContent = line + ":" + col;
  }

  function fmtErr(e) {
    var msg = (e && e.message !== undefined && e.message !== null) ? String(e.message) : String(e);
    var line = (e && e.line) ? e.line : 0;
    var col = (e && e.col) ? e.col : 0;
    var loc = line ? "line " + line + (col ? ":" + col : "") + " — " : "";
    return { msg: msg, loc: loc, line: line };
  }

  function applyCompileResult(r, silent) {
    state.compile = r;
    if (!r || !r.ok) {
      var err = (r && r.error) || { message: "服务器编译失败", line: 0, col: 0 };
      var key = (err.line || 0) + ":" + (err.col || 0) + ":" + err.message;
      var isNew = !silent || key !== state.lastErrorKey;
      if (isNew) {
        pushLog("error", "错误: line " + (err.line || 0) + (err.col ? ":" + err.col : "") + " — " + err.message, err.line);
        state.lastErrorKey = key;
      }
      setStatus("错误: line " + (err.line || 0) + " — " + err.message, "err");
      state.errLine = err.line || 0;
      renderErrorMark();
      if (err.line && (!silent || (isNew && document.activeElement !== els.code))) locateLine(err.line);
      return r;
    }
    state.lastErrorKey = null;
    state.errLine = 0;
    renderErrorMark();
    var warn = (r.warnings && r.warnings.length) || 0;
    if (!silent) {
      pushLog(warn ? "warn" : "success", (r.isStrategy ? "策略" : "指标") + "「" + r.title + "」服务器编译成功" + (warn ? "（" + warn + " 条警告）" : ""));
      (r.warnings || []).forEach(function (w) { pushLog("warn", "警告: " + w); });
    }
    setStatus("服务器编译成功" + (warn ? " · " + warn + " 条警告" : ""), warn ? "warn" : "ok");
    return r;
  }

  function compileSource(opts) {
    var silent = !!(opts && opts.silent);
    var src = els && els.code ? els.code.value : "";
    var seq = ++state.compileSeq;
    if (!silent) setStatus("服务器编译中…", "busy");
    return pineFetch("/api/pine/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: src })
    }).then(function (data) {
      var r = data.compiled || { ok: false, error: { message: "服务器未返回编译结果", line: 0, col: 0 } };
      if (seq !== state.compileSeq && silent) return r;
      return applyCompileResult(r, silent);
    }).catch(function (err) {
      var r = { ok: false, error: { message: "服务器编译不可用：" + (err && err.message ? err.message : String(err)), line: 0, col: 0 } };
      if (seq === state.compileSeq || !silent) applyCompileResult(r, silent);
      return r;
    });
  }

  function scheduleCompile() {
    if (state.compileTimer) clearTimeout(state.compileTimer);
    state.compileTimer = setTimeout(function () {
      state.compileTimer = null;
      compileSource({ silent: true });
    }, 650);
  }

  // ================================================================ 面板开关

  function openPanel() {
    state.open = true;
    global.__pineOpen = true;
    if (els.panel) els.panel.hidden = false;
    if (els.collapsed) els.collapsed.hidden = true;
    renderErrorMark();
    if (els.code) { try { els.code.focus(); } catch (e) { /* ignore */ } }
  }

  function closePanel() {
    state.open = false;
    global.__pineOpen = false;
    if (els.panel) els.panel.hidden = true;
    renderErrorMark();
    hideMenus();
  }

  function togglePanel() {
    if (state.open) closePanel(); else openPanel();
  }

  function collapsePanel() {
    state.collapsed = true;
    if (els.panel) els.panel.hidden = true;
    if (els.collapsed) els.collapsed.hidden = false;
  }

  function restorePanel() {
    state.collapsed = false;
    openPanel();
  }

  function hideMenus() {
    if (els.scriptMenu) els.scriptMenu.hidden = true;
    if (els.moreMenu) els.moreMenu.hidden = true;
  }

  // ================================================================ 对话框（日志 / 命名 / 确认 / 提示）

  function showLogs(tab) {
    if (!els.mask) return;
    els.mask.hidden = false;
    var target = tab || "logs";
    setTab(target);
    renderLogs();
    renderBacktest();
  }

  function setTab(tab) {
    els.tabLogs.classList.toggle("active", tab === "logs");
    els.tabBacktest.classList.toggle("active", tab === "backtest");
    els.pageLogs.hidden = tab !== "logs";
    els.pageBacktest.hidden = tab !== "backtest";
  }

  function hideMask() {
    if (els.mask) els.mask.hidden = true;
    if (els.nameMask) els.nameMask.hidden = true;
    if (els.confirmMask) els.confirmMask.hidden = true;
  }

  function renderLogs() {
    if (!els.pageLogs) return;
    if (!state.log.length) {
      els.pageLogs.innerHTML = '<div class="pe-empty">暂无日志。编译脚本或点击「添加到图表」后会在此显示结果。</div>';
      return;
    }
    var h = "";
    for (var i = state.log.length - 1; i >= 0; i--) {
      var e2 = state.log[i];
      h += '<div class="pe-log-line ' + esc(e2.type) + '"' + (e2.line ? ' data-line="' + e2.line + '"' : "") + '><span class="pe-log-time">' + fmtClock(e2.time) + "</span>" + esc(e2.text) + "</div>";
    }
    els.pageLogs.innerHTML = h;
  }

  function renderBacktest() {
    if (!els.pageBacktest) return;
    var bt = state.backtest;
    if (!bt) {
      els.pageBacktest.innerHTML = '<div class="pe-empty">暂无回测结果。编写 strategy() 策略后点击「添加到图表」即可运行回测。</div>';
      return;
    }
    var st = bt.stats || {};
    var f2 = function (v, d) { return isNum(v) ? (v >= 0 ? "+" : "") + Number(v).toFixed(d === undefined ? 2 : d) : "--"; };
    var f3 = function (v) { return isNum(v) ? Number(v).toFixed(2) : "--"; };
    var money = function (v) { return isNum(v) ? Number(v).toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "--"; };
    var stat = function (k, v, cls) {
      return '<div class="pe-stat"><div class="k">' + k + '</div><div class="v' + (cls ? " " + cls : "") + '">' + v + "</div></div>";
    };
    var h = '<div class="pe-stats">';
    h += stat("初始资金", money(st.initialCapital));
    h += stat("期末权益", money(st.finalEquity));
    h += stat("净利润", money(st.netProfit), st.netProfit >= 0 ? "up" : "down");
    h += stat("收益率", f2(st.returnPct) + "%", st.returnPct >= 0 ? "up" : "down");
    h += stat("交易次数", st.tradeCount);
    h += stat("胜率", f3(st.winRate) + "%");
    h += stat("盈亏比", st.profitFactor === Infinity ? "∞" : f3(st.profitFactor));
    h += stat("最大回撤", money(st.maxDrawdown) + "（" + f3(st.maxDrawdownPct) + "%）");
    h += "</div>";
    if (bt.trades && bt.trades.length) {
      h += '<table class="pe-table"><thead><tr><th>#</th><th>时间 (UTC)</th><th>方向</th><th>数量</th><th>入场价</th><th>出场价</th><th>净盈亏</th><th>原因</th></tr></thead><tbody>';
      bt.trades.forEach(function (t, idx) {
        h += "<tr>" +
          "<td>" + (idx + 1) + "</td>" +
          "<td>" + fmtDate(t.entryTime) + "</td>" +
          "<td class='" + (t.side > 0 ? "up" : "down") + "'>" + (t.side > 0 ? "做多" : "做空") + "</td>" +
          "<td>" + t.qty + "</td>" +
          "<td>" + f3(t.entryPrice) + "</td>" +
          "<td>" + f3(t.exitPrice) + "</td>" +
          "<td class='" + (t.netPnl >= 0 ? "up" : "down") + "'>" + f2(t.netPnl) + "</td>" +
          "<td>" + esc(t.reason || "策略平仓") + "</td>" +
          "</tr>";
      });
      h += "</tbody></table>";
    } else {
      h += '<div class="pe-empty">该策略在回测区间内没有产生任何交易。</div>';
    }
    h += '<div class="pe-hint">回测基于当前品种在所选周期上的全部历史 K 线（价格成交按 K 线内高低点触发计算）。' +
      (bt.warnings && bt.warnings.length ? " 警告：" + esc(bt.warnings.join("；")) : "") + "</div>";
    els.pageBacktest.innerHTML = h;
  }

  function askName(title, def, onOk) {
    els.nameTitle.textContent = title;
    els.nameInput.value = def || "";
    els.nameMask.hidden = false;
    els.nameOk.onclick = function () {
      var v = els.nameInput.value.trim();
      if (!v) { els.nameInput.focus(); return; }
      els.nameMask.hidden = true;
      onOk(v);
    };
    els.nameCancel.onclick = function () { els.nameMask.hidden = true; };
    setTimeout(function () { els.nameInput.focus(); els.nameInput.select(); }, 0);
  }

  function askConfirm(title, text, okText, onOk) {
    els.confirmTitle.textContent = title;
    els.confirmText.textContent = text;
    els.confirmOk.textContent = okText || "确认";
    els.confirmMask.hidden = false;
    els.confirmOk.onclick = function () { els.confirmMask.hidden = true; onOk(); };
    els.confirmCancel.onclick = function () { els.confirmMask.hidden = true; };
  }

  function toast(text, cls) {
    if (!els.toast) return;
    els.toast.textContent = text;
    els.toast.className = "pe-toast" + (cls ? " " + cls : "");
    els.toast.hidden = false;
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () { els.toast.hidden = true; }, 2600);
  }

  // ================================================================ 脚本操作

  function ensureCurrent() {
    if (state.current) return;
    var arr = loadScripts();
    var lastId = lastCurrentId();
    var cur = null;
    if (lastId) {
      for (var i = 0; i < arr.length; i++) {
        if (arr[i].id === lastId) { cur = arr[i]; break; }
      }
    }
    state.current = cur || arr[0] || { id: uid(), name: "未命名脚本", code: "", createdAt: Date.now(), updatedAt: Date.now() };
    state.dirty = false;
    els.code.value = state.current.code;
    rememberCurrent(state.current.id);
  }

  function newScript() {
    askName("新建脚本", "", function (name) {
      var code = [
        "//@version=5",
        "indicator(\"" + name.replace(/"/g, "'") + "\", shorttitle=\"New\", overlay=true)",
        "",
        "plot(close, \"收盘价\", color=color.new(color.blue, 0))"
      ].join("\n");
      state.current = { id: uid(), name: name, code: code, createdAt: Date.now(), updatedAt: Date.now() };
      state.dirty = false;
      state.compile = null;
      els.code.value = code;
      highlightNow();
      updatePos();
      syncScriptMenu();
      setStatus("新建脚本「" + name + "」", "ok");
      rememberCurrent(state.current.id);
      persistCurrent();
    });
  }

  function loadScript(id) {
    var arr = getScripts();
    var found = null;
    for (var i = 0; i < arr.length; i++) if (arr[i].id === id) { found = arr[i]; break; }
    if (!found) return;
    var apply = function () {
      state.current = {
        id: found.id, name: found.name, code: found.code,
        createdAt: found.createdAt, updatedAt: found.updatedAt
      };
      state.dirty = false;
      state.compile = null;
      els.code.value = found.code;
      highlightNow();
      updatePos();
      syncScriptMenu();
      rememberCurrent(found.id);
      compileSource({ silent: true });
    };
    if (state.dirty) {
      askConfirm("放弃未保存的更改？", "当前脚本有未保存的修改，切换后将丢失。", "放弃修改", apply);
    } else apply();
  }

  function duplicateCurrent() {
    var base = state.current ? state.current.name : "未命名脚本";
    askName("复制脚本", base + " 副本", function (name) {
      var code = state.current ? state.current.code : els.code.value;
      var sc = { id: uid(), name: name, code: code, createdAt: Date.now(), updatedAt: Date.now() };
      var arr = getScripts();
      arr.unshift(sc);
      saveScripts(arr);
      state.current = sc;
      state.dirty = false;
      syncScriptMenu();
      rememberCurrent(sc.id);
      toast("已复制脚本「" + name + "」", "ok");
    });
  }

  function deleteCurrent() {
    if (!state.current || !state.current.id) return;
    var sc = state.current;
    askConfirm("删除脚本？", "将删除「" + sc.name + "」，此操作不可撤销。", "删除", function () {
      var arr = getScripts().filter(function (s) { return s.id !== sc.id; });
      saveScripts(arr);
      var next = arr[0] || null;
      if (next) {
        state.current = { id: next.id, name: next.name, code: next.code, createdAt: next.createdAt, updatedAt: next.updatedAt };
        els.code.value = next.code;
      } else {
        state.current = { id: uid(), name: "未命名脚本", code: "", createdAt: Date.now(), updatedAt: Date.now() };
        els.code.value = "";
      }
      rememberCurrent(state.current.id);
      state.dirty = false;
      state.compile = null;
      highlightNow();
      updatePos();
      syncScriptMenu();
      compileSource({ silent: true });
      toast("已删除", "ok");
    });
  }

  function saveCurrent() {
    if (!state.current) ensureCurrent();
    if (!state.current.id || state.current.id.indexOf("seed") === 0) {
      // 内置示例另存为新脚本
      var base = state.current ? state.current.name : "我的脚本";
      askName("保存脚本", base, function (name) {
        state.current.id = uid();
        state.current.name = name;
        persistCurrent();
        syncScriptMenu();
        rememberCurrent(state.current.id);
        compileSource({ silent: false });
        toast("已保存脚本「" + name + "」", "ok");
      });
      return;
    }
    persistCurrent();
    syncScriptMenu();
    compileSource({ silent: false });
    toast("已保存脚本「" + state.current.name + "」", "ok");
  }

  // ================================================================ 添加到图表

  function addToChart() {
    if (state.busy) {
      toast("正在处理，请稍候…");
      return;
    }
    if (!state.widget) {
      toast("图表尚未就绪");
      return;
    }
    Promise.resolve(persistCurrent()).catch(function (err) {
      throw new Error("保存脚本失败：" + (err && err.message ? err.message : err));
    }).then(function () {
      return compileSource({ silent: false });
    }).then(function (r) {
      if (!r || !r.ok) {
        showLogs("logs");
        return;
      }
      if (r.isStrategy) runStrategy(r);
      else addIndicatorStudy(r);
    }).catch(function (err) {
      state.busy = false;
      setStatus(err.message || String(err), "err");
      toast(err.message || String(err), "err");
    });
  }

  function addIndicatorStudy(compiled) {
    state.busy = true;
    setStatus("正在添加指标「" + compiled.title + "」…", "busy");
    var pending = { compiled: compiled, consumed: false, t: Date.now() };
    // 最近 Pine 指标由服务器持久化，换设备/浏览器仍可恢复。
    setLastStudyServer(state.current && state.current.id, compiled.title).catch(function () { /* 不阻止本次添加 */ });

    // 优先在当前 Widget 内直接 createStudy：页面初始化时会预注册本地已保存的 Pine 指标，
    // 因此绝大多数“回放中添加 Pine”无需重建 TradingView Widget，也不会闪烁/退出回放。
    // 只有本次代码版本尚未注册（例如刚新建脚本或修改了指标结构）时才回退到无刷新重建。
    global.__pineOpen = state.open;
    if (global.__chartApp && typeof global.__chartApp.addPineStudy === "function") {
      global.__chartApp.addPineStudy(pending);
      return;
    }
    if (global.__chartApp && typeof global.__chartApp.rebuild === "function") {
      global.__chartApp.rebuild(pending);
      return;
    }

    state.busy = false;
    setStatus("添加失败：图表指标接口不可用", "err");
    toast("添加失败：图表尚未支持动态指标", "err");
  }

  function notifyStudyAdded(err, title, silent) {
    state.busy = false;
    if (err) {
      var fe = fmtErr(err);
      setStatus("添加指标失败" + (fe.line ? " · line " + fe.line : ""), "err");
      pushLog("error", "添加指标失败: " + fe.loc + fe.msg, fe.line);
      showLogs("logs");
      toast("添加指标失败", "err");
      return;
    }
    title = title || (state.compile && state.compile.title) || "";
    if (!silent) {
      pushLog("success", "「" + title + "」已添加到图表");
      toast("已添加到图表", "ok");
    }
    setStatus("已添加「" + title + "」", "ok");
  }

  function runStrategy(compiled) {
    if (!state.widget) return;
    var chart = state.widget.chart();
    var symbol = (chart && chart.symbol ? chart.symbol() : null) || "MOOMOO:US.QQQ";
    var resolution = (chart && chart.resolution ? chart.resolution() : null) || "1D";
    state.busy = true;
    setStatus("正在运行策略回测…", "busy");
    fetchHistory(symbol, resolution).then(function (bars) {
      if (!bars || !bars.length) throw new Error("没有取到历史 K 线数据");
      var strat = compiled.strategy || {};
      var opts = {
        initialCapital: isNum(strat.initialCapital) ? strat.initialCapital : 10000,
        commissionValue: isNum(strat.commissionValue) ? strat.commissionValue : 0,
        commissionType: String(strat.commissionType || "strategy.commission.percent").indexOf("fixed") >= 0 ? "fixed" : "percent",
        processOrdersOnClose: !!strat.processOrdersOnClose,
        defaultQtyValue: isNum(strat.defaultQtyValue) ? strat.defaultQtyValue : 1,
        pyramiding: isNum(strat.pyramiding) ? strat.pyramiding : 0
      };
      var result = global.PineRuntime.runBacktest(compiled, bars, {}, opts);
      state.backtest = result;
      clearShapes();
      renderMarkers(result);
      state.busy = false;
      var st = result.stats || {};
      pushLog("success", "回测完成：「" + compiled.title + "」共 " + st.tradeCount + " 笔交易，收益率 " + (isNum(st.returnPct) ? st.returnPct.toFixed(2) : "--") + "%");
      setStatus("回测完成 · " + st.tradeCount + " 笔 · 收益率 " + (isNum(st.returnPct) ? st.returnPct.toFixed(2) : "--") + "%", "ok");
      showLogs("backtest");
    }).catch(function (e) {
      state.busy = false;
      var fe = fmtErr(e);
      setStatus("回测失败" + (fe.line ? " · line " + fe.line : ""), "err");
      pushLog("error", "回测失败: " + fe.loc + fe.msg, fe.line);
      showLogs("logs");
      toast("回测失败", "err");
    });
  }

  function fetchHistory(symbol, resolution) {
    var days = {
      "1": 45, "5": 180, "15": 365, "30": 540, "60": 1095, "240": 2190,
      "1D": 3650, "D": 3650, "1W": 3650, "W": 3650, "1M": 10950, "M": 10950
    };
    var d = isNum(days[resolution]) ? days[resolution] : 3650;
    var end = new Date();
    var start = new Date(end.getTime() - d * 86400000);
    var ext = (state.datafeed && typeof state.datafeed.isExtendedTime === "function" && state.datafeed.isExtendedTime()) ? 1 : 0;
    var q = new URLSearchParams({
      symbol: symbol,
      resolution: resolution,
      from: Math.floor(start.getTime() / 1000),
      to: Math.floor(end.getTime() / 1000),
      extended_time: ext
    });
    return fetch(state.apiBase + "/api/history?" + q.toString(), { headers: { "Accept": "application/json" } })
      .then(function (resp) {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.json();
      })
      .then(function (data) {
        if (!data || data.s !== "ok" || !data.t) {
          throw new Error((data && data.errmsg) ? data.errmsg : "后端返回异常");
        }
        var bars = [];
        for (var i = 0; i < data.t.length; i++) {
          bars.push({
            time: data.t[i],
            open: data.o[i], high: data.h[i], low: data.l[i], close: data.c[i], volume: data.v[i]
          });
        }
        bars.sort(function (a, b) { return a.time - b.time; });
        return bars;
      });
  }

  // ---------------- 策略/形状标记渲染 ----------------

  var SHAPE_MAP = {
    "shape.triangleup": "arrow_up", "triangleup": "arrow_up", "labelup": "arrow_up",
    "shape.triangledown": "arrow_down", "triangledown": "arrow_down", "labeldown": "arrow_down",
    "shape.arrowup": "arrow_up", "arrowup": "arrow_up",
    "shape.arrowdown": "arrow_down", "arrowdown": "arrow_down",
    "shape.xcross": "xcross", "xcross": "xcross",
    "shape.circle": "circle", "circle": "circle",
    "shape.square": "square", "square": "square",
    "shape.diamond": "diamond", "diamond": "diamond",
    "shape.cross": "arrow_up", "cross": "arrow_up",
    "shape.flag": "flag", "flag": "flag"
  };

  function createChartShape(timeSec, price, shape, text, color) {
    if (!state.widget) return;
    try {
      var chart = state.widget.chart();
      if (!chart || typeof chart.createShape !== "function") return;
      var opts = {
        shape: shape,
        text: text || "",
        disableSelection: true,
        disableSave: true,
        disableUndo: true,
        zOrder: "top"
      };
      if (color) opts.overrides = { color: color, textcolor: color };
      chart.createShape({ time: timeSec, price: price }, opts).then(function (id) {
        if (id) state.shapes.push(id);
      }).catch(function () { /* 忽略单个图形失败 */ });
    } catch (e) { /* ignore */ }
  }

  function renderMarkers(result) {
    var bars = result.bars || [];
    var markers = result.markers || [];
    markers.forEach(function (m) {
      var bar = bars[m.i];
      if (!bar) return;
      var range = Math.max((bar.high - bar.low) || 0, (bar.close || 0) * 0.0008, 0.001);
      var timeSec = Math.floor(bar.time / 1000);
      if (m.kind === "entry") {
        var isLong = m.side > 0;
        var shape = isLong ? "arrow_up" : "arrow_down";
        var color = isLong ? "#26a69a" : "#ef5350";
        var text = isLong ? "做多" : "做空";
        var price = isLong ? bar.low - range * 0.8 : bar.high + range * 0.8;
        createChartShape(timeSec, price, shape, text, color);
      } else if (m.kind === "exit") {
        var wasLong = m.side > 0;
        var shape2 = wasLong ? "arrow_down" : "arrow_up";
        var price2 = wasLong ? bar.high + range * 0.8 : bar.low - range * 0.8;
        createChartShape(timeSec, price2, shape2, (wasLong ? "平多" : "平空") + (m.reason ? " · " + m.reason : ""), "#787b86");
      } else {
        var s = SHAPE_MAP[m.style] || "arrow_up";
        var loc = String(m.location || "");
        var below = loc.indexOf("below") >= 0;
        var above = loc.indexOf("above") >= 0;
        var pr = below ? bar.low - range * 1.2 : above ? bar.high + range * 1.2 : bar.close;
        createChartShape(timeSec, pr, s, m.text || "", m.color || "#2962ff");
      }
    });
  }

  function clearShapes() {
    if (!state.widget || !state.shapes.length) return;
    try {
      var chart = state.widget.chart();
      state.shapes.forEach(function (id) {
        try { chart.removeEntity(id); } catch (e) { /* ignore */ }
      });
    } catch (e) { /* ignore */ }
    state.shapes = [];
  }

  function removeFromChart() {
    if (!state.widget) { toast("图表尚未就绪"); return; }
    try {
      var chart = state.widget.chart();
      var name = (state.compile && state.compile.title) || (state.current && state.current.name) || null;
      var removed = 0;
      if (name && typeof chart.getAllStudies === "function") {
        chart.getAllStudies().forEach(function (st) {
          if (st.name === name) {
            try {
              // v31+ 使用 removeEntity 移除研究；老版本回退 removeStudy
              if (typeof chart.removeEntity === "function") chart.removeEntity(st.id);
              else if (typeof chart.removeStudy === "function") chart.removeStudy(st.id);
              removed++;
            } catch (e) { /* ignore */ }
          }
        });
      }
      clearShapes();
      setLastStudyServer(null, null).catch(function () { /* ignore */ });
      toast(removed ? "已从图表移除 " + removed + " 个" : "图表上没有该脚本（已清除买卖标记）", "ok");
    } catch (e) {
      toast("移除失败：" + (e.message || e), "err");
    }
  }

  // ================================================================ 回放条位置联动

  function updateTogglePos() {
    if (!els.toggle || !state.chartEl) return;
    var bar = state.chartEl.querySelector(".tv-replay-bar");
    els.toggle.classList.toggle("pe-above-replay", !!(bar && !bar.hidden));
  }

  function watchReplayBar() {
    if (!state.chartEl) return;
    if (state.obs) { try { state.obs.disconnect(); } catch (e) { /* ignore */ } }
    var obs = new MutationObserver(function () { updateTogglePos(); });
    obs.observe(state.chartEl, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
    state.obs = obs;
    updateTogglePos();
  }

  // ================================================================ DOM 构建

  var els = {};

  function buildDOM() {
    if (els.styleEl) return;
    els.styleEl = el("style", null, CSS);
    document.head.appendChild(els.styleEl);

    var leafIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"/><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"/></svg>';

    if (state.showToggle) {
      els.toggle = el("button", "pe-toggle", leafIcon + "<span>Pine</span>");
      els.toggle.title = "打开 Pine 编辑器";
      els.toggle.addEventListener("click", togglePanel);
      document.body.appendChild(els.toggle);
    } else {
      els.toggle = null;
    }

    // ---- 主面板 ----
    els.panel = el("div", "pe-panel");
    els.panel.hidden = true;

    // 行1：面板标题（对齐官网 Pine 编辑器：标题 + 折叠/关闭）
    els.titlebar = el("div", "pe-titlebar");
    els.titlebar.appendChild(el("span", "pe-tb-title", "Pine编辑器"));
    els.tbActions = el("div", "pe-tb-actions");
    els.collapseBtn = el("button", "pe-icon-btn", "▁");
    els.collapseBtn.title = "折叠编辑器";
    els.closeBtn = el("button", "pe-icon-btn", "×");
    els.closeBtn.title = "关闭编辑器";
    els.tbActions.appendChild(els.collapseBtn);
    els.tbActions.appendChild(els.closeBtn);
    els.titlebar.appendChild(els.tbActions);

    // 行2：工具条（脚本下拉 + 添加到图表 + 保存 + 发表脚本 + 更多）
    els.header = el("div", "pe-header");
    els.scriptBox = el("div", "pe-script-box");
    els.scriptBtn = el("button", "pe-script-btn", '<span class="pe-script-name">脚本</span><span class="pe-caret"></span>');
    els.scriptName = els.scriptBtn.querySelector(".pe-script-name");
    els.scriptMenu = el("div", "pe-menu");
    els.scriptMenu.hidden = true;
    els.scriptBox.appendChild(els.scriptBtn);
    els.scriptBox.appendChild(els.scriptMenu);

    els.actions = el("div", "pe-actions");
    els.addBtn = el("button", "pe-btn pe-add", "添加到图表");
    els.saveBtn = el("button", "pe-btn", "保存");
    els.publishBtn = el("button", "pe-btn", "发表脚本");
    els.moreBox = el("div", "pe-more-box");
    els.moreBtn = el("button", "pe-btn", "更多 <span class='pe-caret' style='display:inline-block'></span>");
    els.moreMenu = el("div", "pe-menu pe-menu-right");
    els.moreMenu.hidden = true;
    els.moreMenu.innerHTML =
      '<button data-act="logs">脚本日志</button>' +
      '<button data-act="duplicate">复制脚本</button>' +
      '<button data-act="remove-study">从图表移除</button>' +
      '<div class="pe-menu-sep"></div>' +
      '<button data-act="delete">删除脚本</button>';
    els.moreBox.appendChild(els.moreBtn);
    els.moreBox.appendChild(els.moreMenu);
    els.actions.appendChild(els.addBtn);
    els.actions.appendChild(els.saveBtn);
    els.actions.appendChild(els.publishBtn);
    els.actions.appendChild(els.moreBox);
    els.header.appendChild(els.scriptBox);
    els.header.appendChild(els.actions);

    els.body = el("div", "pe-body");
    els.codeWrap = el("div", "pe-code-wrap");
    els.lines = el("div", "pe-lines");
    els.codeArea = el("div", "pe-code-area");
    els.highlight = el("pre", "pe-highlight");
    els.lineMark = el("div", "pe-line-mark");
    els.code = el("textarea", "pe-code");
    els.code.id = "pe-code";
    els.code.spellcheck = false;
    els.code.setAttribute("autocomplete", "off");
    els.code.setAttribute("autocapitalize", "off");
    els.code.setAttribute("wrap", "off");
    els.codeArea.appendChild(els.highlight);
    els.codeArea.appendChild(els.lineMark);
    els.codeArea.appendChild(els.code);
    els.codeWrap.appendChild(els.lines);
    els.codeWrap.appendChild(els.codeArea);
    els.body.appendChild(els.codeWrap);

    els.statusbar = el("div", "pe-statusbar");
    // 对齐官网状态栏：左「线形图 X, Col Y」、中编译状态、右「Pine Script® v6」参考链接
    els.posBtn = el("button", "pe-lang", "线形图 1, Col 1");
    els.posBtn.title = "语言与光标位置";
    els.status = el("span", "pe-status", "未编译");
    els.vlink = el("a", "pe-vlink", "Pine Script® v6");
    els.vlink.href = "https://cn.tradingview.com/pine-script-reference/v6";
    els.vlink.target = "_blank";
    els.vlink.rel = "noopener";
    els.statusbar.appendChild(els.posBtn);
    els.statusbar.appendChild(els.status);
    els.statusbar.appendChild(els.vlink);

    els.panel.appendChild(els.titlebar);
    els.panel.appendChild(els.header);
    els.panel.appendChild(els.body);
    els.panel.appendChild(els.statusbar);
    document.body.appendChild(els.panel);

    // ---- 折叠条 ----
    els.collapsed = el("div", "pe-collapsed", "<span>Pine编辑器</span><span>▴</span>");
    els.collapsed.hidden = true;
    els.collapsed.title = "展开 Pine 编辑器";
    els.collapsed.addEventListener("click", restorePanel);
    document.body.appendChild(els.collapsed);

    // ---- 日志/回测对话框 ----
    els.mask = el("div", "pe-mask");
    els.mask.hidden = true;
    var modal = el("div", "pe-modal");
    var modalHead = el("div", "pe-modal-head");
    modalHead.appendChild(el("span", null, "脚本日志"));
    var modalClose = el("button", "pe-icon-btn", "×");
    modalClose.addEventListener("click", hideMask);
    modalHead.appendChild(modalClose);
    var tabs = el("div", "pe-tabs");
    els.tabLogs = el("button", "pe-tab active", "脚本日志");
    els.tabBacktest = el("button", "pe-tab", "回测");
    els.tabLogs.addEventListener("click", function () { setTab("logs"); renderLogs(); });
    els.tabBacktest.addEventListener("click", function () { setTab("backtest"); renderBacktest(); });
    tabs.appendChild(els.tabLogs);
    tabs.appendChild(els.tabBacktest);
    var modalBody = el("div", "pe-modal-body");
    els.pageLogs = el("div", "pe-tab-page");
    els.pageLogs.addEventListener("click", function (ev) {
      var item = ev.target && ev.target.closest ? ev.target.closest("[data-line]") : null;
      if (!item || !els.code) return;
      var ln = parseInt(item.getAttribute("data-line"), 10);
      if (!ln || !isFinite(ln)) return;
      var prev = els.pageLogs.querySelector(".active");
      if (prev) prev.classList.remove("active");
      item.classList.add("active");
      if (locateLine(ln)) toast("已定位到第 " + ln + " 行", "ok");
    });
    els.pageBacktest = el("div", "pe-tab-page");
    els.pageBacktest.hidden = true;
    modalBody.appendChild(els.pageLogs);
    modalBody.appendChild(els.pageBacktest);
    modal.appendChild(modalHead);
    modal.appendChild(tabs);
    modal.appendChild(modalBody);
    els.mask.appendChild(modal);
    els.mask.addEventListener("click", function (ev) { if (ev.target === els.mask) hideMask(); });
    document.body.appendChild(els.mask);

    // ---- 命名对话框 ----
    els.nameMask = el("div", "pe-mask");
    els.nameMask.hidden = true;
    var nameBox = el("div", "pe-name-box");
    els.nameTitle = el("div", "pe-name-title", "保存脚本");
    els.nameInput = el("input");
    els.nameInput.placeholder = "脚本名称";
    var nameActions = el("div", "pe-name-actions");
    els.nameCancel = el("button", null, "取消");
    els.nameOk = el("button", "primary", "保存");
    nameActions.appendChild(els.nameCancel);
    nameActions.appendChild(els.nameOk);
    nameBox.appendChild(els.nameTitle);
    nameBox.appendChild(els.nameInput);
    nameBox.appendChild(nameActions);
    els.nameMask.appendChild(nameBox);
    document.body.appendChild(els.nameMask);

    // ---- 确认对话框 ----
    els.confirmMask = el("div", "pe-mask");
    els.confirmMask.hidden = true;
    var confirmBox = el("div", "pe-confirm-box");
    els.confirmTitle = el("div", "pe-confirm-title", "确认");
    els.confirmText = el("div", "pe-confirm-text", "");
    var confirmActions = el("div", "pe-confirm-actions");
    els.confirmCancel = el("button", null, "取消");
    els.confirmOk = el("button", "danger", "确认");
    confirmActions.appendChild(els.confirmCancel);
    confirmActions.appendChild(els.confirmOk);
    confirmBox.appendChild(els.confirmTitle);
    confirmBox.appendChild(els.confirmText);
    confirmBox.appendChild(confirmActions);
    els.confirmMask.appendChild(confirmBox);
    document.body.appendChild(els.confirmMask);

    // ---- Toast ----
    els.toast = el("div", "pe-toast");
    els.toast.hidden = true;
    document.body.appendChild(els.toast);

    bindEvents();
  }

  function bindEvents() {
    // 编辑器输入
    els.code.addEventListener("input", function () {
      state.dirty = true;
      if (state.current) state.current.code = els.code.value;
      highlightNow();
      updatePos();
      syncScriptMenu();
      scheduleCompile();
      // 自动保存：输入停顿 800ms 后写入服务器，换设备/浏览器仍可恢复
      if (state.autosaveTimer) clearTimeout(state.autosaveTimer);
      state.autosaveTimer = setTimeout(function () {
        state.autosaveTimer = null;
        persistCurrent();
      }, 800);
    });
    els.code.addEventListener("scroll", function () {
      els.highlight.scrollTop = els.code.scrollTop;
      els.highlight.scrollLeft = els.code.scrollLeft;
      if (els.lines) els.lines.scrollTop = els.code.scrollTop;
      renderErrorMark();
    });
    els.code.addEventListener("keyup", updatePos);
    els.code.addEventListener("click", updatePos);
    els.code.addEventListener("keydown", function (e) {
      if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === "s") {
        e.preventDefault();
        saveCurrent();
      } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        addToChart();
      } else if (e.key === "Tab") {
        e.preventDefault();
        var v = els.code.value, st = els.code.selectionStart, en = els.code.selectionEnd;
        els.code.value = v.slice(0, st) + "    " + v.slice(en);
        els.code.selectionStart = els.code.selectionEnd = st + 4;
        highlightNow();
        updatePos();
      }
    });

    // 脚本下拉
    els.scriptBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      els.moreMenu.hidden = true;
      els.scriptMenu.hidden = !els.scriptMenu.hidden;
      if (!els.scriptMenu.hidden) syncScriptMenu();
    });
    els.scriptMenu.addEventListener("click", function (e) {
      var btn = e.target.closest("button");
      if (!btn) return;
      els.scriptMenu.hidden = true;
      var id = btn.getAttribute("data-id");
      var act = btn.getAttribute("data-act");
      if (id) loadScript(id);
      else if (act === "new") newScript();
    });

    // 更多菜单
    els.moreBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      els.scriptMenu.hidden = true;
      els.moreMenu.hidden = !els.moreMenu.hidden;
    });
    els.moreMenu.addEventListener("click", function (e) {
      var btn = e.target.closest("button");
      if (!btn) return;
      els.moreMenu.hidden = true;
      var act = btn.getAttribute("data-act");
      if (act === "logs") showLogs("logs");
      else if (act === "duplicate") duplicateCurrent();
      else if (act === "remove-study") removeFromChart();
      else if (act === "delete") deleteCurrent();
    });

    // 顶栏按钮
    els.addBtn.addEventListener("click", addToChart);
    els.saveBtn.addEventListener("click", saveCurrent);
    els.publishBtn.addEventListener("click", function () {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(els.code.value);
          toast("本地离线版暂不支持社区发布，代码已复制到剪贴板", "ok");
        } else {
          toast("本地离线版暂不支持社区发布");
        }
      } catch (e) { toast("本地离线版暂不支持社区发布"); }
    });
    els.collapseBtn.addEventListener("click", collapsePanel);
    els.closeBtn.addEventListener("click", closePanel);

    // 点击空白处关闭菜单
    document.addEventListener("click", function (e) {
      if (!e.target.closest(".pe-script-box") && !e.target.closest(".pe-more-box")) hideMenus();
    });

    // Esc：先关弹层，再关菜单，最后关面板
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      if (!els.mask.hidden) { hideMask(); return; }
      if (!els.nameMask.hidden) { els.nameMask.hidden = true; return; }
      if (!els.confirmMask.hidden) { els.confirmMask.hidden = true; return; }
      if (!els.scriptMenu.hidden || !els.moreMenu.hidden) { hideMenus(); return; }
      if (state.open) closePanel();
    });

    // 面板尺寸变化时同步高亮
    if (global.ResizeObserver) {
      var ro = new ResizeObserver(function () { highlightNow(); });
      ro.observe(els.panel);
    }

    // 外部定位事件：pine:locate-error {detail:{line}} -> 自动打开面板、滚动并高亮错误行
    document.addEventListener("pine:locate-error", function (e) {
      var ln = e && e.detail ? parseInt(e.detail.line, 10) : NaN;
      if (!isFinite(ln) || !ln) return;
      if (!state.open) openPanel();
      if (locateLine(ln)) toast("已定位到第 " + ln + " 行", "ok");
    });
  }

  // ================================================================ 图表事件

  function bindChartEvents() {
    if (!state.widget || state.boundWidget === state.widget) return;
    state.boundWidget = state.widget;
    try {
      var chart = state.widget.chart();
      chart.onSymbolChanged().subscribe(null, function () { clearShapes(); });
      chart.onIntervalChanged().subscribe(null, function () { clearShapes(); });
    } catch (e) { /* ignore */ }
  }

  // ================================================================ 对外 API

  function sourceSignature(src) {
    // 稳定、轻量的 FNV-1a 签名，仅用于判断当前 Widget 是否已经注册了同一版脚本。
    var text = String(src || "");
    var h = 2166136261 >>> 0;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return ("00000000" + h.toString(16)).slice(-8) + ":" + text.length;
  }

  function compiledSignature(compiled) {
    if (compiled && compiled.signature) return String(compiled.signature);
    return sourceSignature(compiled && compiled.src);
  }

  function libraryStudies(PineJS) {
    // TradingView 在 Widget 构造阶段调用该 Promise。指标源码先在服务器编译成 AST/metainfo，
    // 浏览器只把服务器编译产物包装成 CustomIndicator，不再执行本地 Pine 编译。
    global.__pineJS = PineJS || global.__pineJS || null;
    if (PineJS && PineJS.Std) global.__pineStd = PineJS.Std;
    if (!global.PineRuntime || typeof global.PineRuntime.buildStudyObject !== "function") return Promise.resolve([]);

    return pineFetch("/api/pine/library").then(function (data) {
      var byTitle = Object.create(null);
      (data.studies || []).forEach(function (compiled) {
        if (compiled && compiled.ok && !compiled.isStrategy && compiled.title) byTitle[String(compiled.title)] = compiled;
      });
      var pending = global.__pinePending;
      if (pending && pending.compiled && pending.compiled.ok && !pending.compiled.isStrategy) {
        byTitle[String(pending.compiled.title)] = pending.compiled;
      }
      var studies = [];
      var signatures = Object.create(null);
      Object.keys(byTitle).forEach(function (title) {
        try {
          var compiled = byTitle[title];
          studies.push(global.PineRuntime.buildStudyObject(compiled, PineJS));
          signatures[title] = compiledSignature(compiled);
        } catch (e2) { /* skip one invalid compiled study */ }
      });
      global.__pineRegisteredSignatures = signatures;
      return studies;
    }).catch(function (err) {
      try { console.error("服务器 Pine 指标库加载失败", err); } catch (e0) {}
      return [];
    });
  }

  // 兼容旧调用名；新代码统一走 libraryStudies().
  function pendingStudies(PineJS) { return libraryStudies(PineJS); }

  function isRegistered(compiled) {
    if (!compiled || !compiled.title) return false;
    var map = global.__pineRegisteredSignatures || {};
    return String(map[String(compiled.title)] || "") === compiledSignature(compiled);
  }

  function prepareServerStorage(apiBase) {
    if (apiBase) state.apiBase = String(apiBase).replace(/\/+$/, "");
    if (state.scriptsLoaded) return Promise.resolve(state.scripts || []);
    return hydrateScripts();
  }

  function init(opts) {
    opts = opts || {};
    state.widget = opts.widget || null;
    state.datafeed = opts.datafeed || null;
    state.apiBase = String(opts.apiBase || "http://127.0.0.1:8001").replace(/\/+$/, "");
    state.replay = opts.replay || null;
    state.chartEl = opts.chartEl || document.getElementById("chart");
    state.showToggle = opts.showToggle !== false;
    if (!state.built) {
      buildDOM();
      state.built = true;
      setStatus("正在从服务器加载 Pine 脚本…", "busy");
      (state.scriptsLoaded ? Promise.resolve(state.scripts || []) : hydrateScripts()).then(function () {
        ensureCurrent();
        els.code.value = state.current ? state.current.code : "";
        highlightNow();
        updatePos();
        syncScriptMenu();
        return compileSource({ silent: true });
      }).catch(function (err) {
        setStatus("服务器 Pine 脚本加载失败：" + (err && err.message ? err.message : err), "err");
        toast("无法加载服务器 Pine 脚本", "err");
      });
    }
    bindChartEvents();
    watchReplayBar();
    if (global.__pineOpen) openPanel();
  }

  global.PineEditor = {
    init: init,
    prepareServerStorage: prepareServerStorage,
    pendingStudies: pendingStudies,
    libraryStudies: libraryStudies,
    isRegistered: isRegistered,
    compiledSignature: compiledSignature,
    notifyStudyAdded: notifyStudyAdded,
    open: openPanel,
    close: closePanel,
    isOpen: function () { return state.open; },
    addToChart: addToChart,
    getState: function () { return state; },
    locateError: function (ln) { return locateLine(ln); },
    getErrorLine: function () { return state.errLine || 0; },
    dispatchLocate: function (ln) {
      document.dispatchEvent(new CustomEvent("pine:locate-error", { detail: { line: ln } }));
    }
  };
})(typeof window !== "undefined" ? window : globalThis);
