import type { DictGroup, DictItem } from "./types";

export interface SlashMatch {
  start: number;
  end: number;
  rawQuery: string;
  mode: "groups" | "items";
  groups: DictGroup[];
  activeGroup: DictGroup | null;
  items: DictItem[];
}

export function normalizeTrigger(raw: string): string {
  return raw
    .trim()
    .replace(/^[/／]+/, "")
    .replace(/\s+/g, " ");
}

/**
 * 在文本光标位置前识别 `/...` 或 `／...` 触发指令。
 * 若精准匹配或唯一匹配某个字典分组，则返回该分组的候选项；否则在多分组匹配或仅输入 `/` 时返回分组列表。
 */
export function detectSlashCommand(text: string, cursor: number, groups: DictGroup[]): SlashMatch | null {
  if (!groups.length || cursor < 0 || cursor > text.length) return null;
  const beforeCursor = text.slice(0, cursor);
  const lastNewline = beforeCursor.lastIndexOf("\n");
  const lineStart = lastNewline >= 0 ? lastNewline + 1 : 0;

  let slashIndex = -1;
  for (let i = cursor - 1; i >= lineStart; i -= 1) {
    const ch = beforeCursor[i];
    if (ch === "/" || ch === "／") {
      slashIndex = i;
      break;
    }
  }
  if (slashIndex < 0) return null;

  const charBefore = slashIndex > lineStart ? beforeCursor[slashIndex - 1] : "";
  // 忽略 URL（http://foo/bar）和数字比率（如 1/2）
  if (charBefore === ":" || charBefore === "/" || charBefore === "／") return null;

  const rawQuery = beforeCursor.slice(slashIndex + 1);
  if (rawQuery.includes("\n")) return null;

  const trimmed = rawQuery.replace(/^\s+/, "");
  const spaceIdx = trimmed.search(/\s/);
  const groupPart = (spaceIdx >= 0 ? trimmed.slice(0, spaceIdx) : trimmed).toLowerCase();
  const itemQuery = (spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1) : "").trim().toLowerCase();

  if (groupPart === "" && spaceIdx < 0) {
    if (/[0-9A-Za-z]/.test(charBefore)) return null;
    return {
      start: slashIndex,
      end: cursor,
      rawQuery,
      mode: "groups",
      groups,
      activeGroup: null,
      items: [],
    };
  }

  const exactGroup = groups.find(
    (g) => g.trigger.toLowerCase() === groupPart || g.name.toLowerCase() === groupPart,
  );
  if (exactGroup) {
    const filteredItems = itemQuery
      ? exactGroup.items.filter((it) => it.label.toLowerCase().includes(itemQuery))
      : exactGroup.items;
    return {
      start: slashIndex,
      end: cursor,
      rawQuery,
      mode: "items",
      groups: [exactGroup],
      activeGroup: exactGroup,
      items: filteredItems,
    };
  }

  const matchedGroups = groups.filter(
    (g) => g.trigger.toLowerCase().includes(groupPart) || g.name.toLowerCase().includes(groupPart),
  );
  if (matchedGroups.length === 0) return null;

  if (matchedGroups.length === 1) {
    const only = matchedGroups[0];
    const filteredItems = itemQuery
      ? only.items.filter((it) => it.label.toLowerCase().includes(itemQuery))
      : only.items;
    return {
      start: slashIndex,
      end: cursor,
      rawQuery,
      mode: "items",
      groups: matchedGroups,
      activeGroup: only,
      items: filteredItems,
    };
  }

  if (spaceIdx >= 0) return null;

  return {
    start: slashIndex,
    end: cursor,
    rawQuery,
    mode: "groups",
    groups: matchedGroups,
    activeGroup: null,
    items: [],
  };
}

export function applySlashSelection(
  text: string,
  start: number,
  end: number,
  replacement: string,
): { nextText: string; nextCursor: number } {
  const safeStart = Math.max(0, Math.min(start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(end, text.length));
  const prefix = text.slice(0, safeStart);
  const suffix = text.slice(safeEnd);
  const nextText = `${prefix}${replacement}${suffix}`;
  return {
    nextText,
    nextCursor: prefix.length + replacement.length,
  };
}

export function mergeCustomFieldValue(
  current: Record<string, string[]>,
  group: Pick<DictGroup, "id" | "multiSelect">,
  label: string,
): Record<string, string[]> {
  const clean = label.trim();
  if (!clean) return current;
  const existing = current[group.id] ?? [];
  if (!group.multiSelect) {
    return { ...current, [group.id]: [clean] };
  }
  if (existing.includes(clean)) return current;
  return { ...current, [group.id]: [...existing, clean] };
}

export function removeCustomFieldValue(
  current: Record<string, string[]>,
  groupId: string,
  label: string,
): Record<string, string[]> {
  const existing = current[groupId];
  if (!existing || existing.length === 0) return current;
  const filtered = existing.filter((item) => item !== label);
  const next = { ...current };
  if (filtered.length > 0) next[groupId] = filtered;
  else delete next[groupId];
  return next;
}

export function toggleCustomFieldValue(
  current: Record<string, string[]>,
  group: Pick<DictGroup, "id" | "multiSelect">,
  label: string,
): { next: Record<string, string[]>; added: boolean } {
  const clean = label.trim();
  if (!clean) return { next: current, added: false };
  const existing = current[group.id] ?? [];
  if (group.multiSelect) {
    if (existing.includes(clean)) {
      return { next: removeCustomFieldValue(current, group.id, clean), added: false };
    }
    return { next: { ...current, [group.id]: [...existing, clean] }, added: true };
  }
  return { next: { ...current, [group.id]: [clean] }, added: true };
}
