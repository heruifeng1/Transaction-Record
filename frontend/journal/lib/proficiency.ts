import {
  ENTRY_SETUP_GROUP_ID,
  type Order,
  type ProficiencyTone,
} from "./types";

/** 1–4 笔为摸索中（灰），≥5 为熟练（黑）。写在配置常量里便于改。 */
export const PROFICIENCY_GRAY_MAX = 4;
export const PROFICIENCY_BLACK_MIN = 5;

export interface SetupProficiency {
  label: string;
  count: number;
  liveCount: number;
  benchmarkCount: number;
  tone: ProficiencyTone;
}

export function proficiencyFromCount(count: number): ProficiencyTone {
  if (count <= 0) return "white";
  if (count < PROFICIENCY_BLACK_MIN) return "gray";
  return "black";
}

export function setupLabelsFromOrder(order: Pick<Order, "customFields">): string[] {
  return (order.customFields ?? {})[ENTRY_SETUP_GROUP_ID] ?? [];
}

export function computeSetupProficiency(orders: Order[]): SetupProficiency[] {
  const map = new Map<string, { liveCount: number; benchmarkCount: number }>();
  for (const order of orders) {
    const labels = setupLabelsFromOrder(order);
    if (labels.length === 0) continue;
    const isBench = order.source === "benchmark";
    for (const label of labels) {
      const entry = map.get(label) ?? { liveCount: 0, benchmarkCount: 0 };
      if (isBench) entry.benchmarkCount += 1;
      else entry.liveCount += 1;
      map.set(label, entry);
    }
  }
  return [...map.entries()]
    .map(([label, counts]) => {
      const count = counts.liveCount + counts.benchmarkCount;
      return {
        label,
        count,
        liveCount: counts.liveCount,
        benchmarkCount: counts.benchmarkCount,
        tone: proficiencyFromCount(count),
      };
    })
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "zh"));
}

export function proficiencyMap(orders: Order[]): Map<string, SetupProficiency> {
  return new Map(computeSetupProficiency(orders).map((item) => [item.label, item]));
}

export function orderProficiencyTone(
  order: Pick<Order, "customFields">,
  byLabel: Map<string, SetupProficiency>,
): ProficiencyTone {
  const labels = setupLabelsFromOrder(order);
  if (labels.length === 0) return "white";
  let best: SetupProficiency | null = null;
  for (const label of labels) {
    const item = byLabel.get(label);
    if (!item) continue;
    if (!best || item.count > best.count) best = item;
  }
  return best?.tone ?? "white";
}

export function proficiencyColor(tone: ProficiencyTone): string {
  if (tone === "black") return "#111111";
  if (tone === "gray") return "#9ca3af";
  return "#f5f5f5";
}

export function proficiencyLabel(tone: ProficiencyTone): string {
  if (tone === "black") return "熟练";
  if (tone === "gray") return "摸索中";
  return "未摸索";
}
