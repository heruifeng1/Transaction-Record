export type TableAlign = "left" | "center" | "right" | null;

export type InlineNode =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "strong"; children: InlineNode[] }
  | { type: "em"; children: InlineNode[] }
  | { type: "del"; children: InlineNode[] }
  | { type: "link"; href: string; children: InlineNode[] }
  | { type: "image"; src: string; alt: string; title?: string }
  | { type: "break" };

export interface ListItemNode {
  checked?: boolean;
  inlines: InlineNode[];
}

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; id: string; text: string; children: InlineNode[] }
  | { type: "paragraph"; children: InlineNode[] }
  | { type: "figure"; src: string; alt: string; title?: string }
  | { type: "blockquote"; blocks: MarkdownBlock[] }
  | { type: "code"; lang: string; code: string }
  | { type: "list"; ordered: boolean; start: number; items: ListItemNode[] }
  | { type: "table"; headers: InlineNode[][]; aligns: TableAlign[]; rows: InlineNode[][][] }
  | { type: "hr" };

export interface StudyHeading {
  level: number;
  text: string;
  id: string;
}

export interface FrontmatterResult {
  data: Record<string, string | string[]>;
  content: string;
}

export interface ParseMarkdownOptions {
  resolveImageUrl?: (rawUrl: string) => string;
  resolveLinkUrl?: (rawUrl: string) => string;
}

function unquote(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseFrontmatter(raw: string): FrontmatterResult {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return { data: {}, content: normalized };
  }

  const lines = normalized.split("\n");
  let endIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "---" || lines[i].trim() === "...") {
      endIndex = i;
      break;
    }
  }
  if (endIndex < 0) {
    return { data: {}, content: normalized };
  }

  const data: Record<string, string | string[]> = {};
  let activeListKey: string | null = null;

  for (let i = 1; i < endIndex; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;

    const listMatch = line.match(/^\s+-\s+(.*)$/);
    if (listMatch && activeListKey) {
      const val = unquote(listMatch[1]);
      if (val) {
        const cur = data[activeListKey];
        if (Array.isArray(cur)) cur.push(val);
        else data[activeListKey] = [val];
      }
      continue;
    }

    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kvMatch) {
      activeListKey = null;
      continue;
    }

    const key = kvMatch[1].trim();
    const rawValue = kvMatch[2].trim();
    if (rawValue === "") {
      data[key] = [];
      activeListKey = key;
      continue;
    }

    activeListKey = null;
    if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
      const inner = rawValue.slice(1, -1).trim();
      data[key] = inner
        ? inner
            .split(",")
            .map((part) => unquote(part))
            .filter(Boolean)
        : [];
    } else {
      data[key] = unquote(rawValue);
    }
  }

  const content = lines.slice(endIndex + 1).join("\n").replace(/^\n+/, "");
  return { data, content };
}

function isSafeLinkUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.startsWith("mailto:")) {
    return true;
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("#") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return true;
  }
  return false;
}

function parseLinkTarget(raw: string): { url: string; title?: string } {
  const s = raw.trim();
  if (!s) return { url: "" };
  const titleMatch = s.match(/^(\S+)\s+(?:"([^"]*)"|'([^']*)')$/);
  if (titleMatch) {
    return {
      url: titleMatch[1].replace(/^<|>$/g, ""),
      title: titleMatch[2] ?? titleMatch[3] ?? undefined,
    };
  }
  return { url: s.replace(/^<|>$/g, "") };
}

