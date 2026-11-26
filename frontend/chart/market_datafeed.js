/**
 * MarketDatafeed —— 面向 TradingView Charting Library 的 Custom Datafeed
 *
 * 用法：
 *   const datafeed = MarketDatafeed(); // 自动识别 /tv、/chart 等反向代理前缀
 *   new TradingView.widget({
 *     symbol: "MOOMOO:US.QQQ",
 *     interval: "1D",
 *     datafeed: datafeed,
 *     library_path: "./charting_library/",
 *     ...
 *   });
 *
 * 实现：
 *   - getBars:       调用后端 GET /api/history，返回毫秒级时间戳的 OHLCV
 *   - subscribeBars: 建立 WebSocket /ws/live，收到 K 线推送后合并/追加到最后一根
 *   - unsubscribeBars: 关闭 WebSocket，释放资源
 *   - getQuotes/subscribeQuotes: 为 Trading Platform 模拟交易提供报价
 */
(function (global) {
  "use strict";

  function detectApiBase() {
    if (typeof location === "undefined") return "http://127.0.0.1:8001";
    var pathname = String(location.pathname || "");
    var marker = "/static/";
    var index = pathname.lastIndexOf(marker);
    var prefix = index >= 0 ? pathname.slice(0, index) : "";
    prefix = prefix.replace(/\/+$/, "");
    return String(location.origin || "") + prefix;
  }

  function createMarketDatafeed(options) {
    options = options || {};
    var apiBase = String(options.apiBase || detectApiBase()).replace(/\/+$/, "");
    var wsBase = String(options.wsBase || "").replace(/\/+$/, "") || apiBase.replace(/^http/, "ws");
    // 保留 extended_time 兼容参数；当前 moomoo 美股行情忽略该值
    var extendedTime = !!options.extendedTime;
    // K线回放模式：{ endTimeMs } 存在时 getBars 截断到回放终点、实时推送被抑制
    var replayMode = null;

    // 周期归一化。注意 TradingView 官方语义中 1M=1个月，而友好写法 1m=1分钟；
    // 因此不能先 toUpperCase()，否则两者会发生碰撞。
    function normalizeResolutionKey(r) {
      var raw = String(r || "").trim();
      if (raw === "1M" || raw === "M") return "M";
      var lower = raw.toLowerCase();
      if (lower === "d" || lower === "1d") return "D";
      if (lower === "w" || lower === "1w") return "W";
      if (lower === "1mo" || lower === "1mon" || lower === "month") return "M";
      var m = lower.match(/^(\d+)m$/);
      if (m) return String(parseInt(m[1], 10));
      var h = lower.match(/^(\d+)h$/);
      if (h) return String(parseInt(h[1], 10) * 60);
      return String(parseInt(raw, 10) || raw);
    }

    // 与 moomoo provider 支持集保持一致（OpenD 对 3/120/360/720 分钟历史请求会挂起，不列出）
    var supportedResolutions = ["1", "5", "15", "30", "60", "240", "1D", "1W", "1M"];
    var readyConfig = null;

    // 周期 -> 单根秒数（用于 countBack 换算）
    var resSpan = {
      "1": 60, "3": 180, "5": 300, "15": 900, "30": 1800, "60": 3600,
      "120": 7200, "240": 14400, "360": 21600, "720": 43200,
      "D": 86400, "1D": 86400, "W": 604800, "1W": 604800, "M": 2592000, "1M": 2592000
    };

    // 周期 -> 首次加载的最少回看窗口（秒）
    var lookbackSec = {
      "1": 7 * 86400,
      "3": 14 * 86400,
      "5": 30 * 86400,
      "15": 90 * 86400,
      "30": 180 * 86400,
      "60": 365 * 86400,
      "120": 365 * 86400,
      "240": 365 * 86400,
      "360": 2 * 365 * 86400,
      "720": 3 * 365 * 86400,
      "D": 5 * 365 * 86400,
      "1D": 5 * 365 * 86400,
      "W": 10 * 365 * 86400,
      "1W": 10 * 365 * 86400,
      "M": 20 * 365 * 86400,
      "1M": 20 * 365 * 86400
    };

    // subscriberUID -> { symbol, resolution, ws, retryTimer, closed, lastKey }
    // 实时更新回调钩子（可选）：每次实时K线合并/追加后调用
    var onLiveUpdate = (typeof options.onLiveUpdate === "function") ? options.onLiveUpdate : null;
    // 调试信息（可选，便于验证实时链路）
    var debug = (typeof options.debug === "object" && options.debug) ? options.debug : null;
    if (debug) debug.creation = { hasOnLive: typeof options.onLiveUpdate === "function" };
    var sockets = {};
    // listenerGUID -> { symbols, callback, timer }，供 Trading Platform 买卖按钮/订单票据使用。
    var quoteSubscribers = {};
    // key(symbol:resolution) -> 最近一次 subscribeBars 的 onRealtimeCallback
    // 供回放引擎 pushReplayBar 逐根追加 K 线
    var realtimeCbs = {};
    // symbol:resolution -> 最后一根 K 线（用于实时合并）
    var lastBarByKey = {};
    var lifecycleBound = [];
    var resumeTimer = null;
    var destroyed = false;
    if (debug) debug.writes = [];

    function writeLastBar(key, bar, label) {
      lastBarByKey[key] = bar;
      if (debug && debug.writes) {
        debug.writes.push({
          key: key,
          time: bar && bar.time,
          label: label,
          at: Date.now(),
          stack: (new Error()).stack.split("\n").slice(1, 4).join(" | ")
        });
      }
    }

    function keyOf(symbolInfo, resolution) {
      return (symbolInfo.ticker || symbolInfo.name) + ":" + resolution;
    }

    function apiGet(path, params) {
      var qs = new URLSearchParams(params || {}).toString();
      return fetch(apiBase + path + (qs ? "?" + qs : ""), {
        headers: { "Accept": "application/json" }
      }).then(function (resp) {
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        return resp.json();
      });
    }

    function quoteRow(symbol, price) {
      var p = Number(price);
      var exchange = String(symbol || "").split(":", 1)[0] || "";
      return {
        s: "ok",
        n: String(symbol),
        v: {
          lp: p,
          bid: p,
          ask: p,
          spread: 0,
          ch: 0,
          chp: 0,
          prev_close_price: p,
          short_name: String(symbol).split(":").pop(),
          exchange: exchange,
          description: String(symbol),
          original_name: String(symbol)
        }
      };
    }

    function publishQuote(symbol, price) {
      if (!isFinite(Number(price))) return;
      var row = quoteRow(symbol, Number(price));
      Object.keys(quoteSubscribers).forEach(function (guid) {
        var sub = quoteSubscribers[guid];
        if (!sub || sub.symbols.indexOf(symbol) < 0) return;
        try { sub.callback([row]); } catch (_) {}
      });
    }

    function defaultSymbolMeta(name) {
      return {
        name: name,
        ticker: name,
        description: name,
        type: "stock",
        session: "24x7",
        exchange: "",
        listed_exchange: "",
        timezone: "America/New_York",
        has_intraday: true,
        has_daily: true,
        has_weekly_and_monthly: true,
        supported_resolutions: supportedResolutions,
        pricescale: 100,
        minmov: 1,
        fractional: false,
        currency_code: "USD",
        volume_precision: 0,
        data_status: "streaming"
      };
    }

    var datafeed = {};

    // 搜索保护：TradingView 会在输入过程中高频调用 searchSymbols。
    // 这里先做短防抖/取消旧请求；真正的交易所限速保护和 stale cache 在服务器 Provider 层。
    var searchDebounceMs = Math.max(150, Number(options.searchDebounceMs || 280));
    var searchCacheTtlMs = Math.max(1000, Number(options.searchCacheTtlMs || 15000));
    var searchTimer = null;
    var searchGeneration = 0;
    var pendingSearch = null;
    var searchAbortController = null;
    var searchResultCache = new Map();

    function normalizeSearchRows(rows) {
      if (!Array.isArray(rows)) rows = [];
      return rows.map(function (row) {
        return {
          symbol: row.symbol || row.ticker || row.full_name || "",
          full_name: row.full_name || row.symbol || row.ticker || "",
          description: row.description || "",
          exchange: row.exchange || "",
          ticker: row.ticker || row.symbol || row.full_name || "",
          type: row.type || "stock"
        };
      }).filter(function (row) { return !!row.symbol; });
    }

    function searchCacheKey(userInput, exchange, symbolType) {
      return [String(exchange || "").toUpperCase(), String(symbolType || "").toLowerCase(), String(userInput || "").trim().toUpperCase()].join("|");
    }

    // 兼容旧接口：当前加密 Provider 不使用 extended_time。
    datafeed.setExtendedTime = function (v) {
      extendedTime = !!v;
      if (debug) debug.extendedTime = extendedTime;
      return extendedTime;
    };
    datafeed.isExtendedTime = function () { return extendedTime; };

    // 服务器数据源热切换时只更新 Datafeed 配置缓存，不重建页面。
    // 历史/实时请求使用显式 symbol 前缀，主图 setSymbol 后会自动退订旧 WS 并订阅新 Provider。
    datafeed.setServerDataSource = function (source, choices) {
      var selected = String(source || "").trim().toUpperCase();
      if (!selected) return;
      var rows = Array.isArray(choices) ? choices : [];
      var row = rows.find(function (item) {
        return String((item && item.value) || "").toUpperCase() === selected;
      });
      var exchange = row || { value: selected, name: selected, desc: selected + " Public Market Data" };
      if (readyConfig) readyConfig.exchanges = [exchange];
      if (debug) debug.selectedDataSource = selected;
    };

    // ---------------- K线回放模式 ----------------

    datafeed.setReplayMode = function (mode) {
      replayMode = mode ? { endTimeMs: Number(mode.endTimeMs) } : null;
      if (debug) debug.replayMode = replayMode;
      return replayMode;
    };

    // 回放引擎把下一根 K 线通过实时回调追加到图表
    datafeed.pushReplayBar = function (symbol, resolution, bar) {
      if (!bar) return false;
      var nres = normalizeResolutionKey(resolution);
      var key = symbol + ":" + nres;
      var cb = realtimeCbs[key];
      if (!cb) {
        // 兼容后端 ticker 与 chart().symbol() 不一致的情况
        for (var k in realtimeCbs) {
          if (!Object.prototype.hasOwnProperty.call(realtimeCbs, k) || !k) continue;
          var pos = k.lastIndexOf(":");
          if (pos >= 0 && normalizeResolutionKey(k.slice(pos + 1)) === nres) {
            cb = realtimeCbs[k];
            break;
          }
        }
      }
      if (!cb) return false;
      writeLastBar(key, bar, "replayPush");
      cb(bar);
      return true;
    };

    // ---------------- onReady ----------------

    function fallbackConfig() {
      return {
        supports_search: true,
        supports_group_request: false,
        supports_marks: false,
        supports_timescale_marks: false,
        supports_time: true,
        supported_resolutions: supportedResolutions.slice(),
        exchanges: [
          { value: "MOOMOO", name: "moomoo 美股", desc: "moomoo US Market Data" }
        ],
        symbols_types: [
          { name: "股票", value: "stock" }
        ]
      };
    }

    datafeed.onReady = function (callback) {
      if (readyConfig) {
        setTimeout(function () { callback(readyConfig); }, 0);
        return;
      }
      apiGet("/api/config")
        .then(function (cfg) {
          cfg = cfg || {};
          if (Array.isArray(cfg.supported_resolutions) && cfg.supported_resolutions.length) {
            supportedResolutions = cfg.supported_resolutions.map(String);
          }
          var fallback = fallbackConfig();
          readyConfig = {
            supports_search: cfg.supports_search !== false,
            supports_group_request: !!cfg.supports_group_request,
            supports_marks: !!cfg.supports_marks,
            supports_timescale_marks: !!cfg.supports_timescale_marks,
            supports_time: cfg.supports_time !== false,
            supported_resolutions: supportedResolutions.slice(),
            exchanges: Array.isArray(cfg.exchanges) && cfg.exchanges.length ? cfg.exchanges : fallback.exchanges,
            symbols_types: Array.isArray(cfg.symbols_types) && cfg.symbols_types.length ? cfg.symbols_types : fallback.symbols_types
          };
          callback(readyConfig);
        })
        .catch(function () {
          readyConfig = fallbackConfig();
          callback(readyConfig);
        });
    };

    // ---------------- searchSymbols ----------------

    datafeed.searchSymbols = function (userInput, exchange, symbolType, onResultReadyCallback) {
      var query = String(userInput || "").trim();
      var exchangeValue = String(exchange || "").trim();
      var typeValue = String(symbolType || "").trim();
      var cacheKey = searchCacheKey(query, exchangeValue, typeValue);

      // Every newer keystroke supersedes the previous one, including when this query can be
      // answered from the short browser cache. This prevents an older delayed request from
      // firing after the UI already moved on to a newer query.
      searchGeneration += 1;
      var generation = searchGeneration;
      if (searchTimer) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      if (pendingSearch && typeof pendingSearch.callback === "function") {
        try { pendingSearch.callback([]); } catch (_) {}
      }
      pendingSearch = null;
      if (searchAbortController && typeof searchAbortController.abort === "function") {
        try { searchAbortController.abort(); } catch (_) {}
        searchAbortController = null;
      }

      var cached = searchResultCache.get(cacheKey);
      if (cached && Date.now() - cached.at < searchCacheTtlMs) {
        onResultReadyCallback(cached.rows.slice());
        return;
      }

      pendingSearch = { generation: generation, callback: onResultReadyCallback };

      searchTimer = setTimeout(function () {
        searchTimer = null;
        if (!pendingSearch || pendingSearch.generation !== generation) return;
        pendingSearch = null;

        if (searchAbortController && typeof searchAbortController.abort === "function") {
          try { searchAbortController.abort(); } catch (_) {}
        }
        searchAbortController = (typeof AbortController !== "undefined") ? new AbortController() : null;
        var qs = new URLSearchParams({
          query: query,
          exchange: exchangeValue,
          type: typeValue,
          limit: "50"
        }).toString();
        var fetchOptions = { headers: { "Accept": "application/json" } };
        if (searchAbortController) fetchOptions.signal = searchAbortController.signal;

        fetch(apiBase + "/api/search?" + qs, fetchOptions)
          .then(function (resp) {
            if (!resp.ok) throw new Error("HTTP " + resp.status);
            return resp.json();
          })
          .then(function (rows) {
            if (generation !== searchGeneration) return;
            var normalized = normalizeSearchRows(rows);
            searchResultCache.set(cacheKey, { at: Date.now(), rows: normalized });
            onResultReadyCallback(normalized.slice());
          })
          .catch(function (err) {
            if (err && err.name === "AbortError") return;
            if (generation !== searchGeneration) return;
            // If an old browser-side result exists, keep using it instead of flashing empty.
            var stale = searchResultCache.get(cacheKey);
            onResultReadyCallback(stale ? stale.rows.slice() : []);
          });
      }, searchDebounceMs);
    };

    // ---------------- resolveSymbol ----------------

    datafeed.resolveSymbol = function (symbolName, onSymbolResolvedCallback, onResolveErrorCallback) {
      apiGet("/api/symbols", { symbol: symbolName })
        .then(function (data) {
          if (data && data.s === "ok") {
            onSymbolResolvedCallback(data);
            return;
          }
          if (typeof onResolveErrorCallback === "function") {
            onResolveErrorCallback((data && data.errmsg) || ("Unknown symbol: " + symbolName));
          } else {
            onSymbolResolvedCallback(defaultSymbolMeta(symbolName));
          }
        })
        .catch(function (err) {
          if (typeof onResolveErrorCallback === "function") {
            onResolveErrorCallback(String((err && err.message) || err || "Resolve symbol failed"));
          } else {
            onSymbolResolvedCallback(defaultSymbolMeta(symbolName));
          }
        });
    };

    // ---------------- Quotes（Trading Platform / Paper Trading） ----------------

    datafeed.getQuotes = function (symbols, onDataCallback, onErrorCallback) {
      var requested = Array.from(new Set((symbols || []).map(String).filter(Boolean)));
      if (!requested.length) {
        setTimeout(function () { onDataCallback([]); }, 0);
        return;
      }
      Promise.all(requested.map(function (symbol) {
        return apiGet("/api/paper/quote", { symbol: symbol })
          .then(function (data) {
            if (!data || data.s !== "ok" || !isFinite(Number(data.price))) {
              return { s: "error", n: symbol, v: { errmsg: (data && data.errmsg) || "Quote unavailable" } };
            }
            return quoteRow(symbol, Number(data.price));
          })
          .catch(function (err) {
            return { s: "error", n: symbol, v: { errmsg: String((err && err.message) || err || "Quote unavailable") } };
          });
      })).then(function (rows) {
        onDataCallback(rows);
      }).catch(function (err) {
        if (typeof onErrorCallback === "function") onErrorCallback(String((err && err.message) || err || "Quote request failed"));
      });
    };

    datafeed.subscribeQuotes = function (symbols, fastSymbols, onRealtimeCallback, listenerGUID) {
      var list = Array.from(new Set([].concat(symbols || [], fastSymbols || []).map(String).filter(Boolean)));
      datafeed.unsubscribeQuotes(listenerGUID);
      var sub = { symbols: list, callback: onRealtimeCallback, timer: null, refresh: null };
      quoteSubscribers[listenerGUID] = sub;
      function refresh() {
        if (!quoteSubscribers[listenerGUID]) return;
        datafeed.getQuotes(list, function (rows) {
          if (!quoteSubscribers[listenerGUID]) return;
          try { onRealtimeCallback(rows); } catch (_) {}
        }, function () { /* keep last quote */ });
      }
      sub.refresh = refresh;
      refresh();
      // Current chart quotes are pushed directly by WebSocket below. This slower poll is a
      // fallback for symbols requested by the order ticket/watchlist but not currently charted.
      sub.timer = setInterval(refresh, 5000);
    };

    datafeed.unsubscribeQuotes = function (listenerGUID) {
      var sub = quoteSubscribers[listenerGUID];
      if (!sub) return;
      if (sub.timer) clearInterval(sub.timer);
      delete quoteSubscribers[listenerGUID];
    };

    // ---------------- getBars（历史 K 线） ----------------

    datafeed.getBars = function (symbolInfo, resolution, periodParams, onHistoryCallback, onErrorCallback) {
      if (debug) {
        debug.getBarsCalls = (debug.getBarsCalls || 0) + 1;
        debug.getBarsReq = {
          symbol: symbolInfo.ticker || symbolInfo.name,
          resolution: resolution,
          extended_time: extendedTime ? 1 : 0
        };
      }
      var to = periodParams.to || Math.floor(Date.now() / 1000);
      var from = periodParams.from || 0;
      var countBack = Math.max(0, Number(periodParams.countBack || 0));
      var nres = normalizeResolutionKey(resolution);
      var spanSec = resSpan[nres] || resSpan[resolution] || 86400;
      var floor = lookbackSec[nres] || lookbackSec[resolution] || spanSec;

      // 非回放模式：给足历史覆盖最近 2 个交易日（休市时也能取到最近交易日完整数据，
      // 1min 当天 390 根、5min 78 根），让 Pine 计数标签按当天全部 bar 计算，与官方一致。
      // countBack=0 走服务端分页历史，返回范围内全部 bar，避免 get_cur_kline 条数截断。
      if (!replayMode) {
        var wantSec2 = Math.max(spanSec * 600, 48 * 3600);
        if (!from || (to - from) < wantSec2) from = Math.max(0, to - wantSec2);
        countBack = 0;
      }

      // 仅作为后端不支持 countBack 时的兼容兜底；正式数量由服务端负责补足。
      if (!from && countBack) {
        from = to - countBack * spanSec;
      }

      // 回放模式：把整个请求窗口平移到回放游标之前，而不是只把 `to` 截断。
      // 指标在 resetData 后有时会用“当前真实时间”的 from/to 且 countBack=0；旧逻辑会把
      // 这种请求压缩成 1 根 K 线，导致 MACD/EMA/RSI 等窗格存在却没有曲线。
      // 此外 /api/history 的 `to` 是右开区间，所以要用 end+1 秒才能包含游标所在 K 线。
      if (replayMode) {
        var replayEndSec = Math.floor(replayMode.endTimeMs / 1000);
        var replayExclusiveTo = replayEndSec + 1;
        var originalFrom = Number(from || 0);
        var originalTo = Number(to || 0);
        var requestedSpan = (originalFrom > 0 && originalTo > originalFrom)
          ? (originalTo - originalFrom)
          : Math.max(floor, spanSec * Math.max(countBack || 0, 300));
        // 新建指标可能发出 from=0/countBack=0 或基于“当前真实时间”的首次历史请求。
        // 回放模式下统一把请求锚定到游标，并限制到一个有意义的回看窗口，避免
        // 因 1970->now 的超大跨度导致 Provider 分页耗尽后仍拿不到可计算数据。
        var maxReplaySpan = Math.max(floor, spanSec * Math.max(countBack || 0, 5000));
        requestedSpan = Math.max(spanSec, Math.min(requestedSpan, maxReplaySpan));
        if (countBack > 0) requestedSpan = Math.max(requestedSpan, countBack * spanSec);

        if (to > replayExclusiveTo) {
          to = replayExclusiveTo;
          from = Math.max(0, to - requestedSpan);
        } else if (from <= 0 || from >= to) {
          from = Math.max(0, to - requestedSpan);
        }
        if (to > replayExclusiveTo) to = replayExclusiveTo;
        if (from >= to) {
          from = Math.max(0, to - Math.max(floor, requestedSpan));
        }
      }

      apiGet("/api/history", {
        symbol: symbolInfo.ticker || symbolInfo.name,
        resolution: resolution,
        from: Math.floor(from),
        to: Math.floor(to),
        countback: countBack,
        extended_time: extendedTime ? 1 : 0
      }).then(function (data) {
        if (data && data.s === "error") {
          // 后端返回 Provider 业务/网络错误：按字符串传给图表库
          onErrorCallback(data.errmsg || "Unknown error");
          return;
        }
        if (!data || data.s === "no_data" || data.s !== "ok" || !data.t || !data.t.length) {
          var nextTime = data && (data.nextTime != null ? data.nextTime : data.next_time);
          if (nextTime != null && isFinite(Number(nextTime))) {
            // 这套图表库把 nextTime 当作秒，内部再乘 1000。接口返回的就是秒。
            onHistoryCallback([], { noData: false, nextTime: Number(nextTime) });
          } else {
            onHistoryCallback([], { noData: true });
          }
          return;
        }
        var bars = [];
        for (var i = 0; i < data.t.length; i++) {
          if (replayMode && data.t[i] > replayMode.endTimeMs) continue;
          bars.push({
            time: data.t[i],
            open: data.o[i],
            high: data.h[i],
            low: data.l[i],
            close: data.c[i],
            volume: data.v[i]
          });
        }
        bars.sort(function (a, b) { return a.time - b.time; });
        if (!bars.length) {
          onHistoryCallback([], { noData: true });
          return;
        }
        if (!replayMode) {
          writeLastBar(keyOf(symbolInfo, resolution), Object.assign({}, bars[bars.length - 1]), "getBars");
        }
        if (debug) {
          debug.setBy = {
            key: keyOf(symbolInfo, resolution),
            lastTime: bars[bars.length - 1].time,
            n: bars.length,
            first: bars[0].time,
            to: to,
            from: from
          };
        }
        onHistoryCallback(bars, { noData: false });
      }).catch(function (err) {
        // 图表库要求 onErrorCallback 传字符串
        onErrorCallback((err && err.message) ? err.message : String(err || "Unknown error"));
      });
    };

    // ---------------- 实时 K 线更新 ----------------

    function applyRealtimeBar(key, bar, onRealtimeCallback) {
      var prev = lastBarByKey[key];
      if (debug) {
        debug.applied = (debug.applied || 0) + 1;
        debug.hasPrev = !!prev;
        debug.onLiveSet = typeof onLiveUpdate === "function";
        debug.lastKey = key;
        debug.prevTime = prev ? prev.time : null;
        debug.barTime = bar.time;
      }
      try {
        if (!prev || bar.time > prev.time) {
          // 新的一根K线：追加
          if (debug) debug.relation = "append";
          writeLastBar(key, bar, "append");
          if (onLiveUpdate) {
            onLiveUpdate(bar);
            if (debug) debug.onLiveCalls = (debug.onLiveCalls || 0) + 1;
          }
          onRealtimeCallback(bar);
        } else if (bar.time === prev.time) {
          // TradingView 对相同 time 的实时 bar 采用“整根替换”，不是字段合并。
          // 服务端必须发送当前完整 OHLCV；这样服务器纠正 high/low 时客户端也能同步。
          if (debug) debug.relation = "replace";
          var replacement = Object.assign({}, bar);
          writeLastBar(key, replacement, "replace");
          if (onLiveUpdate) {
            onLiveUpdate(replacement);
            if (debug) debug.onLiveCalls = (debug.onLiveCalls || 0) + 1;
          }
          onRealtimeCallback(replacement);
        } else {
          if (debug) debug.relation = "stale";
        }
      } catch (e) {
        if (debug) debug.error = String((e && e.stack) || e);
      }
      // 过期推送：忽略
    }

    // ---------------- subscribeBars（WebSocket 实时推送） ----------------

    datafeed.subscribeBars = function (symbolInfo, resolution, onRealtimeCallback, subscriberUID, onResetCacheNeededCallback) {
      var symbol = symbolInfo.ticker || symbolInfo.name;
      var uid = subscriberUID || (symbol + ":" + resolution);
      if (debug) {
        debug.subscribeCalls = (debug.subscribeCalls || 0) + 1;
        debug.sub = {
          symbol: symbol, resolution: resolution, uid: uid,
          extended_time: extendedTime ? 1 : 0
        };
      }
      if (sockets[uid]) return;

      var state = {
        symbol: symbol,
        resolution: resolution,
        extendedTime: extendedTime,
        ws: null,
        retryTimer: null,
        subscribeTimer: null,
        closed: false,
        lastKey: symbol + ":" + resolution,
        openedOnce: false,
        needsCacheReset: false,
        manualReconnect: false,
        connect: null
      };
      sockets[uid] = state;
      realtimeCbs[state.lastKey] = onRealtimeCallback;
      realtimeCbs[symbol + ":" + normalizeResolutionKey(resolution)] = onRealtimeCallback;

      function scheduleRetry() {
        if (state.closed) return;
        state.retryTimer = setTimeout(connect, 3000);
      }

      function connect() {
        if (state.closed) return;
        var url = wsBase + "/ws/live?symbol=" + encodeURIComponent(state.symbol) +
          "&resolution=" + encodeURIComponent(state.resolution) +
          "&extended_time=" + (state.extendedTime ? 1 : 0);
        var ws;
        try {
          ws = new WebSocket(url);
        } catch (e) {
          scheduleRetry();
          return;
        }
        state.ws = ws;

        ws.onopen = function () {
          if (state.openedOnce) state.needsCacheReset = true;
          state.openedOnce = true;
          try {
            ws.send(JSON.stringify({
              action: "subscribe",
              symbol: state.symbol,
              resolution: state.resolution,
              extended_time: state.extendedTime ? 1 : 0
            }));
          } catch (e) { /* ignore */ }
        };

        ws.onmessage = function (evt) {
          var data = evt.data;
          if (debug) { debug.messages = (debug.messages || 0) + 1; debug.dataType = typeof data; }
          // 兼容字符串与 Blob 两种帧格式
          if (typeof data === "string") {
            handleWsMessage(data);
          } else if (data instanceof Blob) {
            data.text().then(handleWsMessage).catch(function () { /* ignore */ });
          }
        };

        function handleWsMessage(raw) {
          var msg;
          try { msg = JSON.parse(raw); } catch (e) { return; }
          if (!msg) return;
          if (msg.type === "kline") {
            // 回放模式期间抑制实时推送，避免真实K线与回放K线混在一起
            if (replayMode) return;
            if (debug) { debug.klines = (debug.klines || 0) + 1; debug.lastKline = msg; }
            applyRealtimeBar(state.lastKey, {
              time: msg.time,
              open: msg.open,
              high: msg.high,
              low: msg.low,
              close: msg.close,
              volume: msg.volume
            }, onRealtimeCallback);
            publishQuote(state.symbol, msg.close);
          } else if (msg.type === "subscribed" && msg.ok === false) {
            if (msg.retryable === false) {
              state.closed = true;
              if (state.subscribeTimer) { clearInterval(state.subscribeTimer); state.subscribeTimer = null; }
              try { if (state.ws) state.ws.close(); } catch (e) { /* ignore */ }
              return;
            }
            // 网关暂不可达/无订阅权限：每隔 10 秒重试一次订阅
            if (state.closed) return;
            clearInterval(state.subscribeTimer);
            state.subscribeTimer = setInterval(function () {
              if (state.closed) return;
              if (state.ws && state.ws.readyState === WebSocket.OPEN) {
                try {
                  state.ws.send(JSON.stringify({
                    action: "subscribe",
                    symbol: state.symbol,
                    resolution: state.resolution,
                    extended_time: state.extendedTime ? 1 : 0
                  }));
                } catch (e) { /* ignore */ }
              }
            }, 10000);
          } else if (msg.type === "subscribed" && msg.ok === true) {
            if (state.subscribeTimer) { clearInterval(state.subscribeTimer); state.subscribeTimer = null; }
            if (state.needsCacheReset) {
              state.needsCacheReset = false;
              try { onResetCacheNeededCallback(); } catch (e) { /* ignore */ }
            }
          }
        }

        ws.onclose = function () {
          state.ws = null;
          if (state.subscribeTimer) { clearInterval(state.subscribeTimer); state.subscribeTimer = null; }
          if (state.manualReconnect) {
            state.manualReconnect = false;
            return;
          }
          if (!state.closed) scheduleRetry();
        };

        ws.onerror = function () {
          try { ws.close(); } catch (e) { /* ignore */ }
        };
      }

      state.connect = connect;
      connect();
    };

    function pageCanNetwork() {
      try {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
      } catch (e) { /* assume usable */ }
      return true;
    }

    function resumeRealtimeConnections() {
      if (destroyed || !pageCanNetwork()) return;
      Object.keys(sockets).forEach(function (uid) {
        var state = sockets[uid];
        if (!state || state.closed) return;
        if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
        if (state.subscribeTimer) { clearInterval(state.subscribeTimer); state.subscribeTimer = null; }
        state.needsCacheReset = true;
        var oldWs = state.ws;
        state.ws = null;
        if (oldWs) {
          state.manualReconnect = true;
          try { oldWs.close(); } catch (e) { state.manualReconnect = false; }
        }
        setTimeout(function () {
          if (!state.closed && !destroyed && pageCanNetwork() && typeof state.connect === "function") state.connect();
        }, 80);
      });
      // 交易报价轮询在手机后台可能被冻结；恢复后立即补一次。
      Object.keys(quoteSubscribers).forEach(function (guid) {
        var sub = quoteSubscribers[guid];
        if (!sub || typeof sub.refresh !== "function") return;
        try { sub.refresh(); } catch (e) {}
      });
    }

    function scheduleResume(reason) {
      if (destroyed) return;
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = setTimeout(function () {
        resumeTimer = null;
        resumeRealtimeConnections();
      }, reason === "online" ? 500 : 900);
    }

    function bindLifecycle() {
      if (typeof document !== "undefined" && document.addEventListener) {
        var onVisibility = function () { if (document.visibilityState === "visible") scheduleResume("visible"); };
        document.addEventListener("visibilitychange", onVisibility);
        lifecycleBound.push([document, "visibilitychange", onVisibility]);
      }
      if (typeof global !== "undefined" && global.addEventListener) {
        var onOnline = function () { scheduleResume("online"); };
        var onPageShow = function () { scheduleResume("pageshow"); };
        global.addEventListener("online", onOnline);
        global.addEventListener("pageshow", onPageShow);
        lifecycleBound.push([global, "online", onOnline], [global, "pageshow", onPageShow]);
      }
    }

    // ---------------- unsubscribeBars（释放 WebSocket） ----------------

    datafeed.unsubscribeBars = function (subscriberUID) {
      var state = sockets[subscriberUID];
      if (!state) return;
      state.closed = true;
      if (state.retryTimer) { clearTimeout(state.retryTimer); state.retryTimer = null; }
      if (state.subscribeTimer) { clearInterval(state.subscribeTimer); state.subscribeTimer = null; }
      if (state.ws) {
        try { state.ws.close(); } catch (e) { /* ignore */ }
        state.ws = null;
      }
      delete sockets[subscriberUID];
      delete realtimeCbs[subscriberUID];
      if (state.lastKey && state.lastKey !== subscriberUID) {
        delete realtimeCbs[state.lastKey];
      }
      delete realtimeCbs[state.symbol + ":" + normalizeResolutionKey(state.resolution)];
    };

    datafeed.resume = function () { scheduleResume("manual"); };

    datafeed.destroy = function () {
      destroyed = true;
      if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null; }
      lifecycleBound.forEach(function (entry) {
        try { entry[0].removeEventListener(entry[1], entry[2]); } catch (e) {}
      });
      lifecycleBound.length = 0;
      Object.keys(sockets).forEach(function (uid) {
        try { datafeed.unsubscribeBars(uid); } catch (e) {}
      });
      Object.keys(quoteSubscribers).forEach(function (guid) {
        try { datafeed.unsubscribeQuotes(guid); } catch (e) {}
      });
    };

    // ---------------- getServerTime ----------------

    datafeed.getServerTime = function (callback) {
      apiGet("/api/time").then(function (t) {
        callback(typeof t === "number" ? t : Math.floor(Date.now() / 1000));
      }).catch(function () {
        callback(Math.floor(Date.now() / 1000));
      });
    };

    bindLifecycle();
    return datafeed;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = createMarketDatafeed;
  }
  global.MarketDatafeed = createMarketDatafeed;
})(typeof window !== "undefined" ? window : globalThis);
