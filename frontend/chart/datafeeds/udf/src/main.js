// Datafeed implementation
import Datafeed from './datafeed.js'

window.tvWidget = new TradingView.widget({
  fullscreen: true,
  timezone: "America/New_York",
  symbol: 'ES=F',             // Default symbol - E-迷你标普500指数期货
  interval: '1D',                         // Default interval
  fullscreen: true,                       // Displays the chart in the fullscreen mode
  container: 'tv_chart_container',        // Reference to an attribute of the DOM element
  datafeed: new Datafeed('http://127.0.0.1:5001/udf', 10000),
  //locale: getParameterByName('lang') || 'en',
  locale: "zh",
  library_path: '../charting_library/',
  //broker_factory: function (tradingHost: IBrokerConnectionAdapterHost) { return new Brokers.BrokerSample(tradingHost, datafeed) },
  details: false,
  widgetbar: {
    news: true,
  },
  theme: "dark", // 深色主题（可选）
  overrides: {
    //"paneProperties.vertGridProperties.color": "#333333", // 垂直网格线颜色
    //"paneProperties.horzGridProperties.color": "#333333", // 水平网格线颜色
    "scalesProperties.textColor": "#FFFFFF", // 价格刻度文字颜色(白)
    "scalesProperties.lineColor": "#666666", // 价格刻度线颜色(灰)
    "mainSeriesProperties style": 0,     //主系列样式设置为0(可能是蜡烛图) 
    "volumePaneSize": "tiny",              //成交量面板尺寸设为小号
  },
  charts_storage_url: 'https://saveload.tradingview.com',
  //保存数据到本地
  disabled_features: [
    "volume_force_overlay",
    //"trading_account_manager"  //交易账户管理模块
  ],
  enabled_features: [                // 启用的功能列表:
    "move_logo_to_main_pane",        //将logo移到主面板内 
    "study_templates",              //允许使用技术指标模板  
    "header_screenshot"              //允许截图功能  
  ],

  widgetbar: {
    details: true,
    news: true,
    watchlist: true,
    datawindow: true,
    watchlist_settings: {
      default_symbols: ["ES=F", "NQ=F", "CL=F", "GC=F", "YM=F"]
    }
  },
  studies_overrides: {      //技术指标视觉设置
    "volume.volume.color.0": "#00FFFF",   //上涨成交量颜色(青色)
    "volume.volume.color.1": "#0000FF",   //下跌成交量颜色(蓝色)
    "volume.volume.transparency": 70,     //成交量透明度
    "volume.volume ma.color": "#FF0000",  //布林带均线颜色(红色)
    "volume.volume ma.transparency": 30,  //布林带均线透明度
    "volume.volume ma.linewidth": 5,      //布林带均线宽度
    "volume.volume ma.visible": true,     //显示布林带均线
    "bollinger bands.median.color": "#33FF88",   //布林带中线颜色(浅绿)
    "bollinger bands.upper.linewidth": 7,  //布林带上轨宽度
    "bollinger bands.lower.linewidth": 7,  //布林带下轨宽度
    "bollinger bands.upper.color": "#FF0000",    //布林带上轨颜色(红色)
    "bollinger bands.lower.color": "#0000FF",    //布林带下轨颜色(蓝色)
    "bollinger bands.upper.linewidth": 7,   //布林带上轨宽度
    "bollinger bands.upper.linewidth": 7,   //布林带下轨宽度
  },
  debug: true, //启用调试模式

  //charts_storage_url: 'https://saveload.tradingview.com',
  charts_storage_api_version: "1.1",
  client_id: 'trading_platform_demo',
  user_id: 'public_user',
  favorites: {
    intervals: ["1", "15", "30", "60", "240", "1D", "W", "M"],  //图表周期 
    chartTypes: ["Area", "Line"]              //图表类型
  },
  rss_news_feed: {
    "default": [{
      url: "https://demo-feed-data.tradingview.com/news?symbol={SYMBOL}",
      name: "Yahoo Finance"
    }]
  },


})

// 触发保存布局到本地文件
function saveLayoutToLocal () {
  widget.activeChart().save((stateJson) => {
    const blob = new Blob([JSON.stringify(stateJson)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'tradingview_layout.json'
    a.click()
    URL.revokeObjectURL(url)
  })
}
