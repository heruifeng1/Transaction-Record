/* Pine 画线 SVG 叠加渲染层
 * 作用：把 Pine 脚本运行时注册的 line/label/box 对象以"对象级"方式叠加渲染到图表上，
 *       与 TradingView 官方一致（线创建后持续显示，不依赖 plot 逐 bar 值）。
 * 数据源：pine_runtime.js 每次 main 调用后写 window.__pineSites / window.__pineCtx。
 */
(function () {
  var NS = "http://www.w3.org/2000/svg";
  var svg = null, layer = null, chart = null, widget = null;
  var TICK = 200;

  function periodMs(period) {
    if (!period) return 300000;
    var p = String(period).toLowerCase();
    if (p === 'd' || p === '1d') return 86400000;
    if (p === 'w' || p === '1w') return 604800000;
    if (p === 'm' || p === '1m') return 2629800000;
    var n = parseInt(p, 10);
    if (isNaN(n)) return 300000;
    if (p.indexOf('s') >= 0) return n * 1000;
    if (p.indexOf('h') >= 0) return n * 3600000;
    if (p.indexOf('d') >= 0) return n * 86400000;
    return n * 60000;
  }

  function ensureLayer(container) {
    if (!container) return null;
    var old = document.getElementById('pine-drawings-layer');
    if (old && old.parentNode) { layer = old; svg = old.firstChild; return svg; }
    layer = document.createElement('div');
    layer.id = 'pine-drawings-layer';
    layer.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:5;overflow:hidden;';
    svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '100%');
    svg.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;';
    layer.appendChild(svg);
    container.appendChild(layer);
    return svg;
  }

  function toNum(v) {
    if (v === null || v === undefined) return NaN;
    if (typeof v === 'number') return v;
    if (typeof v.get === 'function') { try { return v.get(0); } catch (e) { return NaN; } }
    var n = Number(v);
    return isNaN(n) ? NaN : n;
  }

  function chartWidth() {
    try {
      var ts = chart && chart.getTimeScale ? chart.getTimeScale() : null;
      if (ts && typeof ts.width === 'function') { var w = ts.width(); if (isFinite(w) && w > 0) return w; }
    } catch (e) {}
    if (layer && layer.clientWidth && layer.clientWidth > 0) return layer.clientWidth;
    return 800;
  }
  function chartHeight() {
    if (layer && layer.clientHeight && layer.clientHeight > 0) return layer.clientHeight;
    try {
      var ps = chart && chart.getMainSourcePriceScale ? chart.getMainSourcePriceScale() : null;
      if (ps && typeof ps.height === 'function') { var h = ps.height(); if (isFinite(h) && h > 0) return h; }
    } catch (e) {}
    return 400;
  }

  function xFor(barIndex) {
    if (!isFinite(barIndex)) return NaN;
    var barIdx = Math.round(barIndex);

    // 获取可见时间范围（from/to 为 Unix 时间戳）
    var vr = null;
    try { if (chart && chart.getVisibleRange) vr = chart.getVisibleRange(); } catch (e) {}
    if (!vr || !isFinite(vr.from) || !isFinite(vr.to) || vr.to <= vr.from) return NaN;

    // 从 OHLCV 时间数组查该 bar 的时间戳
    var ohlcv = window.__pineOHLCV;
    var barTime = NaN;
    if (ohlcv && ohlcv.time && ohlcv.time.length > 0) {
      if (barIdx >= 0 && barIdx < ohlcv.time.length) {
        barTime = ohlcv.time[barIdx];
      } else if (barIdx >= ohlcv.time.length) {
        // 向后外推
        var ctx = window.__pineCtx || {};
        var ms = periodMs(ctx.period);
        var lastT = ohlcv.time[ohlcv.time.length - 1];
        if (isFinite(lastT)) barTime = lastT + (barIdx - (ohlcv.time.length - 1)) * ms;
      } else if (barIdx < 0) {
        // 向前外推
        var ms2 = periodMs(ctx.period || '1');
        barTime = ohlcv.time[0] + barIdx * ms2;
      }
    }
    if (!isFinite(barTime)) return NaN;

    var w = chartWidth();
    // 统一单位：vr 与 barTime 各自归一为秒（兼容秒/毫秒混用），再做线性映射
    var vFrom = vr.from, vTo = vr.to;
    if (Math.abs(vFrom) > 1e11) { vFrom = vFrom / 1000; vTo = vTo / 1000; }
    if (Math.abs(barTime) > 1e11) barTime = barTime / 1000;
    return (barTime - vFrom) / (vTo - vFrom) * w;
  }

  function yFor(price) {
    if (!isFinite(price)) return NaN;

    // 获取可见价格范围
    var pr = null;
    try { if (chart && chart.getVisiblePriceRange) pr = chart.getVisiblePriceRange(); } catch (e) {}
    if (!pr || !isFinite(pr.from) || !isFinite(pr.to) || pr.to <= pr.from) return NaN;

    var h = chartHeight();
    return h - (price - pr.from) / (pr.to - pr.from) * h;
  }

  function svgEl(tag, attrs) {
    var el = document.createElementNS(NS, tag);
    for (var k in attrs) {
      var v = attrs[k];
      if (typeof v === 'number' && !isFinite(v)) continue;
      el.setAttribute(k, v);
    }
    return el;
  }

  function render() {
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var sites = window.__pineSites;
    if (!sites) return;
    var draw = svgEl('g', {});
    var any = false;

    // 临时诊断：记录坐标换算信息
    var dbg = window.__svgDebug || (window.__svgDebug = {});
    dbg.totalLines = 0; dbg.skippedLines = 0;
    dbg.firstLine = null;
    try {
      var vr = chart && chart.getVisibleRange ? chart.getVisibleRange() : null;
      dbg.visTime = vr ? [vr.from, vr.to] : null;
      var pr = chart && chart.getVisiblePriceRange ? chart.getVisiblePriceRange() : null;
      dbg.visPrice = pr ? [pr.from, pr.to] : null;
      dbg.ohlcvTimeLen = (window.__pineOHLCV && window.__pineOHLCV.time) ? window.__pineOHLCV.time.length : -1;
      dbg.ohlcvLastTime = (window.__pineOHLCV && window.__pineOHLCV.time && window.__pineOHLCV.time.length > 0) ? window.__pineOHLCV.time[window.__pineOHLCV.time.length - 1] : NaN;
    } catch (e) { dbg.tcErr = e.message; }

    // 线
    if (sites.lines) {
      for (var no in sites.lines) {
        var arr = sites.lines[no];
        if (!arr || !arr.length) continue;
        for (var j = 0; j < arr.length; j++) {
          var ln = arr[j];
          if (!ln || ln._pineDeleted) continue;
          dbg.totalLines++;
          var rawX1 = toNum(ln.x1), rawY1 = toNum(ln.y1);
          var rawX2 = toNum(ln.x2), rawY2 = toNum(ln.y2);
          var x1 = xFor(rawX1), y1 = yFor(rawY1);
          var x2 = xFor(rawX2), y2 = yFor(rawY2);
          if (!dbg.firstLine) {
            dbg.firstLine = {
              raw: { x1: rawX1, y1: rawY1, x2: rawX2, y2: rawY2 },
              conv: { x1: x1, y1: y1, x2: x2, y2: y2 },
              color: ln.color
            };
          }
          if (!isFinite(x1) || !isFinite(y1) || !isFinite(x2) || !isFinite(y2)) {
            dbg.skippedLines++;
            continue;
          }
          var stroke = typeof ln.color === 'string' && ln.color ? ln.color : '#2962ff';
          var w = isFinite(toNum(ln.width)) && toNum(ln.width) > 0 ? toNum(ln.width) : 1;
          var line = svgEl('line', {
            x1: x1, y1: y1, x2: x2, y2: y2,
            stroke: stroke, 'stroke-width': w, 'vector-effect': 'non-scaling-stroke'
          });
          draw.appendChild(line);
          any = true;
        }
      }
    }

    // 标签
    if (sites.labels) {
      var lastLabelX = null;
      for (var lno in sites.labels) {
        var larr = sites.labels[lno];
        if (!larr || !larr.length) continue;
        for (var k = 0; k < larr.length; k++) {
          var lb = larr[k];
          if (!lb || lb._pineDeleted) continue;
          var x = xFor(toNum(lb.x));
          // 只渲染视口内的标签：视口外（左/右溢出）的 bar 标签不绘制，不 clamp 到边缘堆叠，与官方一致。
          // 相邻标签过密时跳过（防 11px 字体重叠/数据溢出画面），间隔阈值 ~16px。
          var cw = chartWidth();
          if (!isFinite(x) || x < 12 || x > cw - 4) continue;
          if (lastLabelX != null && x - lastLabelX < 16) continue;
          lastLabelX = x;
          // 官方语义：yloc.belowbar/abovebar = 紧贴 K 线下方/上方（像素级偏移，不随价格尺度浮动）
          var y = NaN;
          var rawY = toNum(lb.y);
          if (lb.yloc === "yloc.belowbar" || lb.yloc === "yloc.abovebar") {
            var ohlcv = window.__pineOHLCV;
            var barIdx = Math.round(toNum(lb.x));
            if (ohlcv && ohlcv.low && barIdx >= 0 && barIdx < ohlcv.low.length) {
              var barPrice = lb.yloc === "yloc.belowbar" ? ohlcv.low[barIdx] : ohlcv.high[barIdx];
              var barY = yFor(barPrice);
              if (isFinite(barY)) {
                y = lb.yloc === "yloc.belowbar" ? barY + 4 : barY - 4;
              }
            }
          }
          if (!isFinite(y)) y = yFor(rawY);
          if (!isFinite(x) || !isFinite(y)) continue;
          var txt = lb.text != null ? String(lb.text) : '';
          var below = lb.yloc === "yloc.belowbar";
          if (txt) {
            var t = svgEl('text', {
              x: x, y: y,
              fill: typeof lb.textcolor === 'string' && lb.textcolor ? lb.textcolor : '#2962ff',
              'font-size': '11px', 'font-family': 'Arial, sans-serif',
              'paint-order': 'stroke', stroke: 'rgba(255,255,255,0.5)', 'stroke-width': 3,
              'text-anchor': 'middle', 'dominant-baseline': below ? 'hanging' : 'alphabetic'
            });
            t.textContent = txt;
            draw.appendChild(t);
            any = true;
          }
          // 官方 label.style_none = 纯文字标签，不绘制圆点/边框
          var st = lb.style || '';
          if (String(st).indexOf("style_none") === -1) {
            var c = svgEl('circle', {
              cx: x, cy: y, r: 3,
              fill: typeof lb.color === 'string' && lb.color ? lb.color : '#2962ff'
            });
            draw.appendChild(c);
            any = true;
          }
        }
      }
    }

    // 方框
    if (sites.boxes) {
      for (var bno in sites.boxes) {
        var barr = sites.boxes[bno];
        if (!barr || !barr.length) continue;
        for (var m = 0; m < barr.length; m++) {
          var bx = barr[m];
          if (!bx || bx._pineDeleted) continue;
          var x1b = xFor(toNum(bx.left)), y1b = yFor(toNum(bx.top));
          var x2b = xFor(toNum(bx.right)), y2b = yFor(toNum(bx.bottom));
          if (!isFinite(x1b) || !isFinite(y1b) || !isFinite(x2b) || !isFinite(y2b)) continue;
          var rect = svgEl('rect', {
            x: Math.min(x1b, x2b), y: Math.min(y1b, y2b),
            width: Math.abs(x2b - x1b), height: Math.abs(y2b - y1b),
            fill: 'rgba(41,98,255,0.08)',
            stroke: typeof bx.color === 'string' && bx.color ? bx.color : '#2962ff',
            'stroke-width': 1, 'vector-effect': 'non-scaling-stroke'
          });
          draw.appendChild(rect);
          any = true;
        }
      }
    }

    // plot() 通道折线（EMA20 等）：与线/标签同一坐标映射，SVG 叠加画连续曲线，对齐官方
    var plSeries = window.__pinePlotSeries || {};
    var plStyles = window.__pinePlotStyles || {};
    for (var pti in plSeries) {
      var parr = plSeries[pti];
      if (!parr || !parr.length) continue;
      var pst = plStyles[pti] || {};
      var pts = [];
      var segments = [];
      var lastBarTime = NaN;
      var gapMs = periodMs((window.__pineCtx || {}).period || '1') * 2 || 180000;
      for (var pbi = 0; pbi < parr.length; pbi++) {
        var pv = parr[pbi];
        if (!isFinite(pv)) continue;
        var ppx = xFor(pbi), ppy = yFor(pv);
        if (!isFinite(ppx) || !isFinite(ppy)) continue;
        // 数据存在跨日 gap 时断开折线（如休市日加载到两段历史），避免在无数据区间
        // 拉出一条横跨的"直线"，与官方在连续数据下的表现一致。
        var bt = NaN;
        var _tt = (window.__pineOHLCV || {}).time || [];
        if (pbi < _tt.length) bt = _tt[pbi];
        if (isFinite(lastBarTime) && isFinite(bt) && Math.abs(bt - lastBarTime) > gapMs) {
          if (pts.length) { segments.push(pts); pts = []; }
        }
        if (isFinite(bt)) lastBarTime = bt;
        pts.push(ppx.toFixed(1) + ',' + ppy.toFixed(1));
      }
      if (pts.length) segments.push(pts);
      for (var segi = 0; segi < segments.length; segi++) {
        if (segments[segi].length < 2) continue;
        var poly = svgEl('polyline', {
          points: segments[segi].join(' '),
          fill: 'none',
          stroke: pst.color || '#2962ff',
          'stroke-width': (pst.linewidth || 1),
          'stroke-linejoin': 'round',
          'stroke-linecap': 'round'
        });
        draw.appendChild(poly);
        any = true;
      }
    }

    if (any) svg.appendChild(draw);
  }

  function schedule() {
    clearTimeout(schedule._t);
    schedule._t = setTimeout(render, TICK);
  }

  window.PineDrawings = {
    init: function (w, c) {
      widget = w;
      chart = c;
      var container = null;
      if (c && c._options && c._options.container) {
        try { container = typeof c._options.container === "string" ? document.getElementById(c._options.container) : c._options.container; } catch (e) {}
      }
      if (!container) {
        try { container = document.querySelector('#tv_chart_container, #chart'); } catch (e) {}
      }
      if (!container) {
        // 兜底：挂在 widget 容器内（classic 布局）
        var hosts = document.querySelectorAll('[id^="tv_chart_container"], .chart-container, .chart-markup-table');
        if (hosts.length) container = hosts[0];
      }
      if (container) {
        var cs = window.getComputedStyle ? window.getComputedStyle(container) : null;
        if (!cs || (cs.position !== "relative" && cs.position !== "absolute" && cs.position !== "fixed")) {
          container.style.position = "relative";
        }
      }
      ensureLayer(container);
      // 订阅库回调重绘
      try {
        var upd = c && c.onUpdate ? c.onUpdate() : null;
        if (upd && upd.subscribe) upd.subscribe(null, schedule);
      } catch (e) {}
      try {
        if (c && c.onVisibleRangeChanged) c.onVisibleRangeChanged().subscribe(null, schedule);
      } catch (e) {}
      try {
        if (c && c.onDataLoaded) c.onDataLoaded().subscribe(null, schedule);
      } catch (e) {}
      window.addEventListener('resize', schedule);
      render();
      setInterval(render, 1200);
    },
    render: render,
    force: render
  };
})();
