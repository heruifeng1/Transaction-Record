import fs from "node:fs";
import path from "node:path";
import {
  extractHeadings,
  extractPlainText,
  parseFrontmatter,
  parseMarkdown,
  type MarkdownBlock,
  type StudyHeading,
} from "./markdown";

export type StudyKind = "article" | "snippet";
export type StudyVisibility = "private" | "public";

export interface StudyDoc {
  slug: string;
  relativePath: string;
  title: string;
  kind: StudyKind;
  author: string;
  category: string;
  tags: string[];
  thesis: string[];
  evidence: string[];
  date: string;
  visibility: StudyVisibility;
  notebook: string;
  excerpt: string;
  plainText: string;
  headings: StudyHeading[];
  blocks: MarkdownBlock[];
}

const ASSET_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
};

export function studyDocsRoot(): string {
  return path.resolve(
    process.env.STUDY_DOCS_ROOT || path.join(process.cwd(), "../../docs/study"),
  );
}

function asString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join(" / ").trim();
  return (value ?? "").trim();
}

function asStringList(value: string | string[] | undefined): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => item.trim()).filter(Boolean);
  }
  const str = (value ?? "").trim();
  return str ? [str] : [];
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function slugFromRelativePath(relPath: string): string {
  const posix = toPosixPath(relPath);
  const withoutExt = posix.replace(/\.md$/i, "");
  if (withoutExt.toLowerCase().endsWith("/index")) {
    return withoutExt.slice(0, -"/index".length);
  }
  return withoutExt;
}

export function rewriteStudyAssetUrl(rawUrl: string, docRelativePath: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("data:image/") ||
    lower.startsWith("/")
  ) {
    return trimmed;
  }
  if (lower.startsWith("javascript:") || lower.startsWith("vbscript:")) {
    return "";
  }

  const docDir = path.posix.dirname(toPosixPath(docRelativePath));
  const joined = path.posix.normalize(
    docDir === "." ? trimmed : path.posix.join(docDir, trimmed),
  );
  if (joined === ".." || joined.startsWith("../") || path.posix.isAbsolute(joined)) {
    return "";
  }
  const encoded = joined
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/api/study/assets/${encoded}`;
}

function collectMarkdownFiles(dir: string, root: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue;
    if (entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFiles(full, root, out);
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      if (entry.name.toLowerCase() === "readme.md" && dir === root) continue;
      out.push(path.relative(root, full));
    }
  }
}

export function loadStudyDocs(root = studyDocsRoot()): StudyDoc[] {
  const relFiles: string[] = [];
  collectMarkdownFiles(root, root, relFiles);

  const docs: StudyDoc[] = [];
  for (const relPath of relFiles) {
    const fullPath = path.join(root, relPath);
    let raw: string;
    try {
      raw = fs.readFileSync(fullPath, "utf8");
    } catch {
      continue;
    }

    const { data, content } = parseFrontmatter(raw);
    const blocks = parseMarkdown(content, {
      resolveImageUrl: (url) => rewriteStudyAssetUrl(url, relPath),
    });

    const headings = extractHeadings(blocks);
    const firstH1 = headings.find((h) => h.level === 1)?.text;
    const slug = slugFromRelativePath(relPath);
    const fallbackTitle = path.basename(slug);
    const title = asString(data.title) || firstH1 || fallbackTitle;

    const rawKind = asString(data.kind || data.type).toLowerCase();
    const kind: StudyKind =
      rawKind === "snippet" || rawKind === "片段" || rawKind === "摘录" ? "snippet" : "article";

    const rawVis = asString(data.visibility || data.public).toLowerCase();
    const visibility: StudyVisibility =
      rawVis === "public" || rawVis === "true" || rawVis === "公开" ? "public" : "private";

    const author = asString(data.author || data.source) || "未署名";
    const category = asString(data.category) || "未分类";
    const tags = asStringList(data.tags);
    const thesis = asStringList(data.thesis || data.point || data.points);
    const evidence = asStringList(data.evidence || data.proof || data.reference);
    const notebook = asString(data.notebook);

    let date = asString(data.date);
    if (!date) {
      try {
        const stat = fs.statSync(fullPath);
        date = stat.mtime.toISOString().slice(0, 10);
      } catch {
        date = "";
      }
    }

    const plainText = extractPlainText(blocks);
    const summarySource = thesis[0] || plainText.replace(/\n/g, " ");
    const excerpt =
      summarySource.length > 140 ? `${summarySource.slice(0, 140).trim()}…` : summarySource;

    docs.push({
      slug,
      relativePath: toPosixPath(relPath),
      title,
      kind,
      author,
      category,
      tags,
      thesis,
      evidence,
      date,
      visibility,
      notebook,
      excerpt,
      plainText,
      headings,
      blocks,
    });
  }

  docs.sort((a, b) => {
    const byDate = b.date.localeCompare(a.date);
    if (byDate !== 0) return byDate;
    return a.title.localeCompare(b.title, "zh-CN");
  });

  return docs;
}

export function searchStudyDocs(docs: StudyDoc[], query: string): StudyDoc[] {
  const q = query.trim().toLowerCase();
  if (!q) return docs;
  const terms = q.split(/\s+/).filter(Boolean);
  return docs.filter((doc) => {
    const haystack = [
      doc.title,
      doc.author,
      doc.category,
      doc.notebook,
      ...doc.tags,
      ...doc.thesis,
      ...doc.evidence,
      doc.plainText,
    ]
      .join("\n")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export function resolveStudyAsset(parts: string[], root = studyDocsRoot()): string | null {
  if (!parts.length) return null;
  const decodedParts: string[] = [];
  for (const part of parts) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (!decoded || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return null;
    }
    decodedParts.push(decoded);
  }
  const target = path.resolve(root, ...decodedParts);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  const ext = path.extname(target).toLowerCase();
  if (!ASSET_MIME[ext]) return null;
  try {
    if (!fs.statSync(target).isFile()) return null;
  } catch {
    return null;
  }
  return target;
}

export function studyAssetContentType(file: string): string {
  return ASSET_MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
}
