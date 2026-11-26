#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

require(path.join(__dirname, "..", "..", "frontend", "chart", "pine_runtime.js"));

function signature(code) {
  const text = String(code || "");
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24) + ":" + text.length;
}

function compileOne(code) {
  const src = String(code || "");
  let result;
  try {
    result = globalThis.PineRuntime.compile(src);
  } catch (err) {
    result = { ok: false, error: { message: err && err.message ? err.message : String(err), line: err && err.line || 0, col: err && err.col || 0 } };
  }
  if (result && result.ok) {
    result.signature = signature(src);
    delete result.src;
  }
  return result;
}

try {
  const raw = fs.readFileSync(0, "utf8");
  const payload = raw.trim() ? JSON.parse(raw) : {};
  if (Array.isArray(payload.codes)) {
    process.stdout.write(JSON.stringify({ ok: true, results: payload.codes.map(compileOne) }));
  } else {
    process.stdout.write(JSON.stringify({ ok: true, result: compileOne(payload.code || "") }));
  }
} catch (err) {
  process.stdout.write(JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) }));
  process.exitCode = 1;
}
