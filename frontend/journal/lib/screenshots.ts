import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defaultDbPath } from "./db";

const MAX_BYTES = 10 * 1024 * 1024;

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
};

export function screenshotsDir(): string {
  return process.env.JOURNAL_SCREENSHOTS_DIR || path.resolve(path.dirname(defaultDbPath()), "screenshots");
}

function sanitizeOrderToken(orderId: string): string {
  const token = orderId.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return (token || "order").slice(0, 48);
}

export function saveOrderScreenshot(
  orderId: string,
  dataUrl: string,
  dir = screenshotsDir(),
): { filename: string; fullPath: string } {
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new Error("无效的图片数据格式，仅支持 PNG/JPEG/WEBP base64");
  }
  const mime = match[1].toLowerCase();
  const ext = MIME_TO_EXT[mime];
  if (!ext) {
    throw new Error("不支持的图片格式");
  }
  const buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (buffer.length === 0) {
    throw new Error("截图数据为空");
  }
  if (buffer.length > MAX_BYTES) {
    throw new Error("截图体积过大（上限 10MB）");
  }

  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const filename = `${sanitizeOrderToken(orderId)}_${stamp}_${rand}${ext}`;
  const fullPath = path.join(dir, filename);
  fs.writeFileSync(fullPath, buffer);
  return { filename, fullPath };
}

export function resolveScreenshotPath(filename: string, dir = screenshotsDir()): string | null {
  if (!filename || filename === "." || filename === ".." || filename.includes("/") || filename.includes("\\")) {
    return null;
  }
  const ext = path.extname(filename).toLowerCase();
  if (!EXT_TO_MIME[ext]) return null;
  const root = path.resolve(dir);
  const target = path.resolve(root, filename);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  try {
    if (!fs.statSync(target).isFile()) return null;
  } catch {
    return null;
  }
  return target;
}

export function screenshotContentType(filename: string): string {
  return EXT_TO_MIME[path.extname(filename).toLowerCase()] || "application/octet-stream";
}

export function deleteScreenshotFile(filename: string, dir = screenshotsDir()): void {
  const target = resolveScreenshotPath(filename, dir);
  if (!target) return;
  try {
    fs.unlinkSync(target);
  } catch {
    /* ignore unlink failures */
  }
}
