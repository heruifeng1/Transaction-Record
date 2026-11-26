"use client";

import { useMemo, useState } from "react";
import type {
  BlockConflictAction,
  ConflictItemAction,
  NewItemAction,
  OrderImportDecisions,
  OrderImportPreview,
} from "@/lib/importDiff";

export interface KlineConflictBar {
  stamp: string;
  displayTime: string;
  existing: { open: number; high: number; low: number; close: number; volume: number };
  incoming: { open: number; high: number; low: number; close: number; volume: number };
}

export interface KlineTimeBlock {
  blockId: string;
  startTime: string;
  endTime: string;
  rawStartStamp: string;
  rawEndStamp: string;
  status: "new" | "partial" | "duplicate" | "conflict";
  counts: {
    total: number;
    newCount: number;
    duplicateCount: number;
    conflictCount: number;
  };
  existingOverlapRange: {
    startTime: string;
    endTime: string;
    count: number;
  } | null;
  conflicts: KlineConflictBar[];
}

export interface KlineImportPreview {
  symbol: string;
  targetFile: string;
  availableSymbols?: string[];
  summary: {
    total: number;
    existingTotal: number;
    blocks: number;
    newCount: number;
    duplicateCount: number;
    conflictCount: number;
  };
  blocks: KlineTimeBlock[];
}

export interface KlineBlockDecision {
  importNew?: boolean;
  conflictAction?: "skip" | "overwrite";
}

export type ImportModalState =
  | {
      kind: "orders";
      file: File;
      fileName: string;
      preview: OrderImportPreview;
    }
  | {
      kind: "kline";
      content: string;
      fileName: string;
      preview: KlineImportPreview;
    };

const BLOCK_STATUS_LABELS: Record<"new" | "partial" | "duplicate" | "conflict", string> = {
  new: "纯新增块",
  partial: "部分重叠块",
  duplicate: "完全重叠块",
  conflict: "含冲突块",
};

const ITEM_STATUS_LABELS: Record<"new" | "duplicate" | "conflict", string> = {
  new: "新增",
  duplicate: "重叠",
  conflict: "冲突",
};

function formatTimeRange(start: string, end: string): string {
  const s = start.replace("T", " ");
  const e = end.replace("T", " ");
  if (s.slice(0, 10) === e.slice(0, 10)) {
    return `${s} ~ ${e.slice(11)}`;
  }
  return `${s} ~ ${e}`;
}

function formatNum(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return "";
  return String(value);
}

