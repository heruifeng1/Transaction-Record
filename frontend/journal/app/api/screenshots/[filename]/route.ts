import fs from "node:fs";
import { resolveScreenshotPath, screenshotContentType } from "@/lib/screenshots";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ filename: string }> }) {
  const { filename } = await context.params;
  let decoded: string;
  try {
    decoded = decodeURIComponent(filename);
  } catch {
    return new Response("Invalid filename", { status: 400 });
  }

  const target = resolveScreenshotPath(decoded);
  if (!target) {
    return new Response("Not Found", { status: 404 });
  }

  const data = fs.readFileSync(target);
  return new Response(data, {
    headers: {
      "Content-Type": screenshotContentType(decoded),
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
