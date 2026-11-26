import fs from "node:fs";
import path from "node:path";

const STATIC_ROOT = path.resolve(
  process.env.CHART_STATIC_ROOT ||
    path.join(process.cwd(), "../chart"),
);

const MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".cur": "image/x-icon",
  ".map": "application/json; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
};

export function resolveChartFile(parts: string[]): string | null {
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  const target = path.resolve(STATIC_ROOT, ...parts);
  if (target !== STATIC_ROOT && !target.startsWith(STATIC_ROOT + path.sep)) return null;
  return target;
}

export function chartFileExists(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function chartContentType(file: string): string {
  return MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
}

export function chartCacheControl(file: string): string {
  const relative = path.relative(STATIC_ROOT, file);
  if (relative.startsWith(`charting_library${path.sep}`)) {
    return "public, max-age=31536000, immutable";
  }
  return "no-cache, max-age=0, must-revalidate";
}
