import fs from "node:fs";
import path from "node:path";
import { getDb, listDictGroups, listOrders } from "@/lib/db";
import { studyDocsRoot } from "@/lib/study";
import { generateWeeklyReportMarkdown } from "@/lib/weeklyReport";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function parseReportQuery(url: URL) {
  return {
    from: url.searchParams.get("from") || undefined,
    to: url.searchParams.get("to") || undefined,
    onlyReviewed: url.searchParams.get("onlyReviewed") === "1",
    account: url.searchParams.get("account") || undefined,
    symbol: url.searchParams.get("symbol") || undefined,
    title: url.searchParams.get("title") || undefined,
  };
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const options = parseReportQuery(url);
  const download = url.searchParams.get("download") === "1";

  const db = getDb();
  const orders = listOrders(db);
  const dictGroups = listDictGroups(db);
  const result = generateWeeklyReportMarkdown(orders, dictGroups, options);

  if (download) {
    return new Response(result.markdown, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="${result.filename}"`,
      },
    });
  }

  return Response.json({
    filename: result.filename,
    markdown: result.markdown,
  });
}

export async function POST(request: Request) {
  const body = (await request.json()) as {
    from?: string;
    to?: string;
    onlyReviewed?: boolean;
    account?: string;
    symbol?: string;
    title?: string;
  };
  const db = getDb();
  const orders = listOrders(db);
  const dictGroups = listDictGroups(db);
  const result = generateWeeklyReportMarkdown(orders, dictGroups, {
    from: body.from || undefined,
    to: body.to || undefined,
    onlyReviewed: Boolean(body.onlyReviewed),
    account: body.account || undefined,
    symbol: body.symbol || undefined,
    title: body.title || undefined,
  });

  const dateStr = body.to || body.from || new Date().toISOString().slice(0, 10);
  const titleLine = result.markdown.split("\n")[0]?.replace(/^#\s*/, "") || "复盘周报";
  const frontmatter = [
    "---",
    `title: ${JSON.stringify(titleLine)}`,
    `kind: "article"`,
    `author: "自动复盘系统"`,
    `category: "复盘周报"`,
    `notebook: "实战周报归档"`,
    `date: ${JSON.stringify(dateStr)}`,
    `visibility: "private"`,
    "tags:",
    '  - "复盘周报"',
    '  - "价格行为"',
    "---",
    "",
  ].join("\n");

  const docsRoot = studyDocsRoot();
  fs.mkdirSync(docsRoot, { recursive: true });
  const fullPath = path.join(docsRoot, result.filename);
  fs.writeFileSync(fullPath, `${frontmatter}${result.markdown}\n`, "utf8");

  return Response.json({
    slug: result.filename.replace(/\.md$/i, ""),
    relativePath: result.filename,
    title: titleLine,
  });
}
