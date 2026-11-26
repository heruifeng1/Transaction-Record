# 模拟交易（Paper Trading）2026-09-20

## 目标

在现有 TradingView v31.1.0 项目中增加服务器本地模拟交易，不向 OKX / Binance 发送真实交易请求。
模拟交易开关位于现有原生“三”菜单中，账户、委托、成交、持仓均保存在服务器 `runtime` 目录。

## 使用方式

菜单：

- `模拟交易`：开启 / 关闭 Paper Trading。
- `模拟账户`：开启后出现，打开 TradingView 原生 Account Manager。

开启后 TradingView 原生交易 UI 可使用：

- 买 / 卖按钮
- 标准订单票据
- 市价单
- 限价单
- 止损单
- 撤单 / 改单
- 全部或部分平仓
- 图表订单 / 持仓更新
- Account Manager 的余额、权益、浮动盈亏、保证金、订单、持仓和成交

## 安全边界

`static/paper_broker.js` 只请求本站 `/api/paper/*` API。
它不包含 OKX / Binance 私有交易 API、API Key、Secret 或真实下单逻辑。

行情仍来自当前选定的公开 Provider。Paper Trading 只把公开行情作为模拟成交价格。

## 服务器持久化

默认模拟账户文件：

`runtime/paper_trading.json`

模拟交易开关仍保存在：

`runtime/market_settings.json`

这两个文件都不包含在项目更新 ZIP 中，覆盖项目代码不会重置模拟账户或开关。

## 默认参数

`.env.example`：

```ini
TV_DEFAULT_PAPER_TRADING=0
TV_PAPER_STARTING_BALANCE=100000
TV_PAPER_FEE_RATE=0.0005
TV_PAPER_LEVERAGE=10
```

- 初始余额：100,000 USDT
- 模拟手续费：0.05%
- 简化杠杆 / 保证金上限：10x

这些只用于模拟计算，不代表 OKX / Binance 的真实费率、维持保证金或强平规则。

## Quote API

为了让 TradingView 原生 Order Ticket 与 Buy/Sell 控件获得报价，Datafeed 已实现：

- `getQuotes`
- `subscribeQuotes`
- `unsubscribeQuotes`

当前图表品种优先由已有 K 线 WebSocket 直接推送最新报价；其他交易票据/观察品种使用低频 HTTP 回退，不建立真实交易连接。

## 模拟成交规则

- 市价单：以服务器最近公开行情成交。
- 买入限价：市场价格 <= 限价时成交。
- 卖出限价：市场价格 >= 限价时成交。
- 买入止损：市场价格 >= 触发价时成交。
- 卖出止损：市场价格 <= 触发价时成交。
- 同品种持仓采用净持仓模式，可加仓、减仓、反向。

第一版不模拟滑点、订单簿排队、资金费率、强平、分层保证金、真实 maker/taker 差异。

## 部署

覆盖项目文件后重启 8001 FastAPI 服务。
`static/charting_library/` 固定库不需要更新。
