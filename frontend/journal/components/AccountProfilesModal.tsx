"use client";

import { useEffect, useState } from "react";
import {
  ACCOUNT_STATUSES,
  ACCOUNT_STATUS_META,
  formatAccountTag,
} from "@/lib/accounts";
import type { AccountProfile, AccountStatus } from "@/lib/types";

export interface AccountSummaryItem {
  account: string;
  orderCount: number;
  netProfit: number;
}

interface DraftProfile {
  platform: string;
  accountType: string;
  accountSize: string;
  status: AccountStatus;
  note: string;
}

function signedMoney(value: number): string {
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

export default function AccountProfilesModal({
  accounts,
  profiles,
  focusAccount,
  onSaved,
  onClose,
}: {
  accounts: AccountSummaryItem[];
  profiles: Record<string, AccountProfile>;
  focusAccount?: string;
  onSaved: (profile: AccountProfile) => void;
  onClose: () => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, DraftProfile>>(() => {
    const initial: Record<string, DraftProfile> = {};
    for (const item of accounts) {
      const existing = profiles[item.account];
      initial[item.account] = {
        platform: existing?.platform ?? "",
        accountType: existing?.accountType ?? "",
        accountSize: existing?.accountSize ?? "",
        status: existing?.status ?? "active",
        note: existing?.note ?? "",
      };
    }
    return initial;
  });
  const [savingAccount, setSavingAccount] = useState<string | null>(null);
  const [savedAccount, setSavedAccount] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const orderedAccounts = [...accounts].sort((a, b) => {
    if (focusAccount) {
      if (a.account === focusAccount) return -1;
      if (b.account === focusAccount) return 1;
    }
    return a.account.localeCompare(b.account);
  });

  function updateDraft(account: string, patch: Partial<DraftProfile>) {
    setDrafts((prev) => ({
      ...prev,
      [account]: {
        ...(prev[account] ?? {
          platform: "",
          accountType: "",
          accountSize: "",
          status: "active" as AccountStatus,
          note: "",
        }),
        ...patch,
      },
    }));
  }

  async function saveAccount(account: string) {
    const draft = drafts[account];
    if (!draft) return;
    setSavingAccount(account);
    setErrorMsg("");
    try {
      const response = await fetch(`/api/accounts/${encodeURIComponent(account)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      const payload = (await response.json()) as { profile?: AccountProfile; error?: string };
      if (!response.ok || !payload.profile) {
        throw new Error(payload.error || "保存账户标记失败");
      }
      onSaved(payload.profile);
      setSavedAccount(account);
      setTimeout(() => {
        setSavedAccount((cur) => (cur === account ? null : cur));
      }, 2000);
    } catch (reason) {
      setErrorMsg(reason instanceof Error ? reason.message : "保存失败");
    } finally {
      setSavingAccount(null);
    }
  }

  return (
    <div
      className="import-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="账户属性与状态标记"
      onClick={onClose}
    >
      <div className="account-modal" onClick={(e) => e.stopPropagation()}>
        <div className="account-modal-head">
          <div>
            <h2>账户属性与状态标记</h2>
            <p className="account-modal-sub">
              记录每个账户的平台、种类、规模（例如 <code>lucid-flex-50K</code>）及当前状态。
            </p>
          </div>
          <button type="button" className="account-modal-close" onClick={onClose}>
            关闭
          </button>
        </div>

        {errorMsg ? <div className="account-modal-error">{errorMsg}</div> : null}

        <datalist id="account-platform-list">
          <option value="lucid" />
          <option value="hyperprop" />
          <option value="fundednext" />
          <option value="apex" />
          <option value="topstep" />
          <option value="takeprofit" />
          <option value="myfundedfutures" />
          <option value="实盘" />
        </datalist>
        <datalist id="account-type-list">
          <option value="flex" />
          <option value="pro" />
          <option value="standard" />
          <option value="eval" />
          <option value="funded" />
          <option value="express" />
          <option value="live" />
        </datalist>
        <datalist id="account-size-list">
          <option value="25K" />
          <option value="50K" />
          <option value="100K" />
          <option value="150K" />
          <option value="250K" />
          <option value="300K" />
        </datalist>

        <div className="account-modal-list">
          {orderedAccounts.length === 0 ? (
            <div className="account-modal-empty">暂无可标记的账户，请先导入成交记录。</div>
          ) : (
            orderedAccounts.map((item) => {
              const draft = drafts[item.account] ?? {
                platform: "",
                accountType: "",
                accountSize: "",
                status: "active" as AccountStatus,
                note: "",
              };
              const tag = formatAccountTag(draft);
              const meta = ACCOUNT_STATUS_META[draft.status];
              const isSaving = savingAccount === item.account;
              const isSaved = savedAccount === item.account;

              return (
                <div
                  key={item.account}
                  className={
                    focusAccount === item.account
                      ? "account-card is-focused"
                      : "account-card"
                  }
                >
                  <div className="account-card-head">
                    <div className="account-card-title">
                      <strong>{item.account}</strong>
                      {tag ? <span className="account-tag-pill">{tag}</span> : null}
                      <span className={`account-status-pill ${meta.className}`}>
                        {meta.label}
                      </span>
                    </div>
                    <div className="account-card-stats">
                      <span>{item.orderCount} 笔</span>
                      <span className={item.netProfit >= 0 ? "up" : "down"}>
                        {signedMoney(item.netProfit)}
                      </span>
                    </div>
                  </div>

                  <div className="account-card-grid">
                    <label>
                      <span>平台</span>
                      <input
                        list="account-platform-list"
                        value={draft.platform}
                        onChange={(e) => updateDraft(item.account, { platform: e.target.value })}
                        placeholder="如 lucid / hyperprop"
                      />
                    </label>
                    <label>
                      <span>账户种类</span>
                      <input
                        list="account-type-list"
                        value={draft.accountType}
                        onChange={(e) => updateDraft(item.account, { accountType: e.target.value })}
                        placeholder="如 flex / pro"
                      />
                    </label>
                    <label>
                      <span>账户大小</span>
                      <input
                        list="account-size-list"
                        value={draft.accountSize}
                        onChange={(e) => updateDraft(item.account, { accountSize: e.target.value })}
                        placeholder="如 50K / 100K"
                      />
                    </label>
                  </div>

                  <div className="account-status-row" role="group" aria-label={`${item.account} 状态`}>
                    {ACCOUNT_STATUSES.map((st) => {
                      const stMeta = ACCOUNT_STATUS_META[st];
                      return (
                        <button
                          key={st}
                          type="button"
                          className={
                            draft.status === st
                              ? `account-status-btn ${stMeta.className} is-selected`
                              : `account-status-btn ${stMeta.className}`
                          }
                          onClick={() => updateDraft(item.account, { status: st })}
                        >
                          {stMeta.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="account-card-foot">
                    <input
                      className="account-note-input"
                      value={draft.note}
                      onChange={(e) => updateDraft(item.account, { note: e.target.value })}
                      placeholder="备注（如考试阶段、已出金次数、爆仓原因…）"
                    />
                    <button
                      type="button"
                      className="account-save-btn"
                      disabled={isSaving}
                      onClick={() => void saveAccount(item.account)}
                    >
                      {isSaving ? "保存中…" : isSaved ? "已保存" : "保存"}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
