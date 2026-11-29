import fs from "node:fs";
import path from "node:path";
import { analyzeOrderEfficiency } from "@/lib/efficiency";
import { getDb, getOrderById, listDictGroups } from "@/lib/db";
import { rootSymbol } from "@/lib/groupSessions";
import { resolveScreenshotPath } from "@/lib/screenshots";
import { studyDocsRoot } from "@/lib/study";

export const runtime = "nodejs";

function yamlSafe(text: string): string {
  return JSON.stringify(text);
}

export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const orderId = decodeURIComponent(id);
  const db = getDb();
  const order = getOrderById(db, orderId);
  if (!order) {
    return Response.json({ error: "找不到这笔订单" }, { status: 404 });
  }

  const dictGroups = listDictGroups(db);
  const sym = rootSymbol(order.symbol);
  const datePart = order.entryTime.slice(0, 10) || new Date().toISOString().slice(0, 10);
  const sideLabel = order.side === "long" ? "做多" : "做空";
  const trendLabel =
    order.trendAlignment === "with_trend"
      ? "顺势"
      : order.trendAlignment === "counter_trend"
        ? "逆势"
        : "未标注方向";
  const styleLabel = order.tradeStyle === "swing" ? "波段" : "Scalp";
  const gradeLabel =
    order.reviewGrade === "a_plus"
      ? "A+ 经典范例"
      : order.reviewGrade === "red_flag"
        ? "红牌警示案例"
        : "交易复盘案例";
  const profitText =
    order.profit == null
      ? "—"
      : `${order.profit > 0 ? "+" : order.profit < 0 ? "-" : ""}$${Math.abs(order.profit).toFixed(2)}`;

  const tags: string[] = [gradeLabel, sym, trendLabel, styleLabel];
  const tagDetails: string[] = [];
  for (const g of dictGroups) {
    const vals = (order.customFields ?? {})[g.id] ?? [];
    if (vals.length > 0) {
      tagDetails.push(`- **${g.name}**：${vals.join("、")}`);
      tags.push(...vals);
    }
  }
  const uniqueTags = [...new Set(tags)];

  const eff = analyzeOrderEfficiency(order);
  const docsRoot = studyDocsRoot();
  const assetDir = path.join(docsRoot, "assets", "playbook");
  const embeddedImages: string[] = [];
  for (const shot of order.screenshots ?? []) {
    const src = resolveScreenshotPath(shot);
    if (!src) continue;
    fs.mkdirSync(assetDir, { recursive: true });
    const dest = path.join(assetDir, shot);
    if (!fs.existsSync(dest)) {
      fs.copyFileSync(src, dest);
    }
    embeddedImages.push(`assets/playbook/${shot}`);
  }

  const safeTradeNum = order.tradeNumber.replace(/[^a-zA-Z0-9_-]+/g, "") || "trade";
  const gradeSlug =
    order.reviewGrade === "a_plus" ? "aplus" : order.reviewGrade === "red_flag" ? "redflag" : "case";
  const relPath = `playbook-${gradeSlug}-${datePart}-${sym.toLowerCase()}-${safeTradeNum}.md`;
  const fullPath = path.join(docsRoot, relPath);
  const title = `${gradeLabel}｜#${order.tradeNumber} ${sym} ${sideLabel} (${profitText})`;

  const thesisList: string[] = [];
  if (order.background.trim()) thesisList.push(`市场背景：${order.background.trim()}`);
  if (order.improvement.trim()) thesisList.push(`关键反思：${order.improvement.trim()}`);
  if (thesisList.length === 0 && order.description.trim()) {
    thesisList.push(order.description.trim());
  }

  const lines: string[] = [
    "---",
    `title: ${yamlSafe(title)}`,
    `kind: "snippet"`,
    `author: "实战复盘库"`,
    `category: ${yamlSafe(gradeLabel)}`,
    `notebook: "Al Brooks 实战案例库"`,
    `date: ${yamlSafe(datePart)}`,
    `visibility: "private"`,
    "tags:",
    ...uniqueTags.map((t) => `  - ${yamlSafe(t)}`),
  ];
  if (thesisList.length > 0) {
    lines.push("thesis:");
    lines.push(...thesisList.map((t) => `  - ${yamlSafe(t)}`));
  }
  lines.push("---", "");
  lines.push(`# ${title}`, "");
  lines.push(
    `- **成交时间**：${order.entryTime.replace("T", " ")} ~ ${order.exitTime.slice(11, 19)}（持仓 ${eff.durationLabel}）`,
  );
  lines.push(`- **价格区间**：${order.entryPrice ?? "—"} → ${order.exitPrice ?? "—"} · 方向 ${sideLabel}（${trendLabel} / ${styleLabel}）`);
  lines.push(
    `- **盈亏与效率**：净盈亏 **${profitText}**${eff.maeMag != null ? ` · MAE -$${eff.maeMag.toFixed(2)}` : ""}${eff.mfeMag != null ? ` · MFE +$${eff.mfeMag.toFixed(2)}` : ""}${eff.capturePct != null ? ` · 捕获率 ${eff.capturePct}%` : ""}`,
  );
  if (tagDetails.length > 0) {
    lines.push(...tagDetails);
  }
  if (eff.alerts.length > 0) {
    lines.push(`- **系统效率诊断**：${eff.alerts.map((a) => `${a.label}（${a.detail}）`).join("；")}`);
  }
  lines.push("");

  if (order.background.trim()) {
    lines.push("## 市场背景", "", order.background.trim(), "");
  }
  if (order.description.trim()) {
    lines.push("## 入场依据", "", order.description.trim(), "");
  }
  if (order.improvement.trim()) {
    lines.push("## 复盘改进 / 纪律教训", "", order.improvement.trim(), "");
  }
  if (embeddedImages.length > 0) {
    lines.push("## K 线图实盘截图", "");
    embeddedImages.forEach((imgPath, idx) => {
      lines.push(`![#${order.tradeNumber} ${sym} 截图 ${idx + 1}](${imgPath})`, "");
    });
  }

  fs.mkdirSync(docsRoot, { recursive: true });
  fs.writeFileSync(fullPath, lines.join("\n"), "utf8");

  return Response.json({
    slug: relPath.replace(/\.md$/i, ""),
    relativePath: relPath,
    title,
  });
}