function findMatchingBracket(text: string, start: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === openCh) depth += 1;
    else if (text[i] === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function parseInlines(text: string, options: ParseMarkdownOptions = {}): InlineNode[] {
  const nodes: InlineNode[] = [];
  let buf = "";

  const flushBuf = () => {
    if (buf) {
      nodes.push({ type: "text", value: buf });
      buf = "";
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    // Escaped punctuation
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!|~]/.test(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    // Hard line break
    if (ch === "\n") {
      flushBuf();
      nodes.push({ type: "break" });
      i += 1;
      continue;
    }

    // Inline code
    if (ch === "`") {
      let tickCount = 1;
      while (text[i + tickCount] === "`") tickCount += 1;
      const fence = "`".repeat(tickCount);
      const closeIdx = text.indexOf(fence, i + tickCount);
      if (closeIdx >= 0) {
        flushBuf();
        nodes.push({ type: "code", value: text.slice(i + tickCount, closeIdx).trim() });
        i = closeIdx + tickCount;
        continue;
      }
    }

    // Image ![alt](url "title")
    if (ch === "!" && text[i + 1] === "[") {
      const altEnd = findMatchingBracket(text, i + 1, "[", "]");
      if (altEnd >= 0 && text[altEnd + 1] === "(") {
        const parenEnd = findMatchingBracket(text, altEnd + 1, "(", ")");
        if (parenEnd >= 0) {
          const alt = text.slice(i + 2, altEnd);
          const { url, title } = parseLinkTarget(text.slice(altEnd + 2, parenEnd));
          if (url) {
            flushBuf();
            const resolved = options.resolveImageUrl ? options.resolveImageUrl(url) : url;
            nodes.push({ type: "image", src: resolved, alt, title });
            i = parenEnd + 1;
            continue;
          }
        }
      }
    }

    // Link [label](url)
    if (ch === "[") {
      const labelEnd = findMatchingBracket(text, i, "[", "]");
      if (labelEnd >= 0 && text[labelEnd + 1] === "(") {
        const parenEnd = findMatchingBracket(text, labelEnd + 1, "(", ")");
        if (parenEnd >= 0) {
          const label = text.slice(i + 1, labelEnd);
          const { url } = parseLinkTarget(text.slice(labelEnd + 2, parenEnd));
          const resolved = options.resolveLinkUrl ? options.resolveLinkUrl(url) : url;
          if (isSafeLinkUrl(resolved)) {
            flushBuf();
            nodes.push({
              type: "link",
              href: resolved,
              children: parseInlines(label, options),
            });
            i = parenEnd + 1;
            continue;
          }
        }
      }
    }

    // Strong **...** or __...__
    if ((ch === "*" && text[i + 1] === "*") || (ch === "_" && text[i + 1] === "_")) {
      const marker = ch + ch;
      const closeIdx = text.indexOf(marker, i + 2);
      if (closeIdx > i + 2) {
        flushBuf();
        nodes.push({
          type: "strong",
          children: parseInlines(text.slice(i + 2, closeIdx), options),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (ch === "~" && text[i + 1] === "~") {
      const closeIdx = text.indexOf("~~", i + 2);
      if (closeIdx > i + 2) {
        flushBuf();
        nodes.push({
          type: "del",
          children: parseInlines(text.slice(i + 2, closeIdx), options),
        });
        i = closeIdx + 2;
        continue;
      }
    }

    // Emphasis *...* or _..._ (avoid snake_case underscores inside words)
    if (ch === "*" || (ch === "_" && (i === 0 || !/[A-Za-z0-9]/.test(text[i - 1])))) {
      let closeIdx = -1;
      for (let j = i + 1; j < text.length; j += 1) {
        if (text[j] === "\\") {
          j += 1;
          continue;
        }
        if (text[j] === ch && text[j + 1] !== ch) {
          if (ch === "_" && j + 1 < text.length && /[A-Za-z0-9]/.test(text[j + 1])) {
            continue;
          }
          closeIdx = j;
          break;
        }
      }
      if (closeIdx > i + 1) {
        flushBuf();
        nodes.push({
          type: "em",
          children: parseInlines(text.slice(i + 1, closeIdx), options),
        });
        i = closeIdx + 1;
        continue;
      }
    }

    buf += ch;
    i += 1;
  }

  flushBuf();
  return nodes;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableSeparator(line: string): TableAlign[] | null {
  if (!line.includes("|") && !/^\s*:?-{3,}:?\s*$/.test(line)) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    const c = cell.trim();
    if (!/^:?-{2,}:?$/.test(c)) return null;
    if (c.startsWith(":") && c.endsWith(":")) aligns.push("center");
    else if (c.endsWith(":")) aligns.push("right");
    else if (c.startsWith(":")) aligns.push("left");
    else aligns.push(null);
  }
  return aligns;
}

function isHrLine(line: string): boolean {
  return /^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/.test(line);
}

function makeHeadingId(text: string, seen: Map<string, number>): string {
  const base =
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/\s+/g, "-") || "section";
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? `sec-${base}` : `sec-${base}-${count + 1}`;
}

function isBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (/^\s{0,3}(```|~~~)/.test(line)) return true;
  if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
  if (isHrLine(line)) return true;
  if (/^\s{0,3}>\s?/.test(line)) return true;
  if (/^\s{0,3}[-*+]\s+/.test(line)) return true;
  if (/^\s{0,3}\d+\.\s+/.test(line)) return true;
  if (idx + 1 < lines.length && line.includes("|") && parseTableSeparator(lines[idx + 1]) !== null) {
    return true;
  }
  return false;
}

function parseBlocksInternal(
  md: string,
  options: ParseMarkdownOptions,
  headingIds: Map<string, number>,
): MarkdownBlock[] {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^\s`~]*)\s*$/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2] || "";
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
        if (closeRe.test(lines[i])) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // Heading
    const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      const rawText = headingMatch[2].trim();
      const children = parseInlines(rawText, options);
      const plain = inlinePlainText(children);
      blocks.push({
        type: "heading",
        level,
        id: makeHeadingId(plain, headingIds),
        text: plain,
        children,
      });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (isHrLine(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    // GFM Table
    if (i + 1 < lines.length && line.includes("|")) {
      const aligns = parseTableSeparator(lines[i + 1]);
      if (aligns) {
        const headerCells = splitTableRow(line);
        const colCount = Math.max(headerCells.length, aligns.length);
        const normAligns: TableAlign[] = Array.from({ length: colCount }, (_, c) => aligns[c] ?? null);
        const headers = Array.from({ length: colCount }, (_, c) =>
          parseInlines(headerCells[c] ?? "", options),
        );
        const rows: InlineNode[][][] = [];
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          const rowCells = splitTableRow(lines[i]);
          rows.push(
            Array.from({ length: colCount }, (_, c) => parseInlines(rowCells[c] ?? "", options)),
          );
          i += 1;
        }
        blocks.push({ type: "table", headers, aligns: normAligns, rows });
        continue;
      }
    }

    // Blockquote
    if (/^\s{0,3}>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i += 1;
      }
      blocks.push({
        type: "blockquote",
        blocks: parseBlocksInternal(quoteLines.join("\n"), options, headingIds),
      });
      continue;
    }

    // Unordered or Ordered List
    const ulMatch = line.match(/^\s{0,3}[-*+]\s+(.*)$/);
    const olMatch = line.match(/^\s{0,3}(\d+)\.\s+(.*)$/);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const start = olMatch ? Number(olMatch[1]) || 1 : 1;
      const items: ListItemNode[] = [];
      const itemRe = ordered ? /^\s{0,3}\d+\.\s+(.*)$/ : /^\s{0,3}[-*+]\s+(.*)$/;

      while (i < lines.length) {
        const cur = lines[i];
        const m = cur.match(itemRe);
        if (!m) break;
        let itemText = m[1];
        i += 1;
        while (
          i < lines.length &&
          lines[i].trim() &&
          /^\s{2,}/.test(lines[i]) &&
          !itemRe.test(lines[i])
        ) {
          itemText += " " + lines[i].trim();
          i += 1;
        }
        let checked: boolean | undefined;
        const taskMatch = itemText.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskMatch) {
          checked = taskMatch[1].toLowerCase() === "x";
          itemText = taskMatch[2];
        }
        items.push({
          checked,
          inlines: parseInlines(itemText, options),
        });
      }
      blocks.push({ type: "list", ordered, start, items });
      continue;
    }

    // Paragraph (or standalone image figure)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const paraText = paraLines.join("\n").trim();
    const inlines = parseInlines(paraText, options);
    if (inlines.length === 1 && inlines[0].type === "image") {
      blocks.push({
        type: "figure",
        src: inlines[0].src,
        alt: inlines[0].alt,
        title: inlines[0].title,
      });
    } else {
      blocks.push({ type: "paragraph", children: inlines });
    }
  }

  return blocks;
}

