// Mock Broker for TradingView Demo
// 实现 TradingView Broker API，避免 positions/orders/formatter 等方法缺失

const Brokers = {};

// 交易服务器配置
const TRADING_SERVER_URL = 'http://127.0.0.1:5002';

Brokers.BrokerDemo = class {
    constructor(host) {
        console.log('[Broker] ===== 构造函数被调用 =====');
        console.log('[Broker] host:', host);
        console.log('[Broker] host 方法:', Object.keys(host || {}));

        this._host = host;
        this._subscribedSymbols = new Set();
        this._quotesCache = {}; // 缓存报价数据
        this._quotesCallbacks = {}; // 缓存报价回调

        // 缓存数据
        this._accountData = null;
        this._positions = [];
        this._orders = [];

        console.log('[Broker] 初始化完成，开始启动数据更新...');

        // 启动定时获取数据
        this._startDataUpdates();

        console.log('[Broker] ===== BrokerDemo 实例创建完成 =====');
    }

    // --- 从交易服务器获取数据 ---

    async _fetchAccountData() {
        try {
            console.log('[Broker] 从服务器获取账户数据...');
            const response = await fetch(`${TRADING_SERVER_URL}/api/account`);
            if (response.ok) {
                const data = await response.json();
                console.log('[Broker] 账户服务器响应:', data);
                this._accountData = {
                    balance: data.balance || 1000000,
                    equity: data.equity || 1000000,
                    pl: data.pl || 0,
                    currency: data.currency || 'CNY',
                    userName: 'Demo User'
                };
                console.log('[Broker] 账户数据映射后:', this._accountData);
            } else {
                console.error('[Broker] 获取账户失败:', response.status);
            }
        } catch (error) {
            console.error('[Broker] 获取账户数据失败:', error);
            // 保留缓存数据或使用默认值
        }
    }

    async _fetchPositions() {
        try {
            console.log('[Broker] 从服务器获取持仓数据...');
            const response = await fetch(`${TRADING_SERVER_URL}/api/positions`);
            if (response.ok) {
                const result = await response.json();
                console.log('[Broker] 持仓服务器响应:', result);
                if (result.s === 'ok' && Array.isArray(result.data)) {
                    this._positions = result.data.map(pos => ({
                        id: pos.id,
                        symbol: pos.symbol,
                        side: pos.side === 'buy' ? 1 : -1,
                        qty: pos.qty,
                        avgPrice: pos.avgPrice,
                        pl: pos.pl || 0
                    }));
                    console.log('[Broker] 持仓数据映射后:', this._positions);
                }
            } else {
                console.error('[Broker] 获取持仓失败:', response.status);
            }
        } catch (error) {
            console.error('[Broker] 获取持仓数据失败:', error);
        }
    }

    async _fetchOrders() {
        try {
            console.log('[Broker] 从服务器获取订单数据...');
            const response = await fetch(`${TRADING_SERVER_URL}/api/orders`);
            if (response.ok) {
                const result = await response.json();
                console.log('[Broker] 订单服务器响应:', result);
                if (result.s === 'ok' && Array.isArray(result.data)) {
                    this._orders = result.data.map(order => ({
                        id: order.id,
                        symbol: order.symbol,
                        side: order.side === 'buy' ? 1 : -1,
                        type: order.type === 'market' ? 2 : (order.type === 'stop' ? 3 : 1),
                        qty: order.qty,
                        limitPrice: order.price || order.limitPrice || 0,
                        status: this._mapOrderStatus(order.state || order.status),
                        filled_qty: order.filledQty || order.filled_qty || 0,
                        avg_fill_price: order.avgPrice || order.avg_fill_price || 0
                    }));
                    console.log('[Broker] 订单数据映射后:', this._orders);
                }
            } else {
                console.error('[Broker] 获取订单失败:', response.status);
            }
        } catch (error) {
            console.error('[Broker] 获取订单数据失败:', error);
        }
    }

    _mapOrderStatus(status) {
        // 该项目 charting_library 混搭版枚举 = {2:Filled, 6:Working}
        const statusMap = {
            'working': 6,
            'pending': 6,
            'filled': 2,
            'cancelled': 1,
            'canceled': 1,
            'rejected': 5,
            'expired': 3
        };
        return statusMap[status] || 6;
    }

    // --- 定时从服务器获取数据并通知更新 ---
    _startDataUpdates() {
        console.log('[Broker] 启动数据更新...');

        // 初始化数据
        this._fetchAccountData();
        this._fetchPositions();
        this._fetchOrders();

        // 定时刷新数据（每2秒）并通过 Trading Host 通知更新
        setInterval(async () => {
            await this._fetchAccountData();
            await this._fetchPositions();
            await this._fetchOrders();

            // 通过 Trading Host 通知数据更新
            if (this._host) {
                try {
                    // 通知账户权益更新
                    if (this._accountData) {
                        this._host.equityUpdate(this._accountData.equity);
                        console.log('[Broker] 通知权益更新:', this._accountData.equity);
                    }

                    // 通知订单更新
                    this._orders.forEach(order => {
                        this._host.orderUpdate(order);
                    });
                    if (this._orders.length > 0) {
                        console.log('[Broker] 通知订单更新，数量:', this._orders.length);
                    }

                    // 通知持仓更新
                    this._positions.forEach(pos => {
                        this._host.positionUpdate(pos);
                        this._host.plUpdate(pos.id, pos.pl);
                    });
                    if (this._positions.length > 0) {
                        console.log('[Broker] 通知持仓更新，数量:', this._positions.length);
                    }
                } catch (e) {
                    console.error('[Broker] 通知 Trading Host 失败:', e);
                }
            }
        }, 2000);
    }

    // 必需的方法 - 从服务器获取持仓数据
    async positions() {
        await this._fetchPositions();
        console.log('[Broker] positions() 返回:', this._positions);
        return [...this._positions];
    }

    async orders() {
        await this._fetchOrders();
        console.log('[Broker] orders() 返回:', this._orders);
        return [...this._orders];
    }

    // 账户信息 - 从服务器获取
    async accountInfo() {
        await this._fetchAccountData();
        const accountData = {...this._accountData};
        // 确保返回所有必需字段
        const result = {
            id: 'demo_account',
            name: 'Demo Account',
            balance: accountData.balance || 1000000,
            equity: accountData.equity || 1000000,
            pl: accountData.pl || 0,
            currency: accountData.currency || 'CNY',
            initialMargin: 0,
            maintenanceMargin: 0,
            marginLevel: 0,
            freeMargin: accountData.balance || 1000000,
            margin: 0,
            userName: accountData.userName || 'Demo User'
        };
        console.log('[Broker] accountInfo() 返回:', result);
        return result;
    }

    trades() {
        console.log('[Broker] trades() 被调用');
        return Promise.resolve([]);
    }

    executions(symbol) {
        console.log('[Broker] executions() 被调用, symbol:', symbol);
        return Promise.resolve([]);
    }

    // 订单相关方法 - 提交到服务器
    async placeOrder(order, confirmId) {
        console.log('[Broker] ===== placeOrder 被调用 =====');
        console.log('[Broker] 订单参数:', order);
        console.log('[Broker] confirmId:', confirmId);

        try {
            const response = await fetch(`${TRADING_SERVER_URL}/api/orders`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    symbol: order.symbol,
                    side: order.side === 1 ? 'buy' : 'sell',
                    type: order.type === 2 ? 'market' : (order.type === 3 ? 'stop' : 'limit'),
                    qty: order.qty,
                    price: order.limitPrice || 0,
                    stopPrice: order.stopPrice || 0,
                    timeInForce: 'GTC',
                    duration: 'GTC'
                })
            });

            if (response.ok) {
                const data = await response.json();
                console.log('[Broker] 订单创建成功:', data);

                // 创建完整的订单对象
                const newOrder = {
                    id: data.id,
                    symbol: order.symbol,
                    side: order.side,
                    type: order.type,
                    qty: order.qty,
                    limitPrice: order.limitPrice || 0,
                    stopPrice: order.stopPrice || 0,
                    status: 6, // Working
                    filled_qty: 0,
                    avg_fill_price: 0
                };

                // 刷新订单列表
                await this._fetchOrders();

                // 通知 Trading Host
                if (this._host) {
                    this._host.orderUpdate(newOrder);
                }

                console.log('[Broker] ===== placeOrder 完成 =====');
                return newOrder;
            } else {
                const error = await response.json();
                console.error('[Broker] 订单创建失败:', error);
                throw new Error(error.error || '订单创建失败');
            }
        } catch (error) {
            console.error('[Broker] 提交订单异常:', error);
            throw error;
        }
    }

    // 兼容旧方法名
    async createOrder(order) {
        console.log('[Broker] createOrder 被调用（兼容性方法）');
        return this.placeOrder(order);
    }

    async cancelOrder(orderId, silently = false) {
        console.log('[Broker] 取消订单:', orderId, 'silently:', silently);
        try {
            const response = await fetch(`${TRADING_SERVER_URL}/api/orders/${orderId}`, {
                method: 'DELETE'
            });

            if (response.ok) {
                console.log('[Broker] 订单取消成功');
                // 刷新订单列表
                await this._fetchOrders();
                // 通知 Trading Host
                if (this._host) {
                    this._host.orderUpdate({ id: orderId, status: 1 });
                }
            } else {
                console.error('[Broker] 订单取消失败');
            }
        } catch (error) {
            console.error('[Broker] 取消订单异常:', error);
        }
    }

    async editOrder(orderId, order) {
        console.log('编辑订单:', orderId, order);
        // 先取消原订单，再创建新订单（简化实现）
        await this.cancelOrder(orderId);
        return this.createOrder(order);
    }

    // 订阅方法
    subscribeEquity() {
        console.log('[Broker] subscribeEquity() 被调用');
        return Promise.resolve();
    }

    unsubscribeEquity() {
        console.log('[Broker] unsubscribeEquity() 被调用');
        return Promise.resolve();
    }

    subscribePositions() {
        console.log('[Broker] subscribePositions() 被调用');
        return Promise.resolve();
    }

    unsubscribePositions() {
        console.log('[Broker] unsubscribePositions() 被调用');
        return Promise.resolve();
    }

    subscribeOrders() {
        console.log('[Broker] subscribeOrders() 被调用');
        return Promise.resolve();
    }

    unsubscribeOrders() {
        console.log('[Broker] unsubscribeOrders() 被调用');
        return Promise.resolve();
    }

    // --- 关键：Formatter 方法 ---
    // 必须返回 Promise<INumberFormatter>
    formatter(symbol, alignToMinMove) {
        console.log('[Broker] formatter() 被调用, symbol:', symbol, 'alignToMinMove:', alignToMinMove);
        return Promise.resolve({
            format: (value, options) => {
                if (value === undefined || value === null) return '';
                return value.toFixed(2);
            },
            formatChange: (currentPrice, prevPrice, options) => {
                if (currentPrice === undefined || prevPrice === undefined) return '';
                const change = currentPrice - prevPrice;
                const sign = change >= 0 ? '+' : '';
                return sign + change.toFixed(2);
            },
            parse: (value, options) => {
                const parsed = parseFloat(value);
                if (isNaN(parsed)) {
                    return { errorMessage: 'Invalid number' };
                }
                return { value: parsed };
            }
        });
    }

    spreadFormatter(symbol) {
        console.log('[Broker] spreadFormatter() 被调用, symbol:', symbol);
        return Promise.resolve({
            format: (value, options) => {
                if (value === undefined || value === null) return '';
                return value.toFixed(4);
            },
            parse: (value, options) => {
                const parsed = parseFloat(value);
                if (isNaN(parsed)) {
                    return { errorMessage: 'Invalid number' };
                }
                return { value: parsed };
            }
        });
    }

    quantityFormatter(symbol) {
        console.log('[Broker] quantityFormatter() 被调用, symbol:', symbol);
        return Promise.resolve({
            format: (value, options) => {
                if (value === undefined || value === null) return '';
                return value.toString();
            },
            parse: (value, options) => {
                const parsed = parseFloat(value);
                if (isNaN(parsed) || parsed < 0) {
                    return { errorMessage: 'Invalid quantity' };
                }
                return { value: parsed };
            }
        });
    }

    // --- Quotes Snapshot ---
    async getQuotesSnapshot(symbols) {
        console.log('[Broker] getQuotesSnapshot() 被调用, symbols:', symbols);
        
        // 如果提供了 symbols 参数，返回这些 symbol 的报价
        if (symbols && Array.isArray(symbols)) {
            return Promise.resolve(symbols.map(symbol => ({
                symbol: symbol,
                time: Date.now() / 1000,
                last: Math.random() * 100 + 10,  // 模拟最新价
                bid: Math.random() * 100 + 9,    // 模拟买价
                ask: Math.random() * 100 + 11,   // 模拟卖价
                volume: 1000000
            })));
        }
        
        // 否则返回当前持仓的报价快照
        const quotes = this._positions.map(pos => ({
            symbol: pos.symbol,
            time: Date.now() / 1000,
            last: pos.avgPrice,
            bid: pos.avgPrice * 0.999,
            ask: pos.avgPrice * 1.001,
            volume: pos.qty
        }));
        
        console.log('[Broker] getQuotesSnapshot() 返回报价:', quotes);
        return Promise.resolve(quotes);
    }

    // --- TradingView Broker API 必需方法 ---
    isTradable(symbol) {
        return Promise.resolve(true);
    }

    symbolInfo(symbol) {
        return Promise.resolve({
            qty: { min: 1, max: 1000000, step: 1 },
            pipValue: 0.01,
            pipSize: 0.01,
            minTick: 0.01,
            description: symbol
        });
    }

    connectionStatus() {
        console.log('[Broker] connectionStatus() 被调用，返回: 1');
        return 1; // CONNECTED
    }

    currentAccount() {
        return "demo_account";
    }

    accountsMetainfo() {
        return Promise.resolve([{ id: "demo_account", name: "Demo Account" }]);
    }

    // TradingView 可能需要的其他方法
    accounts() {
        return Promise.resolve([{ id: "demo_account", name: "Demo Account" }]);
    }

    async account(accountId) {
        await this._fetchAccountData();
        return {
            id: accountId,
            name: 'Demo Account',
            balance: this._accountData.balance || 1000000,
            equity: this._accountData.equity || 1000000,
            pl: this._accountData.pl || 0,
            currency: this._accountData.currency || 'CNY',
            initialMargin: 0,
            maintenanceMargin: 0,
            marginLevel: 0,
            freeMargin: this._accountData.balance || 1000000,
            margin: 0
        };
    }

    async accountManagerInfo() {
        await this._fetchAccountData();
        const balance = this._accountData ? this._accountData.balance : 1000000;
        const equity = this._accountData ? this._accountData.equity : 1000000;
        const pl = this._accountData ? this._accountData.pl : 0;

        return {
            accountTitle: "Demo Account",
            balance: balance,
            currency: this._accountData ? this._accountData.currency : "CNY",
            equity: equity,
            summary: [
                {
                    text: "Balance",
                    wValue: this._createWatchedValue(balance),
                    formatter: "fixed"
                },
                {
                    text: "Equity",
                    wValue: this._createWatchedValue(equity),
                    formatter: "fixed"
                },
                {
                    text: "P&L",
                    wValue: this._createWatchedValue(pl),
                    formatter: "profit"
                }
            ],
            orderColumns: [
                { label: "Symbol", id: "symbol", formatter: "symbol" },
                { label: "Side", id: "side", formatter: "side" },
                { label: "Qty", id: "qty", formatter: "formatQuantity" },
                { label: "Price", id: "limitPrice", formatter: "formatPrice" },
                { label: "Status", id: "status", formatter: "status" }
            ],
            positionColumns: [
                { label: "Symbol", id: "symbol", formatter: "symbol" },
                { label: "Side", id: "side", formatter: "side" },
                { label: "Qty", id: "qty", formatter: "formatQuantity" },
                { label: "Avg Price", id: "avgPrice", formatter: "formatPrice" },
                { label: "P&L", id: "pl", formatter: "profit" }
            ]
        };
    }

    chartContextMenuActions() {
        return [];
    }

    async editPositionBrackets(positionId, brackets) {
        console.log('编辑持仓止损止盈:', positionId, brackets);
    }

    async closePosition(positionId) {
        console.log('平仓:', positionId);
        try {
            const response = await fetch(`${TRADING_SERVER_URL}/api/positions/${positionId}`, {
                method: 'DELETE'
            });

            if (response.ok) {
                console.log('平仓成功');
                // 刷新持仓和账户数据
                await this._fetchPositions();
                await this._fetchAccountData();
            } else {
                console.error('平仓失败');
            }
        } catch (error) {
            console.error('平仓异常:', error);
        }
    }

    // --- 辅助方法 ---
    _createWatchedValue(initialValue) {
        return {
            value: initialValue,
            listeners: [],
            setValue: function(val) {
                this.value = val;
                this.listeners.forEach(fn => fn(val));
            },
            subscribe: function(callback) {
                this.listeners.push(callback);
            },
            unsubscribe: function(callback) {
                const index = this.listeners.indexOf(callback);
                if (index !== -1) {
                    this.listeners.splice(index, 1);
                }
            }
        };
    }

    // --- 数据更新已在 _startDataUpdates 中实现 ---
};

// 暴露给全局
window.Brokers = Brokers;