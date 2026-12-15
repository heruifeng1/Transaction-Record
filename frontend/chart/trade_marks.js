/* 日志系统传入的成交标注。使用单点小三角形落在精确成交价，细虚线连接进出场坐标。 */
(function () {
  "use strict";

  var BUY_COLOR = "#2962FF";
  var SELL_COLOR = "#ef5350";
  var WIN_COLOR = "#26a69a";
  var LOSS_COLOR = "#ef5350";
  var FLAT_COLOR = "#787b86";
  var MAX_FOCUS_ATTEMPTS = 6;
  var shapeIds = [];
  var ownedIds = {};
  var generation = 0;
  var showSeq = 0;
  var pendingCreates = 0;
  var pendingTimer = 0;
  var intervalTimer = 0;
  var showing = null;
  var programmaticFocusUntil = 0;
  var isProgrammaticFocus = false;
  var noticeEl = null;

  function toSec(value) {
    var n = Number(value);
    if (!isFinite(n)) return null;
    if (n > 1e12) return Math.floor(n / 1000);
    return Math.floor(n);
  }

  function formatBj(sec) {
    var d = new Date((sec + 8 * 3600) * 1000);
    var pad = function (n) { return n < 10 ? "0" + n : String(n); };
    return (
      d.getUTCFullYear() + "-" +
      pad(d.getUTCMonth() + 1) + "-" +
      pad(d.getUTCDate()) + " " +
      pad(d.getUTCHours()) + ":" +
      pad(d.getUTCMinutes())
    );
  }

  function hideNotice() {
    if (noticeEl && noticeEl.parentNode) {
      noticeEl.parentNode.removeChild(noticeEl);
    }
    noticeEl = null;
  }

  function showNotice(message) {
    hideNotice();
    if (typeof document === "undefined") return;
    var host = document.getElementById("chart") || document.body;
    if (!host) return;
    var box = document.createElement("div");
    box.id = "trade-marks-notice";
    box.style.cssText =
      "position:absolute;top:44px;left:50%;transform:translateX(-50%);z-index:30;" +
      "display:flex;align-items:center;gap:10px;max-width:calc(100% - 32px);" +
      "padding:8px 14px;border-radius:8px;border:1px solid rgba(240,180,41,0.45);" +
      "background:rgba(20,25,36,0.94);color:#f3f4f6;font-size:12px;line-height:1.45;" +
      "box-shadow:0 8px 24px rgba(0,0,0,0.35);pointer-events:auto;";
    var text = document.createElement("span");
    text.textContent = message;
    var closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "关闭提示");
    closeBtn.style.cssText =
      "border:0;background:transparent;color:#9ca3af;font-size:16px;line-height:1;" +
      "cursor:pointer;padding:0 2px;flex:0 0 auto;";
    closeBtn.onclick = hideNotice;
    box.appendChild(text);
    box.appendChild(closeBtn);
    host.appendChild(box);
    noticeEl = box;
  }

  function isLong(trade) {
    var side = String(trade.side || trade.direction || "long").toLowerCase();
    return side !== "short" && side !== "空" && side !== "sell";
  }

  var FUTURES_ROOTS = {
    MES: true, MNQ: true, MYM: true, M2K: true, MGC: true, MCL: true,
    ES: true, NQ: true, YM: true, RTY: true, GC: true, CL: true
  };
  var latestStatusCache = {};
  var LATEST_STATUS_TTL_MS = 60000;

  function symbolRoot(raw) {
    var s = String(raw || "").trim();
    if (s.indexOf(":") >= 0) s = s.split(":")[1];
    var token = s.split(/[\s./:-]+/)[0].toUpperCase();
    var stripped = token.replace(/[FGHJKMNQUVXZ]\d{1,2}$/, "");
    if (stripped && FUTURES_ROOTS[stripped]) return stripped;
    return token;
  }

  function chartResolution(chart) {
    var res = "1";
    try { res = String(chart.resolution() || "1").trim(); } catch (e) { /* ignore */ }
    return res || "1";
  }

  function barSeconds(chart) {
    var raw = chartResolution(chart);
    // 先匹配月线（M / 1M），避免 toLowerCase 后与 1 分钟混淆。
    if (raw === "M" || raw === "1M") return 30 * 86400;
    var low = raw.toLowerCase();
    if (low === "d" || low === "1d") return 86400;
    if (low === "w" || low === "1w") return 7 * 86400;
    if (/^\d+s$/.test(low)) return Math.max(1, parseInt(low, 10));
    if (/^\d+h$/.test(low)) return Math.max(1, parseInt(low, 10)) * 3600;
    var minutes = parseInt(low, 10);
    if (!isFinite(minutes) || minutes <= 0) return 60;
    return minutes * 60;
  }

  function snapTime(chart, sec) {
    var raw = chartResolution(chart);
    if (raw === "M" || raw === "1M") {
      var dm = new Date(sec * 1000);
      return Math.floor(Date.UTC(dm.getUTCFullYear(), dm.getUTCMonth(), 1) / 1000);
    }
    var low = raw.toLowerCase();
    if (low === "w" || low === "1w") {
      var dw = new Date(sec * 1000);
      // 与后端 _slot_of_ms 一致：周日 00:00:00 UTC 为每周起点。
      var wd = dw.getUTCDay();
      return Math.floor(Date.UTC(dw.getUTCFullYear(), dw.getUTCMonth(), dw.getUTCDate() - wd) / 1000);
    }
    var span = barSeconds(chart);
    return Math.floor(sec / span) * span;
  }

  function drawSmallTriangle(ctx, info) {
    var data = this._data;
    if (!data || !data.point) return;
    var hpr = (info && (info.horizontalPixelRatio || info.pixelRatio)) || 1;
    var vpr = (info && (info.verticalPixelRatio || info.pixelRatio)) || 1;
    var dir = data.direction === "up" ? 1 : -1;
    var tipX = Math.round(data.point.x * hpr);
    var tipY = Math.round(data.point.y * vpr);
    var halfW = Math.max(3, Math.round(4.5 * hpr));
    var h = dir * Math.max(5, Math.round(7 * vpr));
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(tipX + halfW, tipY + h);
    ctx.lineTo(tipX - halfW, tipY + h);
    ctx.closePath();
    ctx.fillStyle = data.color;
    ctx.fill();
    ctx.lineWidth = Math.max(1, Math.round(0.75 * Math.min(hpr, vpr)));
    ctx.strokeStyle = "rgba(255, 255, 255, 0.72)";
    ctx.lineJoin = "miter";
    ctx.stroke();
    ctx.restore();
  }

  function patchTriangleShape(chart, id) {
    try {
      var entity = chart.getShapeById(id);
      var src = entity && entity._source;
      if (!src) return;
      function applyViews(views) {
        var patched = false;
        (views || []).forEach(function (view) {
          if (view && view._arrowMarkRenderer) {
            if (!view._arrowMarkRenderer._tvSmallTriangle) {
              view._arrowMarkRenderer.draw = drawSmallTriangle;
              view._arrowMarkRenderer._tvSmallTriangle = true;
            }
            patched = true;
          }
        });
        return patched;
      }
      var currentViews = typeof src.paneViews === "function" ? src.paneViews() : src._paneViews;
      if (applyViews(currentViews)) {
        if (typeof src.updateAllViewsAndRedraw === "function") {
          src.updateAllViewsAndRedraw();
        } else if (src._model && typeof src._model.lightUpdate === "function") {
          src._model.lightUpdate();
        }
        return;
      }
      if (typeof src._setPaneViews === "function" && !src._tvTriangleHooked) {
        src._tvTriangleHooked = true;
        var origSetPaneViews = src._setPaneViews;
        src._setPaneViews = function (views) {
          applyViews(views);
          return origSetPaneViews.apply(this, arguments);
        };
      }
    } catch (e) { /* ignore */ }
  }

  function keep(chart, gen, result, props, isArrow) {
    function store(id) {
      if (!id) return;
      if (gen !== generation) {
        try { chart.removeEntity(id, { disableUndo: true }); } catch (e) { /* ignore */ }
        return;
      }
      shapeIds.push(id);
      ownedIds[id] = true;
      if (props) {
        try {
          var entity = chart.getShapeById(id);
          if (entity && typeof entity.setProperties === "function") entity.setProperties(props);
        } catch (e) { /* ignore */ }
      }
      if (isArrow) patchTriangleShape(chart, id);
    }
    if (!result) return;
    if (typeof result.then === "function") {
      pendingCreates += 1;
      result.then(function (id) {
        if (gen === generation && pendingCreates > 0) pendingCreates -= 1;
        store(id);
      }).catch(function () {
        if (gen === generation && pendingCreates > 0) pendingCreates -= 1;
      });
      return;
    }
    store(result);
  }

  function clear(chart) {
    generation += 1;
    pendingCreates = 0;
    var ids = shapeIds.slice();
    shapeIds = [];
    ownedIds = {};
    if (!chart || typeof chart.removeEntity !== "function") return;
    ids.forEach(function (id) {
      try { chart.removeEntity(id, { disableUndo: true }); } catch (e) { /* ignore */ }
    });
  }

  function baseOptions(overrides) {
    return {
      lock: true,
      disableSelection: true,
      disableSave: true,
      disableUndo: true,
      showInObjectsTree: false,
      zOrder: "top",
      overrides: overrides
    };
  }

  function addArrow(chart, gen, timeSec, price, up, color) {
    var opts = baseOptions({
      arrowColor: color,
      color: color,
      showLabel: false
    });
    opts.shape = up ? "arrow_up" : "arrow_down";
    opts.text = "";
    keep(chart, gen, chart.createShape({ time: timeSec, price: price }, opts), opts.overrides, true);
  }

  function proficiencyStroke(tone) {
    if (tone === "black") return { color: "#ffffff", width: 2 };
    if (tone === "gray") return { color: "#9ca3af", width: 1 };
    return { color: "rgba(245,245,245,0.45)", width: 1 };
  }

  function addLine(chart, gen, entryTime, entryPrice, exitTime, exitPrice, color, width) {
    if (entryTime === exitTime && entryPrice === exitPrice) return;
    var opts = baseOptions({
      linecolor: color,
      linestyle: 2,
      linewidth: width || 1,
      extendLeft: false,
      extendRight: false,
      showAngle: false,
      showBarsRange: false,
      showDateTimeRange: false,
      showDistance: false,
      showMiddlePoint: false,
      showPercentPriceRange: false,
      showPipsPriceRange: false,
      showPriceLabels: false,
      showPriceRange: false,
      text: ""
    });
    opts.shape = "trend_line";
    opts.text = "";
    keep(chart, gen, chart.createMultipointShape([
      { time: entryTime, price: entryPrice },
      { time: exitTime, price: exitPrice }
    ], opts), opts.overrides, false);
  }

  function legs(chart, trade) {
    var entryTime = toSec(trade.entryTime);
    var exitTime = toSec(trade.exitTime);
    var entryPrice = Number(trade.entryPrice);
    var isBenchmark = String(trade.source || "") === "benchmark";
    var tp = Number(trade.takeProfitPrice);
    var sl = Number(trade.stopPrice);
    var exitPrice = Number(trade.exitPrice);
    if (isBenchmark && isFinite(tp)) exitPrice = tp;
    if (entryTime == null) return null;
    if (exitTime == null) exitTime = entryTime;
    if (!isFinite(entryPrice) || !isFinite(exitPrice)) return null;
    entryTime = snapTime(chart, entryTime);
    exitTime = snapTime(chart, exitTime);
    var longSide = isLong(trade);
    var pnl = trade.pnl != null && trade.pnl !== "" ? Number(trade.pnl) : NaN;
    var stroke = isBenchmark ? proficiencyStroke(trade.proficiency) : null;
    var lineColor = stroke ? stroke.color : FLAT_COLOR;
    if (!stroke && isFinite(pnl)) {
      if (pnl > 0) lineColor = WIN_COLOR;
      else if (pnl < 0) lineColor = LOSS_COLOR;
    }
    return {
      entryTime: entryTime,
      entryPrice: entryPrice,
      exitTime: exitTime,
      exitPrice: exitPrice,
      stopPrice: isFinite(sl) ? sl : null,
      isBenchmark: isBenchmark,
      lineWidth: stroke ? stroke.width : 1,
      buyTime: longSide ? entryTime : exitTime,
      buyPrice: longSide ? entryPrice : exitPrice,
      sellTime: longSide ? exitTime : entryTime,
      sellPrice: longSide ? exitPrice : entryPrice,
      lineColor: lineColor
    };
  }

  function render(chart, trades) {
    if (!chart || typeof chart.createShape !== "function") return;
    clear(chart);
    var gen = generation;
    var arrowMap = {};
    var arrowList = [];
    function pushArrow(timeSec, price, up, color) {
      var key = timeSec + ":" + price + ":" + (up ? "1" : "0");
      if (arrowMap[key]) return;
      var item = { timeSec: timeSec, price: price, up: up, color: color };
      arrowMap[key] = item;
      arrowList.push(item);
    }
    (trades || []).forEach(function (trade) {
      var leg = trade && legs(chart, trade);
      if (!leg) return;
      addLine(chart, gen, leg.entryTime, leg.entryPrice, leg.exitTime, leg.exitPrice, leg.lineColor, leg.lineWidth);
      if (leg.isBenchmark && leg.stopPrice != null) {
        addLine(chart, gen, leg.entryTime, leg.entryPrice, leg.exitTime, leg.stopPrice, "#ef5350", 1);
      }
      pushArrow(leg.buyTime, leg.buyPrice, true, BUY_COLOR);
      pushArrow(leg.sellTime, leg.sellPrice, false, SELL_COLOR);
    });
    arrowList.forEach(function (item) {
      addArrow(chart, gen, item.timeSec, item.price, item.up, item.color);
    });
  }

  function enableAutoScale(chart) {
    try {
      if (!chart || typeof chart.getPanes !== "function") return;
      var panes = chart.getPanes() || [];
      var mainPane = panes[0];
      if (!mainPane) return;
      var scales = [];
      if (typeof mainPane.getMainSourcePriceScale === "function") {
        var mainScale = mainPane.getMainSourcePriceScale();
        if (mainScale) scales.push(mainScale);
      }
      if (!scales.length && typeof mainPane.getRightPriceScales === "function") {
        scales = mainPane.getRightPriceScales() || [];
      }
      scales.forEach(function (ps) {
        try {
          if (ps && typeof ps.setAutoScale === "function" && (!ps.isAutoScale || !ps.isAutoScale())) {
            ps.setAutoScale(true);
          }
        } catch (ePs) { /* ignore */ }
      });
    } catch (eAuto) { /* ignore */ }
  }

  function setRangeProgrammatic(chart, fromSec, toSec) {
    if (!chart || typeof chart.setVisibleRange !== "function") return null;
    enableAutoScale(chart);
    isProgrammaticFocus = true;
    programmaticFocusUntil = Date.now() + 2500;
    var res = null;
    try {
      res = chart.setVisibleRange(
        { from: fromSec, to: toSec },
        { applyDefaultRightMargin: false }
      );
    } catch (e) { /* ignore */ }
    isProgrammaticFocus = false;
    return res;
  }

  function focus(chart, trades) {
    if (!chart || typeof chart.setVisibleRange !== "function") return null;
    var times = [];
    (trades || []).forEach(function (trade) {
      var entryTime = toSec(trade && trade.entryTime);
      var exitTime = toSec(trade && trade.exitTime);
      if (entryTime != null) times.push(entryTime);
      if (exitTime != null) times.push(exitTime);
    });
    if (!times.length) return null;
    var minTime = Math.min.apply(null, times);
    var maxTime = Math.max.apply(null, times);
    var span = barSeconds(chart);
    var pad = (trades && trades.length > 3)
      ? Math.min(30 * 60, Math.max(10 * 60, span * 15, Math.round((maxTime - minTime) * 0.15)))
      : Math.max(15 * 60, span * 25, Math.round((maxTime - minTime) * 0.45));
    return setRangeProgrammatic(chart, minTime - pad, maxTime + pad);
  }

  function frameLatestBars(chart, latestSec) {
    if (!latestSec || !isFinite(latestSec)) return;
    var span = barSeconds(chart);
    setRangeProgrammatic(chart, latestSec - 90 * span, latestSec + 5 * span);
  }

  function scaleCovers(chart, sec) {
    var tolerance = barSeconds(chart);
    try {
      if (typeof chart.getVisibleRange === "function") {
        var vr = chart.getVisibleRange();
        if (vr && isFinite(vr.from) && isFinite(vr.to)) {
          return sec >= vr.from - tolerance && sec <= vr.to + tolerance;
        }
      }
    } catch (eVr) { /* fallback below */ }
    var scale = chart.getTimeScale && chart.getTimeScale();
    if (!scale || typeof scale.coordinateToTime !== "function") return false;
    var prev = null;
    for (var x = 0; x <= 2400; x += 24) {
      var t = scale.coordinateToTime(x);
      if (t == null || !isFinite(t)) continue;
      if (Math.abs(t - sec) <= tolerance) return true;
      if (prev != null && ((prev <= sec && sec <= t) || (t <= sec && sec <= prev))) return true;
      prev = t;
    }
    return false;
  }

  function anchored(chart, trades) {
    if (!shapeIds.length) return false;
    var wanted = [];
    (trades || []).forEach(function (trade) {
      var leg = trade && legs(chart, trade);
      if (!leg) return;
      wanted.push(leg.buyTime + ":" + leg.buyPrice);
      wanted.push(leg.sellTime + ":" + leg.sellPrice);
      if (leg.entryTime !== leg.exitTime || leg.entryPrice !== leg.exitPrice) {
        wanted.push(leg.entryTime + ":" + leg.entryPrice);
        wanted.push(leg.exitTime + ":" + leg.exitPrice);
      }
    });
    if (!wanted.length) return true;
    var seen = {};
    for (var i = 0; i < shapeIds.length; i++) {
      var entity = null;
      try { entity = chart.getShapeById(shapeIds[i]); } catch (e) { return false; }
      if (!entity || typeof entity.getPoints !== "function") continue;
      var points = entity.getPoints() || [];
      if (points.length !== 1 && points.length !== 2) continue;
      points.forEach(function (point) {
        seen[Math.round(point.time) + ":" + Number(point.price)] = true;
      });
    }
    if (!Object.keys(seen).length) return false;
    return wanted.every(function (key) { return seen[key]; });
  }

  function firstEntryTime(trades) {
    var first = null;
    (trades || []).some(function (trade) {
      first = toSec(trade && trade.entryTime);
      return first != null;
    });
    return first;
  }

  function markUserInteracted() {
    if (!showing) return;
    showing.userInteracted = true;
    showing.focused = true;
    if (!anchored(showing.chart, showing.trades) && !showing.outOfRange) {
      render(showing.chart, showing.trades);
    }
  }

  function hookUserInteractions(chart) {
    if (typeof document !== "undefined" && !document.__tradeMarksUserHooked) {
      document.__tradeMarksUserHooked = true;
      ["pointerdown", "wheel", "touchstart"].forEach(function (evt) {
        document.addEventListener(evt, markUserInteracted, { passive: true, capture: true });
      });
    }
    if (typeof document !== "undefined") {
      try {
        var iframes = document.querySelectorAll("#chart iframe");
        for (var i = 0; i < iframes.length; i++) {
          var doc = iframes[i].contentDocument;
          if (doc && !doc.__tradeMarksUserHooked) {
            doc.__tradeMarksUserHooked = true;
            ["pointerdown", "wheel", "touchstart"].forEach(function (evt) {
              doc.addEventListener(evt, markUserInteracted, { passive: true, capture: true });
            });
          }
        }
      } catch (e) { /* ignore cross-origin or unready iframe */ }
    }
    if (chart && chart.onVisibleRangeChanged && !chart.__tradeMarksRangeHook) {
      chart.__tradeMarksRangeHook = true;
      try {
        chart.onVisibleRangeChanged().subscribe(null, function () {
          if (!showing || showing.chart !== chart || showing.outOfRange) return;
          if (isProgrammaticFocus || Date.now() <= programmaticFocusUntil) return;
          if (showing.focused) {
            showing.userInteracted = true;
          }
        });
      } catch (e) { /* ignore */ }
    }
  }

  function invalidateCache(symbol) {
    if (!symbol) {
      latestStatusCache = {};
      return;
    }
    var root = symbolRoot(symbol);
    Object.keys(latestStatusCache).forEach(function (k) {
      if (!root || symbolRoot(k) === root) delete latestStatusCache[k];
    });
  }

  function fetchLatestBarStatus(symbol) {
    if (typeof fetch !== "function" || !symbol) return Promise.resolve(null);
    var now = Date.now();
    var cached = latestStatusCache[symbol];
    if (cached && cached.expiresAt > now) {
      return cached.promise ? cached.promise : Promise.resolve(cached.value);
    }
    var base = String((typeof window !== "undefined" && window.__apiBase) || "").replace(/\/+$/, "");
    var toSecNow = Math.floor(now / 1000) + 86400;
    var url = base + "/api/history?symbol=" + encodeURIComponent(symbol) + "&resolution=1&from=0&to=" + toSecNow + "&countback=1";
    var reqPromise = fetch(url, { headers: { "Accept": "application/json" } })
      .then(function (resp) {
        return resp.json().then(function (data) {
          return { httpOk: resp.ok, data: data };
        });
      })
      .then(function (res) {
        var d = res.data || {};
        var val;
        if (!res.httpOk || d.s === "error") {
          val = { supported: false, errmsg: d.errmsg || "" };
        } else {
          var times = Array.isArray(d.t) ? d.t : [];
          if (!times.length) {
            val = { supported: true, latestSec: null };
          } else {
            var latestMs = Number(times[times.length - 1]);
            val = {
              supported: true,
              latestSec: isFinite(latestMs) ? Math.floor(latestMs / 1000) : null
            };
          }
        }
        latestStatusCache[symbol] = { value: val, expiresAt: Date.now() + LATEST_STATUS_TTL_MS };
        return val;
      })
      .catch(function () {
        delete latestStatusCache[symbol];
        return null;
      });
    latestStatusCache[symbol] = { promise: reqPromise, expiresAt: now + 5000 };
    return reqPromise;
  }

  function show(chart, trades) {
    showSeq += 1;
    var seq = showSeq;
    showing = {
      seq: seq,
      chart: chart,
      trades: trades || [],
      focused: false,
      userInteracted: false,
      focusAttempts: 0,
      switchWait: 0,
      outOfRange: false
    };
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = 0;
    }
    clear(chart);
    hideNotice();
    hookUserInteractions(chart);

    var firstTrade = showing.trades[0];
    var tradeRoot = firstTrade ? symbolRoot(firstTrade.symbol) : "";

    function finishFocus() {
      if (showing) showing.focused = true;
    }

    function ensureAnchored(delayMs, retriesLeft) {
      if (pendingTimer) clearTimeout(pendingTimer);
      pendingTimer = setTimeout(function () {
        pendingTimer = 0;
        if (!showing || showing.seq !== seq || showing.chart !== chart || showing.outOfRange) return;
        if (pendingCreates > 0) {
          ensureAnchored(200, retriesLeft);
          return;
        }
        if (!anchored(chart, showing.trades)) {
          render(chart, showing.trades);
          if (retriesLeft > 0) ensureAnchored(280, retriesLeft - 1);
        }
      }, delayMs);
    }

    function tick() {
      if (!showing || showing.seq !== seq || showing.chart !== chart) return;
      if (showing.outOfRange) return;
      hookUserInteractions(chart);
      if (tradeRoot && showing.switchWait < 15) {
        var activeSym = "";
        try { activeSym = String(chart.symbol() || ""); } catch (eSym) { /* ignore */ }
        if (symbolRoot(activeSym) !== tradeRoot) {
          showing.switchWait += 1;
          pendingTimer = setTimeout(tick, 120);
          return;
        }
      }
      var first = firstEntryTime(showing.trades);
      var ready = first == null || scaleCovers(chart, first);
      // 仅在首次定位尚未命中且用户未手动拖动时自动跳转；超过上限后直接绘制并放权给用户。
      if (!ready && !showing.userInteracted && showing.focusAttempts < MAX_FOCUS_ATTEMPTS) {
        showing.focusAttempts += 1;
        var focusRes = focus(chart, showing.trades);
        if (focusRes && typeof focusRes.then === "function") {
          focusRes.then(function () {
            if (!showing || showing.seq !== seq || showing.chart !== chart || showing.outOfRange) return;
            finishFocus();
            render(chart, showing.trades);
            ensureAnchored(250, 2);
          }).catch(function () {
            if (!showing || showing.seq !== seq || showing.chart !== chart || showing.outOfRange) return;
            pendingTimer = setTimeout(tick, 150);
          });
          pendingTimer = setTimeout(tick, 400);
          return;
        }
        pendingTimer = setTimeout(tick, 150);
        return;
      }
      finishFocus();
      render(chart, showing.trades);
      ensureAnchored(260, 2);
    }

    if (chart.onSymbolChanged && !chart.__tradeMarksSymbolHook) {
      chart.__tradeMarksSymbolHook = true;
      try {
        chart.onSymbolChanged().subscribe(null, function () {
          if (!showing || showing.chart !== chart || !showing.trades.length || showing.outOfRange) return;
          showing.focused = false;
          showing.focusAttempts = 0;
          if (pendingTimer) {
            clearTimeout(pendingTimer);
            pendingTimer = 0;
          }
          tick();
        });
      } catch (e) { /* ignore */ }
    }

    if (chart.onDataLoaded && !chart.__tradeMarksDataHook) {
      chart.__tradeMarksDataHook = true;
      try {
        chart.onDataLoaded().subscribe(null, function () {
          if (!showing || showing.chart !== chart || !showing.trades.length || showing.outOfRange) return;
          var first = firstEntryTime(showing.trades);
          if (!showing.focused && !showing.userInteracted && first != null) {
            if (!scaleCovers(chart, first) && showing.focusAttempts < MAX_FOCUS_ATTEMPTS) {
              showing.focusAttempts += 1;
              focus(chart, showing.trades);
            } else {
              showing.focused = true;
            }
          }
          if (!anchored(chart, showing.trades)) render(chart, showing.trades);
        });
      } catch (e) { /* ignore */ }
    }
    if (chart.onIntervalChanged && !chart.__tradeMarksIntervalHook) {
      chart.__tradeMarksIntervalHook = true;
      try {
        chart.onIntervalChanged().subscribe(null, function () {
          if (!showing || showing.chart !== chart || !showing.trades.length || showing.outOfRange) return;
          if (intervalTimer) clearTimeout(intervalTimer);
          intervalTimer = setTimeout(function () {
            if (!showing || showing.chart !== chart || !showing.trades.length || showing.outOfRange) return;
            render(chart, showing.trades);
          }, 150);
        });
      } catch (e) { /* ignore */ }
    }

    var first = firstEntryTime(showing.trades);
    var targetSymbol = tradeRoot ? ("LOCAL:" + tradeRoot) : "";

    if (!targetSymbol || first == null) {
      tick();
      return;
    }

    fetchLatestBarStatus(targetSymbol).then(function (status) {
      if (!showing || showing.seq !== seq || showing.chart !== chart) return;
      if (status && status.supported === false) {
        showing.outOfRange = true;
        finishFocus();
        clear(chart);
        var activeSym = "";
        try { activeSym = String(chart.symbol() || ""); } catch (eSym) { /* ignore */ }
        showNotice("暂无 " + tradeRoot + " 本地 K 线数据（当前图表仅加载了 " + (activeSym || "LOCAL:MES") + "）");
        fetchLatestBarStatus(activeSym || "LOCAL:MES").then(function (fallbackStatus) {
          if (!showing || showing.seq !== seq || showing.chart !== chart) return;
          if (fallbackStatus && fallbackStatus.latestSec && !showing.userInteracted) {
            frameLatestBars(chart, fallbackStatus.latestSec);
          }
        });
        return;
      }
      if (status && status.latestSec != null && first > status.latestSec + 60) {
        showing.outOfRange = true;
        finishFocus();
        clear(chart);
        if (!showing.userInteracted) frameLatestBars(chart, status.latestSec);
        showNotice(
          "该订单时间（" + formatBj(first) + "）超出本地 K 线范围（当前截至 " + formatBj(status.latestSec) + "），请通过「导入 K 线数据」补充。"
        );
        return;
      }
      tick();
    });
  }

  function isOwned(id) {
    return !!ownedIds[id];
  }

  window.TradeMarks = {
    render: render,
    clear: clear,
    focus: focus,
    show: show,
    isOwned: isOwned,
    invalidateCache: invalidateCache
  };
})();