export function parseMarkdown(md: string, options: ParseMarkdownOptions = {}): MarkdownBlock[] {
  return parseBlocksInternal(md, options, new Map());
}

export function inlinePlainText(nodes: InlineNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "code":
          return node.value;
        case "image":
          return node.alt || node.title || "";
        case "break":
          return " ";
        case "strong":
        case "em":
        case "del":
        case "link":
          return inlinePlainText(node.children);
      }
    })
    .join("");
}

export function extractPlainText(blocks: MarkdownBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "heading":
        parts.push(block.text);
        break;
      case "paragraph":
        parts.push(inlinePlainText(block.children));
        break;
      case "figure":
        if (block.title) parts.push(block.title);
        else if (block.alt) parts.push(block.alt);
        break;
      case "blockquote":
        parts.push(extractPlainText(block.blocks));
        break;
      case "code":
        parts.push(block.code);
        break;
      case "list":
        for (const item of block.items) parts.push(inlinePlainText(item.inlines));
        break;
      case "table":
        parts.push(block.headers.map(inlinePlainText).join(" "));
        for (const row of block.rows) parts.push(row.map(inlinePlainText).join(" "));
        break;
      case "hr":
        break;
    }
  }
  return parts
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export function extractHeadings(blocks: MarkdownBlock[]): StudyHeading[] {
  const result: StudyHeading[] = [];
  for (const block of blocks) {
    if (block.type === "heading") {
      result.push({ level: block.level, text: block.text, id: block.id });
    } else if (block.type === "blockquote") {
      result.push(...extractHeadings(block.blocks));
    }
  }
  return result;
}
