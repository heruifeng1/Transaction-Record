# Deployment

## Current layout

- Physical project directory: `/www/wwwroot/tv0919`
- Public browser prefix: `https://156.239.47.50/tv/`
- Backend listen port: `8001`
- Python routes remain `/api/*`, `/ws/*`, `/static/*`

The physical directory and public URL prefix are independent. The project does not hard-code `/tv`; the frontend derives the prefix from the page URL. Changing `/tv` to another public path later only requires changing the reverse-proxy configuration.

## Filesystem

    /www/wwwroot/tv0919/
      market_data_server.py
      strategy_backtest.py
      providers/
      tests/
      runtime/                    # created automatically; not included in release ZIP
        market_settings.json      # provider + current chart symbol/interval
      static/
        market_chart.html
        market_datafeed.js
        pine_runtime.js
        pine_editor.js
        replay.js
        charting_library/         # fixed TradingView library, installed separately
      requirements.txt
      .env.example

The application package contains no local USA500 history data and no Moomoo/OpenD dependency.

## TradingView library

Install the fixed `TradingView_Charting_Library_v31.1.0_fixed.zip` once so this path exists:

    /www/wwwroot/tv0919/static/charting_library/charting_library.js

Normal project updates must not overwrite `static/charting_library/`.

## Python service

    cd /www/wwwroot/tv0919
    python3 -m venv venv
    ./venv/bin/pip install -r requirements.txt
    ./venv/bin/python market_data_server.py

Default listen address:

    0.0.0.0:8001

## Server-side data-source preference

The native TradingView menu contains OKX/Binance selection. The selected provider is saved on the server at:

    /www/wwwroot/tv0919/runtime/market_settings.json

The same file also stores the current chart symbol and interval. These values are not written into the browser URL. Changing phones/browsers therefore keeps the same server-wide provider and chart state. The `runtime/` file is not included in update ZIPs, so later project replacements do not reset the selection.

Optional environment override:

    TV_RUNTIME_SETTINGS_FILE=/some/persistent/path/market_settings.json

Before a menu selection exists, `TV_DEFAULT_PROVIDER=OKX` is used.

## Nginx example for `/tv`

