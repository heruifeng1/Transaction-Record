(function (global) {
  "use strict";

  function formatPrice(price, chart) {
    var value = Number(price);
    if (!Number.isFinite(value)) return String(price == null ? "" : price);
    var fallback = value.toFixed(2);
    try {
      var formatter = null;
      if (chart && typeof chart.getSeries === "function") {
        var series = chart.getSeries();
        if (series && typeof series.priceFormatter === "function") formatter = series.priceFormatter();
      }
      if (!formatter && chart && typeof chart.priceFormatter === "function") formatter = chart.priceFormatter();
      var out = formatter && typeof formatter.format === "function" ? formatter.format(value) : null;
      return out || fallback;
    } catch (e) {
      return fallback;
    }
  }

  function conditionText(value) {
    if (value === "above") return "高于";
    if (value === "below") return "低于";
    return "穿越";
  }

  function frequencyText(value) {
    return value === "repeat" ? "重复" : "一次";
  }

  function createController(options) {
    options = options || {};
    var apiBase = String(options.apiBase || "").replace(/\/$/, "");
    var getWidget = typeof options.getWidget === "function" ? options.getWidget : function () { return global.tvWidget; };
    var onCountChanged = typeof options.onCountChanged === "function" ? options.onCountChanged : function () {};
    var pollMs = Math.max(1000, Number(options.pollMs || 2500));

    var widget = null;
    var chart = null;
    var lastPlusClickPrice = null;
    var lastTickPrice = null;
    var currentSymbol = "";
    var alerts = new Map();
    var shapeToAlert = new Map();
    var alertToShape = new Map();
    var suppressRemove = new Set();
    var destroyed = false;
    var eventTimer = null;
    var syncTimer = null;
    var pendingPriceTimers = new Map();
    var bound = [];
    var domBound = [];
    var resumeTimer = null;
    var resumeGeneration = 0;

    function pageCanNetwork() {
      try {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
        if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
      } catch (e) { /* assume usable */ }
      return true;
    }

    function wait(ms) {
      return new Promise(function (resolve) { setTimeout(resolve, Math.max(0, Number(ms || 0))); });
    }

    function isTransientFetchError(err) {
      var message = String((err && err.message) || err || "");
      return !!(err && err.name === "TypeError") || /failed to fetch|networkerror|network error|load failed|internet disconnected|network request failed/i.test(message);
    }

    function json(url, init) {
      init = init || {};
      var headers = Object.assign({ "Accept": "application/json" }, init.headers || {});
      if (init.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
      return fetch(apiBase + url, Object.assign({}, init, { headers: headers })).then(function (res) {
        return res.text().then(function (text) {
          var data = {};
          try { data = text ? JSON.parse(text) : {}; } catch (e) { data = {}; }
          if (!res.ok || data.s === "error") throw new Error(data.errmsg || data.error || ("HTTP " + res.status));
          return data;
        });
      });
    }

    // 仅用于幂等 GET 同步。POST/PATCH/DELETE 不自动重试，避免响应丢失时重复创建/修改。
    function jsonGetWithRetry(url, attempts) {
      attempts = Math.max(1, Number(attempts || 1));
      var delays = [650, 1400, 2800];
      function run(index) {
        if (!pageCanNetwork()) return Promise.reject(new Error("PAGE_NOT_READY"));
        return json(url).catch(function (err) {
          if (!isTransientFetchError(err) || index + 1 >= attempts) throw err;
          return wait(delays[Math.min(index, delays.length - 1)]).then(function () { return run(index + 1); });
        });
      }
      return run(0);
    }

    function activeWidget() { return widget || getWidget(); }
    function activeChart() {
      var w = activeWidget();
      try {
        if (w && typeof w.activeChart === "function") return w.activeChart();
        if (w && typeof w.chart === "function") return w.chart();
      } catch (e) { /* ignore */ }
      return chart;
    }

    function notice(title, body) {
      var w = activeWidget();
      try {
        if (global.__paperBroker && typeof global.__paperBroker.notify === "function") {
          global.__paperBroker.notify(String(title || "警报"), String(body || ""), 1);
          return;
        }
      } catch (e0) { /* fall through */ }
      try {
        if (w && typeof w.showNoticeDialog === "function") {
          w.showNoticeDialog({ title: String(title || "警报"), body: String(body || ""), callback: function () {} });
        }
      } catch (e1) { /* silent */ }
    }

    function confirmNative(title, body, mainText, cancelText) {
      return new Promise(function (resolve) {
        var w = activeWidget();
        if (!w || typeof w.showConfirmDialog !== "function") {
          notice("警报设置", "当前 TradingView 原生确认对话框尚未就绪，请稍后重试。");
          resolve(false);
          return;
        }
        try {
          w.showConfirmDialog({
            title: String(title || "警报设置"),
            body: String(body || ""),
            callback: function (confirmed) { resolve(!!confirmed); }
          });
        } catch (e0) {
          // v31.1.0 public API primarily uses DialogParams; some compatible
          // Trading Platform builds expose the Promise signature on the host.
          try {
            var maybe = w.showConfirmDialog(String(title || "警报设置"), String(body || ""), mainText || "确定", cancelText || "取消");
            if (maybe && typeof maybe.then === "function") maybe.then(function (x) { resolve(!!x); }).catch(function () { resolve(false); });
            else resolve(false);
          } catch (e1) { resolve(false); }
        }
      });
    }

    function alertLabel(row) {
      return "警报 · " + conditionText(row.condition) + " · " + frequencyText(row.frequency) + (row.enabled === false ? " · 已暂停" : "");
    }

    function countActive() {
      var n = 0;
      alerts.forEach(function (row) { if (row && row.enabled !== false) n++; });
      return n;
    }

    function notifyCount() {
      try { onCountChanged(countActive(), alerts.size); } catch (e) { /* ignore */ }
    }

    function removeShapeByAlert(alertId) {
      var id = alertToShape.get(String(alertId));
      if (id == null) return;
      var c = activeChart();
      suppressRemove.add(String(id));
      try { if (c && typeof c.removeEntity === "function") c.removeEntity(id); } catch (e) { /* ignore */ }
      setTimeout(function () { suppressRemove.delete(String(id)); }, 250);
      alertToShape.delete(String(alertId));
      shapeToAlert.delete(String(id));
    }

    function createOrUpdateShape(row) {
      var c = activeChart();
      if (!c || !row || !row.id) return Promise.resolve(null);
      var existingId = alertToShape.get(String(row.id));
      if (existingId != null) {
        try {
          var existing = c.getShapeById(existingId);
          if (existing) {
            var pts = typeof existing.getPoints === "function" ? existing.getPoints() : [];
            var oldPrice = pts && pts[0] ? Number(pts[0].price) : NaN;
            if (Number.isFinite(oldPrice) && Math.abs(oldPrice - Number(row.price)) > Math.max(1e-12, Math.abs(Number(row.price)) * 1e-10)) {
              if (typeof existing.setPoints === "function") existing.setPoints([{ price: Number(row.price) }]);
            }
            if (typeof existing.setProperties === "function") existing.setProperties({ text: alertLabel(row), visible: row.enabled !== false });
            return Promise.resolve(existingId);
          }
        } catch (e0) { /* recreate */ }
        alertToShape.delete(String(row.id));
        shapeToAlert.delete(String(existingId));
      }
      if (row.enabled === false) return Promise.resolve(null);
      return Promise.resolve(c.createShape(
        { price: Number(row.price) },
        {
          shape: "horizontal_line",
          text: alertLabel(row),
          disableSave: true,
          showInObjectsTree: true,
          lock: false,
          overrides: {
            linecolor: "#f6a623",
            linewidth: 2,
            linestyle: 1,
            showPrice: true,
            textcolor: "#f6a623"
          }
        }
      )).then(function (shapeId) {
        alertToShape.set(String(row.id), shapeId);
        shapeToAlert.set(String(shapeId), String(row.id));
        return shapeId;
      }).catch(function () { return null; });
    }

    function syncRows(rows) {
      rows = Array.isArray(rows) ? rows : [];
      var next = new Map();
      rows.forEach(function (row) { if (row && row.id) next.set(String(row.id), row); });
      Array.from(alerts.keys()).forEach(function (id) {
        if (!next.has(id)) removeShapeByAlert(id);
      });
      alerts = next;
      var tasks = [];
      alerts.forEach(function (row, id) {
        if (row.enabled === false) {
          removeShapeByAlert(id);
          return;
        }
        tasks.push(createOrUpdateShape(row));
      });
      notifyCount();
      return Promise.all(tasks);
    }

    function syncAlerts(options) {
      options = options || {};
      var showError = !!options.showError;
      var attempts = Math.max(1, Number(options.attempts || 1));
      if (destroyed || !pageCanNetwork()) return Promise.resolve(Array.from(alerts.values()));
      var c = activeChart();
      var symbol = "";
      try { symbol = c && typeof c.symbol === "function" ? String(c.symbol() || "") : currentSymbol; } catch (e) { symbol = currentSymbol; }
      if (!symbol) return Promise.resolve([]);
      currentSymbol = symbol;
      return jsonGetWithRetry("/api/alerts?symbol=" + encodeURIComponent(symbol) + "&include_disabled=1", attempts)
        .then(function (data) {
          return syncRows(data.alerts || []).then(function () { return data.alerts || []; });
        })
        .catch(function (err) {
          // 手机从后台恢复时的 Failed to fetch 属于瞬时连接恢复，不向用户弹错误。
          if (showError && pageCanNetwork() && !isTransientFetchError(err) && String((err && err.message) || err) !== "PAGE_NOT_READY") {
            notice("警报同步失败", String((err && err.message) || err || "未知错误"));
          }
          return Array.from(alerts.values());
        });
    }

    function createAlert(price, condition, frequency) {
      var c = activeChart();
      var symbol = "";
      try { symbol = c && typeof c.symbol === "function" ? String(c.symbol() || "") : currentSymbol; } catch (e) { symbol = currentSymbol; }
      if (!symbol) return Promise.reject(new Error("当前图表品种不可用"));
      var formatted = formatPrice(price, c);
      var body = [
        "品种：" + symbol,
        "价格：" + formatted,
        "条件：" + conditionText(condition),
        "触发：" + frequencyText(frequency),
        "",
        "警报由服务器持续监听，关闭网页后仍会生效。"
      ].join("\n");
      return confirmNative("创建价格警报", body, "创建", "取消").then(function (ok) {
        if (!ok) return null;
        return json("/api/alerts", {
          method: "POST",
          body: JSON.stringify({ symbol: symbol, price: Number(price), condition: condition, frequency: frequency, enabled: true })
        }).then(function (data) {
          var row = data.alert;
          if (row) {
            alerts.set(String(row.id), row);
            createOrUpdateShape(row);
            notifyCount();
            notice("价格警报已创建", conditionText(row.condition) + " " + formatPrice(row.price, c) + " · " + frequencyText(row.frequency));
          }
          return row || null;
        });
      });
    }

    function patchAlert(alertId, patch, silent) {
      var row = alerts.get(String(alertId));
      if (!row) return Promise.reject(new Error("警报不存在"));
      return json("/api/alerts/" + encodeURIComponent(alertId), { method: "PATCH", body: JSON.stringify(patch || {}) })
        .then(function (data) {
          if (data.alert) alerts.set(String(alertId), data.alert);
          var updated = alerts.get(String(alertId));
          if (updated && updated.enabled !== false) createOrUpdateShape(updated);
          else removeShapeByAlert(alertId);
          notifyCount();
          if (!silent) notice("警报设置已更新", alertLabel(updated || row));
          return updated || row;
        });
    }

    function deleteAlert(alertId, ask) {
      var row = alerts.get(String(alertId));
      if (!row) return Promise.resolve(false);
      var c = activeChart();
      var confirmPromise = ask === false ? Promise.resolve(true) : confirmNative(
        "删除价格警报",
        "确定删除 " + (row.symbol || "") + " @ " + formatPrice(row.price, c) + " 的价格警报吗？",
        "删除",
        "取消"
      );
      return confirmPromise.then(function (ok) {
        if (!ok) return false;
        return json("/api/alerts/" + encodeURIComponent(alertId), { method: "DELETE" }).then(function () {
          removeShapeByAlert(alertId);
          alerts.delete(String(alertId));
          notifyCount();
          return true;
        });
      });
    }

    function updatePriceFromShape(shapeId) {
      var alertId = shapeToAlert.get(String(shapeId));
      if (!alertId) return;
      var c = activeChart();
      try {
        var shape = c && c.getShapeById(shapeId);
        var pts = shape && typeof shape.getPoints === "function" ? shape.getPoints() : [];
        var price = pts && pts[0] ? Number(pts[0].price) : NaN;
        if (!Number.isFinite(price) || price <= 0) return;
        if (pendingPriceTimers.has(String(alertId))) clearTimeout(pendingPriceTimers.get(String(alertId)));
        pendingPriceTimers.set(String(alertId), setTimeout(function () {
          pendingPriceTimers.delete(String(alertId));
          patchAlert(alertId, { price: price }, true).catch(function (err) {
            notice("警报价格更新失败", String((err && err.message) || err || "未知错误"));
            syncAlerts();
          });
        }, 180));
      } catch (e) { /* ignore */ }
    }

    function ackEvents(ids) {
      if (!ids.length) return Promise.resolve();
      return json("/api/alerts/events/ack", { method: "POST", body: JSON.stringify({ ids: ids }) }).catch(function () {});
    }

    function pollEvents() {
      if (destroyed || !pageCanNetwork()) return;
      jsonGetWithRetry("/api/alerts/events?unread=1&limit=20", 2).then(function (data) {
        var rows = Array.isArray(data.events) ? data.events : [];
        if (!rows.length) return;
        var ids = [];
        rows.forEach(function (event) {
          if (!event || !event.id) return;
          ids.push(String(event.id));
          var row = alerts.get(String(event.alertId));
          var body = (event.symbol || "") + "\n" + conditionText(event.condition) + "警报 " + formatPrice(event.alertPrice, activeChart()) + "\n触发价 " + formatPrice(event.marketPrice, activeChart());
          notice("价格警报触发", body);
          if (row && row.frequency !== "repeat") {
            row.enabled = false;
            alerts.set(String(row.id), row);
            removeShapeByAlert(row.id);
          }
        });
        notifyCount();
        ackEvents(ids);
      }).catch(function () { /* keep polling silently */ });
    }

    function showSummary() {
      var c = activeChart();
      var rows = Array.from(alerts.values());
      if (!rows.length) {
        notice("价格警报", "当前品种没有价格警报。可点击价格轴的 + 号，在原生菜单中创建。 ");
        return;
      }
      var lines = rows.slice(0, 12).map(function (row) {
        return (row.enabled === false ? "○ " : "● ") + conditionText(row.condition) + " " + formatPrice(row.price, c) + " · " + frequencyText(row.frequency);
      });
      if (rows.length > 12) lines.push("… 共 " + rows.length + " 条");
      notice("当前品种价格警报", lines.join("\n"));
    }

    function addCurrent() {
      var price = Number(lastTickPrice);
      if (!Number.isFinite(price) || price <= 0) {
        notice("添加价格警报", "实时价格尚未就绪。也可以点击价格轴的 + 号，在目标价格处创建警报。 ");
        return Promise.resolve(null);
      }
      return createAlert(price, "cross", "once").catch(function (err) {
        notice("创建警报失败", String((err && err.message) || err || "未知错误"));
        return null;
      });
    }

    function makeChoice(actionsFactory, price, condition, frequency, suffix) {
      return actionsFactory.createAction({
        actionId: "price-alert-create-" + condition + "-" + frequency + "-" + suffix,
        label: conditionText(condition) + " · " + frequencyText(frequency),
        onExecute: function () {
          createAlert(price, condition, frequency).catch(function (err) {
            notice("创建警报失败", String((err && err.message) || err || "未知错误"));
          });
        }
      });
    }

    var contextMenu = {
      items_processor: function (items, actionsFactory, params) {
        var out = Array.prototype.slice.call(items || []);
        var c = activeChart();
        var detail = params && params.detail;
        if (detail && detail.type === "shape") {
          var alertId = shapeToAlert.get(String(detail.id));
          var row = alertId && alerts.get(String(alertId));
          if (row) {
            var shapeId = detail.id;
            var condItems = ["cross", "above", "below"].map(function (condition) {
              return actionsFactory.createAction({
                actionId: "price-alert-cond-" + condition,
                label: conditionText(condition) + (row.condition === condition ? "  ✓" : ""),
                onExecute: function () { patchAlert(alertId, { condition: condition }, false).catch(function (err) { notice("警报设置失败", String(err.message || err)); }); }
              });
            });
            var settings = actionsFactory.createAction({
              actionId: "price-alert-settings",
              label: "警报设置 · " + conditionText(row.condition) + " · " + frequencyText(row.frequency),
              subItems: condItems.concat([
                actionsFactory.createSeparator(),
                actionsFactory.createAction({
                  actionId: "price-alert-frequency-toggle",
                  label: (row.frequency === "repeat" ? "改为一次触发" : "改为重复触发"),
                  onExecute: function () { patchAlert(alertId, { frequency: row.frequency === "repeat" ? "once" : "repeat" }, false).catch(function (err) { notice("警报设置失败", String(err.message || err)); }); }
                }),
                actionsFactory.createAction({
                  actionId: "price-alert-line-properties",
                  label: "原生线条设置…",
                  onExecute: function () { try { if (c && typeof c.showPropertiesDialog === "function") c.showPropertiesDialog(shapeId); } catch (e) {} }
                })
              ])
            });
            var remove = actionsFactory.createAction({
              actionId: "price-alert-delete",
              label: "删除价格警报",
              onExecute: function () { deleteAlert(alertId, true).catch(function (err) { notice("删除警报失败", String(err.message || err)); }); }
            });
            out.push(actionsFactory.createSeparator(), settings, remove);
            return Promise.resolve(out);
          }
        }

        if (!params || params.menuName !== "CrosshairMenuView" || lastPlusClickPrice == null) return Promise.resolve(out);
        var price = Number(lastPlusClickPrice);
        if (!Number.isFinite(price) || price <= 0) return Promise.resolve(out);
        var suffix = String(Date.now());
        var choices = [
          makeChoice(actionsFactory, price, "cross", "once", suffix + "-1"),
          makeChoice(actionsFactory, price, "cross", "repeat", suffix + "-2"),
          actionsFactory.createSeparator(),
          makeChoice(actionsFactory, price, "above", "once", suffix + "-3"),
          makeChoice(actionsFactory, price, "below", "once", suffix + "-4")
        ];
        var parent = actionsFactory.createAction({
          actionId: "price-alert-create",
          label: "添加价格警报 @ " + formatPrice(price, c),
          subItems: choices
        });
        out.push(actionsFactory.createSeparator(), parent);
        return Promise.resolve(out);
      }
    };

    function resumeFromBackground(reason) {
      if (destroyed || !pageCanNetwork()) return;
      resumeGeneration += 1;
      var generation = resumeGeneration;
      if (resumeTimer) clearTimeout(resumeTimer);
      // Android/iOS 浏览器从后台恢复后，给网络栈和反向代理连接一点恢复时间。
      resumeTimer = setTimeout(function () {
        resumeTimer = null;
        if (destroyed || generation !== resumeGeneration || !pageCanNetwork()) return;
        syncAlerts({ showError: false, attempts: 3 });
        pollEvents();
      }, reason === "online" ? 650 : 1000);
    }

    function bindDomLifecycle() {
      if (typeof document !== "undefined" && document.addEventListener) {
        var onVisibility = function () {
          if (document.visibilityState === "visible") resumeFromBackground("visible");
          else {
            resumeGeneration += 1;
            if (resumeTimer) { clearTimeout(resumeTimer); resumeTimer = null; }
          }
        };
        document.addEventListener("visibilitychange", onVisibility);
        domBound.push([document, "visibilitychange", onVisibility]);
      }
      if (typeof global !== "undefined" && global.addEventListener) {
        var onOnline = function () { resumeFromBackground("online"); };
        var onPageShow = function () { resumeFromBackground("pageshow"); };
        global.addEventListener("online", onOnline);
        global.addEventListener("pageshow", onPageShow);
        domBound.push([global, "online", onOnline], [global, "pageshow", onPageShow]);
      }
    }

    function attach(w) {
      if (destroyed) return;
      widget = w || getWidget();
      chart = activeChart();
      if (!widget || !chart) return;
      try { currentSymbol = String(chart.symbol() || ""); } catch (e) { currentSymbol = ""; }

      var plus = function (params) {
        if (params && Number.isFinite(Number(params.price))) lastPlusClickPrice = Number(params.price);
      };
      var tick = function (tickData) {
        var p = tickData && (tickData.close != null ? tickData.close : (tickData.price != null ? tickData.price : tickData.last));
        p = Number(p);
        if (Number.isFinite(p) && p > 0) lastTickPrice = p;
      };
      var drawing = function (id, type) {
        var key = String(id);
        var alertId = shapeToAlert.get(key);
        if (!alertId) return;
        if (type === "points_changed") {
          setTimeout(function () { updatePriceFromShape(id); }, 30);
        } else if (type === "remove") {
          if (suppressRemove.has(key)) return;
          deleteAlert(alertId, false).catch(function () {});
        } else if (type === "properties_changed") {
          // Keep the alert engine independent of drawing colors/styles. Price edits
          // are captured by points_changed and persisted to the server.
        }
      };
      try { widget.subscribe("onPlusClick", plus); bound.push(["onPlusClick", plus]); } catch (e0) {}
      try { widget.subscribe("onTick", tick); bound.push(["onTick", tick]); } catch (e1) {}
      try { widget.subscribe("drawing_event", drawing); bound.push(["drawing_event", drawing]); } catch (e2) {}
      try {
        chart.onSymbolChanged().subscribe(null, function () {
          try { currentSymbol = String(chart.symbol() || ""); } catch (e) { currentSymbol = ""; }
          lastPlusClickPrice = null;
          lastTickPrice = null;
          Array.from(alertToShape.keys()).forEach(removeShapeByAlert);
          alerts.clear();
          syncAlerts({ showError: false, attempts: 2 });
        });
      } catch (e3) { /* ignore */ }

      bindDomLifecycle();
      syncAlerts({ showError: false, attempts: 2 });
      pollEvents();
      eventTimer = setInterval(function () { if (pageCanNetwork()) pollEvents(); }, pollMs);
      syncTimer = setInterval(function () { if (pageCanNetwork()) syncAlerts({ showError: false, attempts: 2 }); }, 15000);
    }

    function destroy() {
      destroyed = true;
      if (eventTimer) clearInterval(eventTimer);
      if (syncTimer) clearInterval(syncTimer);
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = null;
      domBound.forEach(function (entry) {
        try { entry[0].removeEventListener(entry[1], entry[2]); } catch (e) {}
      });
      domBound.length = 0;
      pendingPriceTimers.forEach(function (timer) { clearTimeout(timer); });
      pendingPriceTimers.clear();
      if (widget && typeof widget.unsubscribe === "function") {
        bound.forEach(function (pair) { try { widget.unsubscribe(pair[0], pair[1]); } catch (e) {} });
      }
      bound.length = 0;
      Array.from(alertToShape.keys()).forEach(removeShapeByAlert);
      alerts.clear();
    }

    return {
      contextMenu: contextMenu,
      attach: attach,
      destroy: destroy,
      sync: function () { return syncAlerts({ showError: true, attempts: 2 }); },
      resume: function () { resumeFromBackground("manual"); },
      addCurrent: addCurrent,
      showSummary: showSummary,
      activeCount: countActive,
      createAtPrice: function (price, condition, frequency) { return createAlert(price, condition || "cross", frequency || "once"); }
    };
  }

  global.TVPriceAlerts = { create: createController };
})(window);
