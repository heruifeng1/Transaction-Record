import type { AccountProfile, AccountStatus } from "./types";

export const ACCOUNT_STATUSES: AccountStatus[] = [
  "active",
  "passed",
  "daily_loss",
  "blown",
  "payout",
  "paused",
];

export const ACCOUNT_STATUS_META: Record<AccountStatus, { label: string; className: string }> = {
  active: { label: "进行中", className: "is-active" },
  passed: { label: "通过考试", className: "is-passed" },
  daily_loss: { label: "日损", className: "is-daily-loss" },
  blown: { label: "爆仓", className: "is-blown" },
  payout: { label: "已出金", className: "is-payout" },
  paused: { label: "暂停", className: "is-paused" },
};

export function isAccountStatus(value: unknown): value is AccountStatus {
  return typeof value === "string" && ACCOUNT_STATUSES.includes(value as AccountStatus);
}

export function formatAccountTag(
  profile?: Pick<AccountProfile, "platform" | "accountType" | "accountSize"> | null,
): string {
  if (!profile) return "";
  return [profile.platform, profile.accountType, profile.accountSize]
    .map((part) => (part ?? "").trim())
    .filter(Boolean)
    .join("-");
}

export function formatAccountOptionLabel(
  account: string,
  profile?: AccountProfile | null,
  count?: number,
): string {
  const parts: string[] = [account];
  const tag = formatAccountTag(profile);
  if (tag) parts.push(tag);
  if (profile) {
    const meta = ACCOUNT_STATUS_META[profile.status] ?? ACCOUNT_STATUS_META.active;
    parts.push(meta.label);
  }
  const base = parts.join(" · ");
  return count == null ? base : `${base}（${count}）`;
}