Nginx should strip the external `/tv/` prefix before proxying to the backend. The backend root now serves `market_chart.html` directly (no redirect), so the browser can stay on the clean URL `https://host/tv/` while static assets are requested from `/tv/static/...`:

    location = /tv {
        return 301 /tv/;
    }

    location /tv/ {
        proxy_pass http://127.0.0.1:8001/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

The trailing `/` in `proxy_pass http://127.0.0.1:8001/;` is important because `/tv/api/...` must become `/api/...` at the Python service.

## UI policy in this release

The old external toolbar has been removed. The visible chart area is the TradingView interface itself.

- Data-source selection: native main menu
- Symbol search: TradingView native search
- Interval selection: TradingView native toolbar
- Indicators/settings: native main menu / TradingView UI
- Pine editor: native main menu only; no bottom-right floating Pine button
- Desktop: TradingView native right toolbar is available, including Data Window / Object Tree support
- Desktop native main menu: `对象树` opens the native Object Tree; `右侧工具栏 ✓` shows/hides the whole Widget Bar via TradingView API
- Mobile: right toolbar remains hidden to preserve chart space; the two desktop Widget Bar menu items are not shown
- Data-source switch: hot switch only; the page is not reloaded

## Clean URL behavior

The chart shell supports both forms without code changes:

    /tv/
    /tv/static/market_chart.html

At `/tv/`, frontend assets are resolved to `/tv/static/...`, APIs to `/tv/api/...`, and WebSocket to `/tv/ws/...`. The same logic works if `/tv` is later renamed to `/chart`, `/trade`, or another reverse-proxy prefix. After the page starts, symbol/interval/provider operations do not append query parameters or hashes; the address bar stays at the clean public root such as `/tv/`.

## Updating the project

After replacing project files, **restart the Python service listening on port 8001**.
Static HTML/JS files are read from disk immediately, but FastAPI routes are loaded into the Python process at startup. If the service is not restarted, a new frontend can call an older backend and provider switching may return HTTP 404.

The fixed `static/charting_library/` directory does not need to be uploaded again.

## Theme

The server default is `dark`. Override in `.env` when needed:

```ini
TV_DEFAULT_THEME=dark
```

Runtime theme changes are saved in `runtime/market_settings.json`, which is intentionally not included in release ZIPs.

## Cache behavior

The backend sets explicit client-cache headers:

- fixed `static/charting_library/*`: one year + `immutable`
- project static assets with a version query (`?v=`): seven days + `immutable`
- chart shell HTML: revalidate on every open
- APIs: `no-store`

When a project JS/CSS file changes, increment its `?v=` reference in `market_chart.html`. Normal project releases already do this.

## Right toolbar persistence

The desktop Widget Bar visibility chosen from the native menu is stored with the other single-user settings in `runtime/market_settings.json`. To change only the first-run default, set:

```ini
TV_DEFAULT_RIGHT_TOOLBAR=1
```

## Responsive mode note

The application itself switches between mobile and desktop presentation on viewport resize without a page reload. A browser's own “Request desktop site / mobile site” command is a browser navigation action and can force a reload; application JavaScript cannot cancel that browser-level navigation.

## Paper Trading

Paper Trading is disabled by default. Enable it from the existing native main menu (`模拟交易`).
The switch is persisted in `runtime/market_settings.json`; simulated account state is persisted separately in `runtime/paper_trading.json`.

When enabled, TradingView's native Trading Platform controls are used for the order ticket, Buy/Sell buttons, chart order/position updates and Account Manager. The implementation never sends private/trading requests to OKX or Binance; it only consumes the existing public market-data providers.

The runtime directory must be writable by the Python service user. It is created automatically if permissions allow it.

## 价格警报

警报定义与触发历史保存在：

```text
runtime/price_alerts.json
```

该文件不会包含在项目更新 ZIP 中，因此覆盖更新不会清空已有警报。

可选 `.env`：

```ini
# TV_ALERT_STATE_FILE=/www/wwwroot/tv0919/runtime/price_alerts.json
TV_ALERT_MAX_EVENTS=500
```

警报与模拟交易共享独立后台行情监听；只要存在启用中的警报，即使模拟交易关闭、浏览器全部退出，服务器仍会保持相关品种的行情订阅。

## Server-backed Pine editor and compiler

Pine source is no longer stored primarily in the browser. The server persists the single-user Pine library at:

```text
runtime/pine_scripts.json
```

This file stores saved scripts, the current script, and the most recently added Pine study. It is deliberately excluded from project update ZIPs.

Pine compilation is also server-side. The browser posts source code to `/api/pine/compile`; the backend invokes the bundled `pine_compiler_cli.js`, which loads the project's `static/pine_runtime.js` compiler under Node.js and returns serialized AST + metainfo. The browser only turns that compiled representation into a TradingView CustomIndicator and executes the study runtime.

Node.js is therefore a runtime dependency for Pine compilation. Verify before starting the service:

```bash
node --version
```

If Node is not installed on Ubuntu 24.04, install an appropriate Node.js package/runtime before enabling Pine compilation. The compiler path can be overridden:

```ini
TV_PINE_NODE_BIN=/usr/bin/node
# TV_PINE_STATE_FILE=/www/wwwroot/tv0919/runtime/pine_scripts.json
TV_PINE_MAX_SOURCE_BYTES=512000
TV_PINE_COMPILE_TIMEOUT_SECONDS=8
TV_PINE_COMPILE_CACHE_SIZE=128
```

`/api/health` reports whether the server compiler is available.

On the first launch after upgrading from the browser-storage version, the Pine editor performs a one-time migration of legacy `tv_pine_*` browser data to the server when the server still contains only seed scripts. The old Pine browser-storage keys are removed only after the server save succeeds.

Important boundary: the text editor UI itself is still rendered in the browser, because it is a web interface, and TradingView CustomIndicator `constructor/main` execution still runs inside the browser-side Charting Library. Source persistence and compilation, however, are server-side; the browser no longer compiles Pine source locally.
