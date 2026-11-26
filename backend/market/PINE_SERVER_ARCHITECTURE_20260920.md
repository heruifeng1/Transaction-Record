# Pine server architecture — 2026-09-20

## Goal

Move Pine source persistence and compilation away from browser-local storage while keeping TradingView CustomIndicator integration native to the browser-side Charting Library.

## New flow

```text
Browser Pine editor UI
        |
        | GET/PUT /api/pine/scripts
        | POST    /api/pine/state
        | POST    /api/pine/compile
        v
FastAPI server
        |
        +-- runtime/pine_scripts.json
        |
        +-- PineCompilerService
              |
              +-- node pine_compiler_cli.js
                    |
                    +-- static/pine_runtime.js compiler

server result: AST + metainfo + signature
        |
        v
Browser PineRuntime.buildStudyObject()
        |
        v
TradingView custom_indicators_getter / createStudy()
```

## What moved to the server

- Pine script source persistence
- current script selection
- most recently added Pine study state
- Pine source compilation
- syntax / semantic compile errors
- compiled study library generation
- compiled-result cache

## What remains in the browser

- the editor text UI and keyboard interaction
- TradingView CustomIndicator registration
- compiled AST execution against TradingView bars
- chart rendering
- strategy backtest execution (currently)

The browser runtime intentionally does not expose `PineRuntime.compile()`, `parse()` or `tokenize()`. Those exports are available only when `pine_runtime.js` runs under Node on the server.

## Server files

- `pine_service.py` — persistent store + compiler service
- `pine_compiler_cli.js` — bounded Node compiler bridge
- `runtime/pine_scripts.json` — generated persistent data, not shipped in releases

## API

- `GET /api/pine/scripts`
- `PUT /api/pine/scripts`
- `POST /api/pine/state`
- `POST /api/pine/compile`
- `GET /api/pine/library`
- `GET /api/pine/bootstrap`

## Safety / resource bounds

- no shell execution; Python launches Node with an argument array
- Pine source is parsed by the custom Pine interpreter, not evaluated as JavaScript
- source size is bounded by `TV_PINE_MAX_SOURCE_BYTES`
- compiler subprocess has a timeout
- compiled results are cached in server memory

## Upgrade migration

The first editor initialization checks the previous `tv_pine_scripts_v1` browser store only as a migration source. When the server still contains only seed scripts and the browser contains custom scripts, those scripts are uploaded to the server first. Legacy Pine browser keys are removed only after persistence succeeds.

## Limitation

This does not make the entire Pine execution engine server-side. TradingView Advanced Charts consumes CustomIndicator constructors in the browser, so the compiled AST must still be sent to the client for study execution. Moving calculation itself to the server would require a different architecture: server-side indicator calculation plus a custom series/overlay transport, rather than the current CustomIndicator runtime.
