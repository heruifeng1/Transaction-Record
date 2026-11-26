import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { resolveStudyAsset, studyAssetContentType } from "@/lib/study";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, context: { params: Promise<{ path: string[] }> }) {
  const { path: parts } = await context.params;
  const file = resolveStudyAsset(parts);
  if (!file) {
    return new Response("找不到学习资料附件", { status: 404 });
  }
  const stream = Readable.toWeb(createReadStream(file)) as ReadableStream;
  return new Response(stream, {
    headers: {
      "Content-Type": studyAssetContentType(file),
      "Cache-Control": "no-cache, max-age=0, must-revalidate",
    },
  });
}