export default function ImportConflictModal({
  state,
  busy,
  onCancel,
  onConfirmOrders,
  onConfirmKline,
  onChangeKlineSymbol,
}: {
  state: ImportModalState;
  busy: boolean;
  onCancel: () => void;
  onConfirmOrders: (file: File, decisions: OrderImportDecisions) => Promise<void>;
  onConfirmKline: (
    content: string,
    symbol: string,
    blockDecisions: Record<string, KlineBlockDecision>,
  ) => Promise<void>;
  onChangeKlineSymbol?: (symbol: string) => Promise<void>;
}) {
  const [orderBlockDecisions, setOrderBlockDecisions] = useState<
    Record<string, { importNew: boolean; conflictAction: BlockConflictAction }>
  >({});
  const [orderItemDecisions, setOrderItemDecisions] = useState<
    Record<string, NewItemAction | ConflictItemAction>
  >({});
  const [klineBlockDecisions, setKlineBlockDecisions] = useState<
    Record<string, { importNew: boolean; conflictAction: "skip" | "overwrite" }>
  >({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const blk of state.preview.blocks) {
      if (blk.status === "conflict") init[blk.blockId] = true;
    }
    return init;
  });

  function getOrderBlockDec(blockId: string) {
    return (
      orderBlockDecisions[blockId] ?? {
        importNew: true,
        conflictAction: "skip" as BlockConflictAction,
      }
    );
  }

  function getKlineBlockDec(blockId: string) {
    return (
      klineBlockDecisions[blockId] ?? {
        importNew: true,
        conflictAction: "skip" as const,
      }
    );
  }

  function applyGlobalPreset(mode: "safe" | "overwrite") {
    if (state.kind === "orders") {
      const next: Record<string, { importNew: boolean; conflictAction: BlockConflictAction }> = {};
      for (const blk of state.preview.blocks) {
        next[blk.blockId] = {
          importNew: true,
          conflictAction: mode === "overwrite" ? "update_keep_notes" : "skip",
        };
      }
      setOrderBlockDecisions(next);
      setOrderItemDecisions({});
    } else {
      const next: Record<string, { importNew: boolean; conflictAction: "skip" | "overwrite" }> = {};
      for (const blk of state.preview.blocks) {
        next[blk.blockId] = {
          importNew: true,
          conflictAction: mode === "overwrite" ? "overwrite" : "skip",
        };
      }
      setKlineBlockDecisions(next);
    }
  }

  const liveCounts = useMemo(() => {
    let insertCount = 0;
    let updateCount = 0;
    let skipCount = 0;

    if (state.kind === "orders") {
      for (const blk of state.preview.blocks) {
        const blkDec = getOrderBlockDec(blk.blockId);
        for (const item of blk.items) {
          const override = orderItemDecisions[item.itemKey];
          let action: NewItemAction | ConflictItemAction;
          if (override) {
            action = override;
          } else if (item.status === "new") {
            action = blkDec.importNew ? "import" : "skip";
          } else if (item.status === "duplicate") {
            action =
              blkDec.conflictAction === "update_keep_notes" || blkDec.conflictAction === "overwrite_all"
                ? blkDec.conflictAction
                : "skip";
          } else {
            action = blkDec.conflictAction;
          }
          if (action === "import" || action === "insert_as_new") insertCount += 1;
          else if (action === "update_keep_notes" || action === "overwrite_all") updateCount += 1;
          else skipCount += 1;
        }
      }
    } else {
      for (const blk of state.preview.blocks) {
        const blkDec = getKlineBlockDec(blk.blockId);
        if (blkDec.importNew) insertCount += blk.counts.newCount;
        else skipCount += blk.counts.newCount;
        skipCount += blk.counts.duplicateCount;
        if (blkDec.conflictAction === "overwrite") updateCount += blk.counts.conflictCount;
        else skipCount += blk.counts.conflictCount;
      }
    }

    return { insertCount, updateCount, skipCount };
  }, [state, orderBlockDecisions, orderItemDecisions, klineBlockDecisions]);

  async function handleConfirm() {
    if (state.kind === "orders") {
      await onConfirmOrders(state.file, {
        blockDecisions: orderBlockDecisions,
        itemDecisions: orderItemDecisions,
      });
    } else {
      await onConfirmKline(state.content, state.preview.symbol, klineBlockDecisions);
    }
  }

  const { summary } = state.preview;

  return (
    <div className="import-modal-backdrop" role="dialog" aria-modal="true" aria-label="增量导入与冲突处理">
      <div className="import-modal">
        <header className="import-modal-header">
          <div>
            <h3>{state.kind === "orders" ? "成交记录增量导入预览" : "K 线历史增量导入预览"}</h3>
            <p className="import-modal-subtitle">
              文件：{state.fileName}
              {state.kind === "kline" ? ` → 目标文件：${state.preview.targetFile}` : ""} · 共 {summary.total}{" "}
              {state.kind === "orders" ? "笔订单" : "根 K 线"} · 切分为 {summary.blocks} 个时间块
            </p>
          </div>
          <div className="import-summary-badges">
            <span className="pill pill-new">新增 {summary.newCount}</span>
            <span className="pill pill-dup">重叠 {summary.duplicateCount}</span>
            <span className="pill pill-conflict">冲突 {summary.conflictCount}</span>
          </div>
        </header>

        <div className="import-presets">
          {state.kind === "kline" ? (
            <label className="import-select-label">
              目标品种：
              <select
                aria-label="选择目标品种"
                value={state.preview.symbol}
                disabled={busy}
                onChange={(e) => {
                  const nextSym = e.target.value;
                  setKlineBlockDecisions({});
                  setExpanded({});
                  if (onChangeKlineSymbol) void onChangeKlineSymbol(nextSym);
                }}
              >
                {(state.preview.availableSymbols ?? ["MES", "MNQ", "MYM", "M2K", "MGC", "MCL", "NQ"]).map((sym) => (
                  <option key={sym} value={sym}>
                    {sym}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <span className="import-presets-label">快捷策略：</span>
          <button type="button" className="ghost" onClick={() => applyGlobalPreset("safe")} disabled={busy}>
            安全增量（只导入新增，跳过重叠/冲突）
          </button>
          <button type="button" className="ghost" onClick={() => applyGlobalPreset("overwrite")} disabled={busy}>
            {state.kind === "orders" ? "更新冲突（保留手填笔记与类型）" : "用新数据覆盖冲突 K 线"}
          </button>
        </div>

        <div className="import-blocks-list">
          {state.preview.blocks.map((block) => {
            const isOpen = !!expanded[block.blockId];
            if (state.kind === "orders") {
              const blk = block as OrderImportPreview["blocks"][number];
              const dec = getOrderBlockDec(blk.blockId);
              return (
                <section className={`import-block is-${blk.status}`} key={blk.blockId}>
                  <div className="import-block-head">
                    <div className="import-block-meta">
                      <span className={`pill pill-${blk.status === "duplicate" ? "dup" : blk.status}`}>
                        {BLOCK_STATUS_LABELS[blk.status]}
                      </span>
                      <strong>{formatTimeRange(blk.startTime, blk.endTime)}</strong>
                      <span className="import-block-tags">
                        {blk.symbols.join(" / ")} · {blk.accounts.join(" / ")}
                      </span>
                    </div>
                    <div className="import-block-counts">
                      <span className="up">+{blk.counts.newCount} 新增</span>
                      <span>{blk.counts.duplicateCount} 重叠</span>
                      <span className={blk.counts.conflictCount > 0 ? "down" : ""}>
                        {blk.counts.conflictCount} 冲突
                      </span>
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => setExpanded((prev) => ({ ...prev, [blk.blockId]: !isOpen }))}
                      >
                        {isOpen ? "收起明细" : `查看明细 (${blk.counts.total})`}
                      </button>
                    </div>
                  </div>

                  {blk.existingOverlapRange ? (
                    <p className="import-overlap-hint">
                      与库内已有时段重叠（{formatTimeRange(blk.existingOverlapRange.startTime, blk.existingOverlapRange.endTime)}，共{" "}
                      {blk.existingOverlapRange.count} 笔）
                    </p>
                  ) : null}

                  <div className="import-block-controls">
                    {blk.counts.newCount > 0 ? (
                      <label className="import-check">
                        <input
                          type="checkbox"
                          checked={dec.importNew}
                          onChange={(e) =>
                            setOrderBlockDecisions((prev) => ({
                              ...prev,
                              [blk.blockId]: { ...dec, importNew: e.target.checked },
                            }))
                          }
                        />
                        导入本块新增（{blk.counts.newCount} 笔）
                      </label>
                    ) : null}

                    {blk.counts.duplicateCount > 0 || blk.counts.conflictCount > 0 ? (
                      <label className="import-select-label">
                        重叠/冲突处理：
                        <select
                          value={dec.conflictAction}
                          onChange={(e) =>
                            setOrderBlockDecisions((prev) => ({
                              ...prev,
                              [blk.blockId]: {
                                ...dec,
                                conflictAction: e.target.value as BlockConflictAction,
                              },
                            }))
                          }
                        >
                          <option value="skip">跳过重叠/冲突（保留库内旧数据）</option>
                          <option value="update_keep_notes">仅更新数值（保留手填笔记与类型）</option>
                          <option value="overwrite_all">全部覆盖（重算类型，仍保留手填笔记）</option>
                        </select>
                      </label>
                    ) : null}
                  </div>

                  {isOpen ? (
                    <div className="import-block-details">
                      <table>
                        <thead>
                          <tr>
                            <th>状态</th>
                            <th>编号</th>
                            <th>方向</th>
                            <th>入场 / 出场</th>
                            <th>盈利</th>
                            <th>差异</th>
                            <th>单笔处理</th>
                          </tr>
                        </thead>
                        <tbody>
                          {blk.items.map((item) => {
                            const override = orderItemDecisions[item.itemKey];
                            const effective =
                              override ??
                              (item.status === "new"
                                ? dec.importNew
                                  ? "import"
                                  : "skip"
                                : item.status === "duplicate"
                                  ? dec.conflictAction === "update_keep_notes" ||
                                    dec.conflictAction === "overwrite_all"
                                    ? dec.conflictAction
                                    : "skip"
                                  : dec.conflictAction);
                            return (
                              <tr key={item.itemKey}>
                                <td>
                                  <span
                                    className={`pill pill-${item.status === "duplicate" ? "dup" : item.status}`}
                                  >
                                    {ITEM_STATUS_LABELS[item.status]}
                                  </span>
                                </td>
                                <td>#{item.incoming.tradeNumber}</td>
                                <td>{item.incoming.side === "long" ? "多" : "空"}</td>
                                <td>
                                  {item.incoming.entryTime.slice(11)} ({formatNum(item.incoming.entryPrice)}) →{" "}
                                  {item.incoming.exitTime.slice(11)} ({formatNum(item.incoming.exitPrice)})
                                </td>
                                <td>{formatNum(item.incoming.profit)}</td>
                                <td className="import-diffs-cell">
                                  {item.diffs.length === 0 ? (
                                    <span className="muted">—</span>
                                  ) : (
                                    item.diffs.map((d) => (
                                      <span className="diff-chip" key={d.field}>
                                        {d.label}: {String(d.existing ?? "空")} → {String(d.incoming ?? "空")}
                                      </span>
                                    ))
                                  )}
                                </td>
                                <td>
                                  {item.status === "new" ? (
                                    <select
                                      value={effective}
                                      onChange={(e) =>
                                        setOrderItemDecisions((prev) => ({
                                          ...prev,
                                          [item.itemKey]: e.target.value as NewItemAction,
                                        }))
                                      }
                                    >
                                      <option value="import">导入</option>
                                      <option value="skip">跳过</option>
                                    </select>
                                  ) : (
                                    <select
                                      value={effective}
                                      onChange={(e) =>
                                        setOrderItemDecisions((prev) => ({
                                          ...prev,
                                          [item.itemKey]: e.target.value as ConflictItemAction,
                                        }))
                                      }
                                    >
                                      <option value="skip">跳过（保留旧记录）</option>
                                      <option value="update_keep_notes">更新数值（保留笔记与类型）</option>
                                      <option value="overwrite_all">覆盖并重算类型</option>
                                      <option value="insert_as_new">作为新记录保留两条</option>
                                    </select>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                </section>
              );
            }

            const kblk = block as KlineTimeBlock;
            const kdec = getKlineBlockDec(kblk.blockId);
            return (
              <section className={`import-block is-${kblk.status}`} key={kblk.blockId}>
                <div className="import-block-head">
                  <div className="import-block-meta">
                    <span className={`pill pill-${kblk.status === "duplicate" ? "dup" : kblk.status}`}>
                      {BLOCK_STATUS_LABELS[kblk.status]}
                    </span>
                    <strong>{kblk.startTime} ~ {kblk.endTime} (北京时间)</strong>
                  </div>
                  <div className="import-block-counts">
                    <span className="up">+{kblk.counts.newCount} 新增</span>
                    <span>{kblk.counts.duplicateCount} 重叠</span>
                    <span className={kblk.counts.conflictCount > 0 ? "down" : ""}>
                      {kblk.counts.conflictCount} 冲突
                    </span>
                    {kblk.conflicts.length > 0 ? (
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => setExpanded((prev) => ({ ...prev, [kblk.blockId]: !isOpen }))}
                      >
                        {isOpen ? "收起冲突" : `查看冲突 (${kblk.counts.conflictCount})`}
                      </button>
                    ) : null}
                  </div>
                </div>

                {kblk.existingOverlapRange ? (
                  <p className="import-overlap-hint">
                    与本地 K 线文件重叠（{kblk.existingOverlapRange.startTime} ~ {kblk.existingOverlapRange.endTime}，共{" "}
                    {kblk.existingOverlapRange.count} 根）
                  </p>
                ) : null}

                <div className="import-block-controls">
                  {kblk.counts.newCount > 0 ? (
                    <label className="import-check">
                      <input
                        type="checkbox"
                        checked={kdec.importNew}
                        onChange={(e) =>
                          setKlineBlockDecisions((prev) => ({
                            ...prev,
                            [kblk.blockId]: { ...kdec, importNew: e.target.checked },
                          }))
                        }
                      />
                      导入本块新增（{kblk.counts.newCount} 根）
                    </label>
                  ) : null}

                  {kblk.counts.conflictCount > 0 ? (
                    <label className="import-select-label">
                      冲突 K 线处理：
                      <select
                        value={kdec.conflictAction}
                        onChange={(e) =>
                          setKlineBlockDecisions((prev) => ({
                            ...prev,
                            [kblk.blockId]: {
                              ...kdec,
                              conflictAction: e.target.value as "skip" | "overwrite",
                            },
                          }))
                        }
                      >
                        <option value="skip">跳过冲突（保留旧 K 线）</option>
                        <option value="overwrite">用新数据覆盖冲突 K 线</option>
                      </select>
                    </label>
                  ) : null}
                </div>

                {isOpen && kblk.conflicts.length > 0 ? (
                  <div className="import-block-details">
                    <table>
                      <thead>
                        <tr>
                          <th>北京时间</th>
                          <th>原 O / H / L / C / V</th>
                          <th>新 O / H / L / C / V</th>
                        </tr>
                      </thead>
                      <tbody>
                        {kblk.conflicts.map((bar) => (
                          <tr key={bar.stamp}>
                            <td>{bar.displayTime}</td>
                            <td>
                              {bar.existing.open} / {bar.existing.high} / {bar.existing.low} / {bar.existing.close} /{" "}
                              {bar.existing.volume}
                            </td>
                            <td className="diff-highlight">
                              {bar.incoming.open} / {bar.incoming.high} / {bar.incoming.low} / {bar.incoming.close} /{" "}
                              {bar.incoming.volume}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>

        <footer className="import-modal-footer">
          <span className="import-live-plan">
            执行计划：新增 <strong>{liveCounts.insertCount}</strong> · 更新/覆盖{" "}
            <strong>{liveCounts.updateCount}</strong> · 跳过 <strong>{liveCounts.skipCount}</strong>
          </span>
          <div className="import-modal-actions">
            <button type="button" className="ghost" onClick={onCancel} disabled={busy}>
              取消
            </button>
            <button type="button" className="primary" onClick={() => void handleConfirm()} disabled={busy}>
              {busy ? "正在提交…" : "确认执行导入"}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
