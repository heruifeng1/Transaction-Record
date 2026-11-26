import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { chartCacheControl, chartContentType, chartFileExists, resolveChartFile } from "@/lib/chartStatic";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ path: string[] }> }) {
  const { path: parts } = await context.params;
  const file = resolveChartFile(parts);
  if (!file || !chartFileExists(file)) {
    return new Response("找不到图表文件", { status: 404 });
  }
  const stream = Readable.toWeb(createReadStream(file)) as ReadableStream;
  return new Response(stream, {
    headers: {
      "Content-Type": chartContentType(file),
      "Cache-Control": chartCacheControl(file),
    },
  });
}
