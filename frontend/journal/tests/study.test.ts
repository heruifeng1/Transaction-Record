import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractHeadings, extractPlainText, parseFrontmatter, parseMarkdown } from "../lib/markdown";
import { loadStudyDocs, resolveStudyAsset, rewriteStudyAssetUrl, searchStudyDocs } from "../lib/study";

describe("markdown frontmatter & GFM parser", () => {
  it("parses scalar, inline array, and block list frontmatter", () => {
    const raw = `---
title: 测试文章
kind: snippet
author: Al Brooks
tags: [M2B, EMA20]
thesis:
  - 观点一
  - 观点二
---

正文第一行
`;
    const { data, content } = parseFrontmatter(raw);
    expect(data.title).toBe("测试文章");
    expect(data.kind).toBe("snippet");
    expect(data.tags).toEqual(["M2B", "EMA20"]);
    expect(data.thesis).toEqual(["观点一", "观点二"]);
    expect(content.trim()).toBe("正文第一行");
  });

  it("parses GFM tables, figures, headings, quotes, and lists", () => {
    const md = `## 检查清单

![示意图](./assets/demo.png "图 1")

| 维度 | 标准 | 权重 |
| :--- | :---: | ---: |
| 背景 | **顺势** | \`100%\` |
| 信号 | 阳线 | 80% |

> 永远不要扛单

- [x] 已设止损
- [ ] 检查大周期
`;
    const blocks = parseMarkdown(md, {
      resolveImageUrl: (u) => rewriteStudyAssetUrl(u, "m2b.md"),
    });

    expect(blocks[0]).toMatchObject({ type: "heading", level: 2, text: "检查清单" });
    expect(blocks[1]).toMatchObject({
      type: "figure",
      src: "/api/study/assets/assets/demo.png",
      alt: "示意图",
      title: "图 1",
    });
    expect(blocks[2]).toMatchObject({
      type: "table",
      aligns: ["left", "center", "right"],
    });
    if (blocks[2].type === "table") {
      expect(blocks[2].headers).toHaveLength(3);
      expect(blocks[2].rows).toHaveLength(2);
    }
    expect(blocks[3].type).toBe("blockquote");
    expect(blocks[4]).toMatchObject({ type: "list", ordered: false });
    if (blocks[4].type === "list") {
      expect(blocks[4].items[0].checked).toBe(true);
      expect(blocks[4].items[1].checked).toBe(false);
    }

    expect(extractHeadings(blocks)).toHaveLength(1);
    expect(extractPlainText(blocks)).toContain("顺势");
    expect(extractPlainText(blocks)).toContain("永远不要扛单");
  });
});

describe("study document loader & asset security", () => {
  it("loads nested markdown docs, rewrites local assets, searches, and blocks path traversal", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-test-"));
    try {
      const subDir = path.join(tmpDir, "setup-a");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, "chart.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      fs.writeFileSync(
        path.join(subDir, "index.md"),
        `---
title: 双底反转
kind: article
author: 自己
category: 经典 Setup
thesis: 二次测试不破前低
date: 2026-11-26
---

![双底](./chart.png)
`,
        "utf8",
      );
      fs.writeFileSync(path.join(tmpDir, "_template.md"), "# 模板", "utf8");

      const docs = loadStudyDocs(tmpDir);
      expect(docs).toHaveLength(1);
      expect(docs[0].slug).toBe("setup-a");
      expect(docs[0].blocks[0]).toMatchObject({
        type: "figure",
        src: "/api/study/assets/setup-a/chart.png",
      });

      expect(searchStudyDocs(docs, "二次测试")).toHaveLength(1);
      expect(searchStudyDocs(docs, "不存在的词")).toHaveLength(0);

      expect(resolveStudyAsset(["setup-a", "chart.png"], tmpDir)).toBe(
        path.join(subDir, "chart.png"),
      );
      expect(resolveStudyAsset(["..", "secret.png"], tmpDir)).toBeNull();
      expect(resolveStudyAsset(["setup-a", "index.md"], tmpDir)).toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
