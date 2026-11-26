(function (global) {
  "use strict";

  function toOrderType(type) {
    if (type === "limit") return 1;
    if (type === "stop") return 3;
    return 2;
  }
  function fromOrderType(type) {
    if (Number(type) === 1) return "limit";
    if (Number(type) === 3) return "stop";
    return "market";
  }
  function toSide(side) { return String(side).toLowerCase() === "sell" ? -1 : 1; }
  function fromSide(side) { return Number(side) === -1 ? "sell" : "buy"; }
  function toStatus(state) {
    // 注意：该项目 charting_library 混搭版枚举 = {2:Filled, 6:Working}
    // （与官方标准 2=Working/6=Filled 相反，以实际渲染为准）
    if (state === "filled") return 2;
    if (state === "cancelled" || state === "canceled") return 1;
    if (state === "rejected") return 5;
    if (state === "inactive") return 3;
    return 6; // working
  }

  class PaperBroker {
    constructor(host, options) {
      options = options || {};
      this._host = host;
      this._apiBase = String(options.apiBase || "").replace(/\/$/, "");
      this._enabled = !!options.enabled;
      this._replayActive = false;
      this._destroyed = false;
      this._pollTimer = null;
      this._orders = [];
      this._history = [];
      this._positions = [];
      this._executions = [];
      this._account = {
        balance: 100000,
        equity: 100000,
        pl: 0,
        realizedPl: 0,
        fees: 0,
        currency: "USDT",
        margin: 0,
        freeMargin: 100000
      };
      this._knownOrders = new Map();
      this._knownPositions = new Map();
      this._balanceWV = this._createWatchedValue(this._account.balance);
      this._equityWV = this._createWatchedValue(this._account.equity);
      this._plWV = this._createWatchedValue(this._account.pl);
      this._marginWV = this._createWatchedValue(this._account.margin);
      this._freeMarginWV = this._createWatchedValue(this._account.freeMargin);
      this._startPolling();
      this.setEnabled(this._enabled);
    }

    _createWatchedValue(value) {
      try {
        if (this._host && this._host.factory && typeof this._host.factory.createWatchedValue === "function") {
          return this._host.factory.createWatchedValue(value);
        }
      } catch (e) { /* fallback */ }
      var current = value;
      var listeners = [];
      return {
        value: function () { return current; },
        setValue: function (next) { current = next; listeners.slice().forEach(function (fn) { try { fn(next); } catch (e) {} }); },
        subscribe: function (fn) { listeners.push(fn); },
        unsubscribe: function (fn) { listeners = listeners.filter(function (x) { return x !== fn; }); }
      };
    }

    _setWV(wv, value) {
      try { if (wv && typeof wv.setValue === "function") wv.setValue(value); } catch (e) { /* ignore */ }
    }

    async _json(url, options) {
      var response = await fetch(this._apiBase + url, Object.assign({ headers: { "Accept": "application/json" } }, options || {}));
      var text = await response.text();
      var data = {};
      try { data = text ? JSON.parse(text) : {}; } catch (e) { data = {}; }
      if (!response.ok || data.s === "error") throw new Error(data.errmsg || data.error || ("HTTP " + response.status));
      return data;
    }

    _mapOrder(row) {
      return {
        id: String(row.id),
        symbol: String(row.symbol),
        side: toSide(row.side),
        type: toOrderType(row.type),
        qty: Number(row.qty || 0),
        status: toStatus(row.state),
        limitPrice: Number(row.price || 0) || undefined,
        stopPrice: Number(row.stopPrice || 0) || undefined,
        filledQty: Number(row.filledQty || 0),
        avgPrice: Number(row.avgPrice || 0) || undefined,
        updateTime: Number(row.updatedAt || row.createdAt || Date.now()),
        message: row.message ? { type: "information", text: String(row.message) } : undefined
      };
    }

    _mapPosition(row) {
      return {
        id: String(row.id),
        symbol: String(row.symbol),
        side: toSide(row.side),
        qty: Number(row.qty || 0),
        avgPrice: Number(row.avgPrice || 0),
        updateTime: Number(row.updateTime || Date.now()),
        pl: Number(row.pl || 0)
      };
    }

    _mapExecution(row) {
      return {
        symbol: String(row.symbol),
        price: Number(row.price || 0),
        qty: Number(row.qty || 0),
        side: toSide(row.side),
        time: Number(row.time || Date.now()),
        fee: Number(row.fee || 0)
      };
    }

    async _refreshState(notifyHost) {
      var data = await this._json("/api/paper/state");
      var previousEnabled = this._enabled;
      this._enabled = !!data.enabled;
      if (previousEnabled !== this._enabled) this._applyTradingAvailability();
      this._account = data.account || this._account;
      this._orders = (data.orders || []).map(this._mapOrder.bind(this));
      this._history = (data.orderHistory || []).map(this._mapOrder.bind(this));
      this._positions = (data.positions || []).map(this._mapPosition.bind(this));
      this._executions = (data.executions || []).map(this._mapExecution.bind(this));
      this._setWV(this._balanceWV, Number(this._account.balance || 0));
      this._setWV(this._equityWV, Number(this._account.equity || 0));
      this._setWV(this._plWV, Number(this._account.pl || 0));
      this._setWV(this._marginWV, Number(this._account.margin || 0));
      this._setWV(this._freeMarginWV, Number(this._account.freeMargin || 0));
      if (!notifyHost || !this._host) return data;

      try { if (typeof this._host.equityUpdate === "function") this._host.equityUpdate(Number(this._account.equity || 0)); } catch (e0) {}
      var nextOrders = new Map();
      // 只把当前有效订单(working)作为活动订单通知；已成交/已取消走 ordersHistory
      this._orders.forEach(function (order) {
        nextOrders.set(order.id, order);
        try { if (typeof this._host.orderUpdate === "function") this._host.orderUpdate(order); } catch (e) {}
      }, this);
      // 从活动订单中消失的订单：按历史状态通知库移除/更新（修复取消后订单卡在页面）
      this._knownOrders.forEach(function (oldOrder, id) {
        if (nextOrders.has(id)) return;
        var hrow = this._history[this._history.length - 1];
        var histStatus = 1; // 默认视为已取消 → 库从活动列表移除
        for (var hi = this._history.length - 1; hi >= 0; hi--) {
          if (String(this._history[hi].id) === String(id)) {
            if (Number(this._history[hi].status) === 6) histStatus = 6;
            else if (Number(this._history[hi].status) === 1) histStatus = 1;
            break;
          }
        }
        try {
          if (typeof this._host.orderUpdate === "function") {
            this._host.orderUpdate(Object.assign({}, oldOrder, { status: histStatus }));
          }
        } catch (e) {}
      }, this);
      this._knownOrders = nextOrders;

      var nextPositions = new Map();
      this._positions.forEach(function (pos) {
        nextPositions.set(pos.id, pos);
        try {
          if (typeof this._host.positionUpdate === "function") this._host.positionUpdate(pos);
          if (typeof this._host.plUpdate === "function") this._host.plUpdate(pos.id, Number(pos.pl || 0));
        } catch (e) {}
      }, this);
      this._knownPositions.forEach(function (oldPos, id) {
        if (!nextPositions.has(id)) {
          try { if (typeof this._host.positionUpdate === "function") this._host.positionUpdate(Object.assign({}, oldPos, { qty: 0 })); } catch (e) {}
        }
      }, this);
      this._knownPositions = nextPositions;
      return data;
    }

    _startPolling() {
      var self = this;
      this._refreshState(false).catch(function () {});
      this._pollTimer = setInterval(function () {
        if (self._destroyed) return;
        self._refreshState(true).catch(function () {});
      }, 1500);
    }

    destroy() {
      this._destroyed = true;
      if (this._pollTimer) clearInterval(this._pollTimer);
      this._pollTimer = null;
    }

    setAccountManagerVisible(visible) {
      try {
        if (this._host && typeof this._host.setAccountManagerVisibilityMode === "function") {
          this._host.setAccountManagerVisibilityMode(visible ? "normal" : "minimized");
          return true;
        }
      } catch (e) { /* ignore */ }
      return false;
    }

    notify(title, message, type) {
      try {
        if (this._host && typeof this._host.showNotification === "function") {
          this._host.showNotification(String(title || "通知"), String(message || ""), type == null ? 1 : type);
          return true;
        }
      } catch (e) { /* ignore */ }
      try {
        if (this._host && typeof this._host.showMessageDialog === "function") {
          this._host.showMessageDialog(String(title || "通知"), String(message || ""), false);
          return true;
        }
      } catch (e2) { /* ignore */ }
      return false;
    }

    _effectiveEnabled() {
      return !!this._enabled && !this._replayActive;
    }

    _applyTradingAvailability() {
      var active = this._effectiveEnabled();
      try {
        var buySell = this._host && typeof this._host.sellBuyButtonsVisibility === "function" ? this._host.sellBuyButtonsVisibility() : null;
        if (buySell && typeof buySell.setValue === "function") buySell.setValue(active);
      } catch (e0) {}
      try {
        var orderPanel = this._host && typeof this._host.orderPanelVisibility === "function" ? this._host.orderPanelVisibility() : null;
        if (!active && orderPanel && typeof orderPanel.setValue === "function") orderPanel.setValue(false);
      } catch (e1) {}
      if (!active) this.setAccountManagerVisible(false);
      try {
        if (this._host && typeof this._host.patchConfig === "function") {
          this._host.patchConfig({
            supportMarketOrders: active,
            supportLimitOrders: active,
            supportStopOrders: active,
            supportClosePosition: active
          });
        }
      } catch (e2) {}
      return active;
    }

    _assertTradingAvailable() {
      if (!this._enabled) throw new Error("模拟交易已关闭");
      if (this._replayActive) throw new Error("K线回放期间已暂停实时模拟交易，请退出回放后再下单");
    }

    setEnabled(enabled) {
      this._enabled = !!enabled;
      return this._applyTradingAvailability();
    }

    setReplayActive(active) {
      var next = !!active;
      if (this._replayActive === next) return this._effectiveEnabled();
      this._replayActive = next;
      return this._applyTradingAvailability();
    }

    replayActive() { return !!this._replayActive; }
    enabled() { return this._effectiveEnabled(); }

    connectionStatus() { return 1; }
    currentAccount() { return "paper_account"; }
    accountsMetainfo() { return Promise.resolve([{ id: "paper_account", name: "Paper Trading", type: "demo", currency: "USDT" }]); }

    isTradable() {
      if (this._replayActive) {
        return Promise.resolve({
          tradable: false,
          reasonHeading: "回放模式",
          reason: "当前图表正在回放历史行情。为避免历史价格与实时模拟成交价混用，实时模拟交易已暂停。",
          shortReason: "回放中暂停交易"
        });
      }
      return Promise.resolve(this._enabled ? true : {
        tradable: false,
        reasonHeading: "模拟交易已关闭",
        reason: "请从主菜单开启模拟交易后再下单。",
        shortReason: "模拟交易关闭"
      });
    }

    chartContextMenuActions(context, options) {
      if (!this._effectiveEnabled()) return Promise.resolve([]);
      try {
        if (this._host && typeof this._host.defaultContextMenuActions === "function") {
          return this._host.defaultContextMenuActions(context, options);
        }
      } catch (e) { /* ignore */ }
      return Promise.resolve([]);
    }

    async orders() { await this._refreshState(false); return this._orders.slice(); }
    async ordersHistory() { await this._refreshState(false); return this._history.slice(); }
    async positions() { await this._refreshState(false); return this._positions.slice(); }
    async executions(symbol) {
      await this._refreshState(false);
      return this._executions.filter(function (x) { return !symbol || x.symbol === symbol; });
    }

    accountManagerInfo() {
      return {
        accountTitle: "Paper Trading",
        summary: [
          { text: "余额", wValue: this._balanceWV, formatter: "fixed", isDefault: true },
          { text: "权益", wValue: this._equityWV, formatter: "fixed", isDefault: true },
          { text: "浮动盈亏", wValue: this._plWV, formatter: "profit", isDefault: true },
          { text: "保证金", wValue: this._marginWV, formatter: "fixed" },
          { text: "可用保证金", wValue: this._freeMarginWV, formatter: "fixed" }
        ],
        orderColumns: [
          { label: "品种", id: "symbol", dataFields: ["symbol", "symbol", "message"], formatter: "symbol" },
          { label: "方向", id: "side", dataFields: ["side"], formatter: "side" },
          { label: "类型", id: "type", dataFields: ["type", "parentId", "stopType"], formatter: "type" },
          { label: "数量", id: "qty", dataFields: ["qty"], formatter: "formatQuantity" },
          { label: "限价", id: "limitPrice", dataFields: ["limitPrice"], formatter: "formatPrice" },
          { label: "状态", id: "status", dataFields: ["status"], formatter: "status" }
        ],
        positionColumns: [
          { label: "品种", id: "symbol", dataFields: ["symbol", "symbol", "message"], formatter: "symbol" },
          { label: "方向", id: "side", dataFields: ["side"], formatter: "side" },
          { label: "数量", id: "qty", dataFields: ["qty"], formatter: "formatQuantity" },
          { label: "均价", id: "avgPrice", dataFields: ["avgPrice"], formatter: "formatPrice" },
          { label: "盈亏", id: "pl", dataFields: ["pl"], formatter: "profit" }
        ],
        pages: [],
        marginUsed: this._marginWV
      };
    }

    async accountInfo() {
      await this._refreshState(false);
      return Object.assign({ id: "paper_account", name: "Paper Trading", currency: "USDT" }, this._account);
    }

    formatter(symbol, alignToMinMove) {
      try { if (this._host && typeof this._host.defaultFormatter === "function") return this._host.defaultFormatter(symbol, !!alignToMinMove); } catch (e) {}
      return Promise.resolve({ format: function (v) { return Number(v).toFixed(2); }, parse: function (v) { return { value: Number(v) }; } });
    }
    quantityFormatter() {
      try { if (this._host && typeof this._host.quantityFormatter === "function") return this._host.quantityFormatter(6); } catch (e) {}
      return Promise.resolve({ format: function (v) { return String(v); }, parse: function (v) { return { value: Number(v) }; } });
    }

    async symbolInfo(symbol) {
      var data = await this._json("/api/symbols?symbol=" + encodeURIComponent(symbol));
      var scale = Number(data.pricescale || 100);
      var minmov = Number(data.minmov || 1);
      var tick = minmov / scale;
      return {
        qty: { min: 0.001, max: 1000000, step: 0.001 },
        pipValue: tick,
        pipSize: tick,
        minTick: tick,
        tradable: true,
        description: data.description || symbol
      };
    }

    async placeOrder(order) {
      this._assertTradingAvailable();
      var payload = {
        symbol: order.symbol,
        side: fromSide(order.side),
        type: fromOrderType(order.type),
        qty: Number(order.qty || 0),
        price: Number(order.limitPrice || 0),
        stopPrice: Number(order.stopPrice || 0)
      };
      var data = await this._json("/api/paper/orders", {
        method: "POST",
        headers: { "Accept": "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      var mapped = this._mapOrder(data.order || {});
      try { if (this._host && typeof this._host.orderUpdate === "function") this._host.orderUpdate(mapped); } catch (e) {}
      await this._refreshState(true);
      return { orderId: mapped.id };
    }

    async modifyOrder(order) {
      this._assertTradingAvailable();
      var payload = {
        qty: Number(order.qty || 0),
        price: Number(order.limitPrice || 0),
        stopPrice: Number(order.stopPrice || 0)
      };
      var data = await this._json("/api/paper/orders/" + encodeURIComponent(order.id), {
        method: "PATCH",
        headers: { "Accept": "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      try { if (this._host && typeof this._host.orderUpdate === "function") this._host.orderUpdate(this._mapOrder(data.order || {})); } catch (e) {}
      await this._refreshState(true);
    }

    async cancelOrder(orderId) {
      this._assertTradingAvailable();
      var data = await this._json("/api/paper/orders/" + encodeURIComponent(orderId), { method: "DELETE" });
      try { if (this._host && typeof this._host.orderUpdate === "function") this._host.orderUpdate(this._mapOrder(data.order || {})); } catch (e) {}
      await this._refreshState(true);
    }

    async closePosition(positionId, amount) {
      this._assertTradingAvailable();
      var suffix = amount != null ? ("?qty=" + encodeURIComponent(amount)) : "";
      await this._json("/api/paper/positions/" + encodeURIComponent(positionId) + suffix, { method: "DELETE" });
      await this._refreshState(true);
    }

    subscribeEquity() {
      try { if (this._host && typeof this._host.equityUpdate === "function") this._host.equityUpdate(Number(this._account.equity || 0)); } catch (e) {}
    }
    unsubscribeEquity() {}
  }

  global.PaperBroker = PaperBroker;
})(window);
