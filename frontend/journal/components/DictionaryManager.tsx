"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { normalizeTrigger } from "@/lib/slashDict";
import type { DictGroup, DictItem } from "@/lib/types";

export default function DictionaryManager({ initialGroups }: { initialGroups: DictGroup[] }) {
  const [groups, setGroups] = useState<DictGroup[]>(initialGroups);
  const [selectedId, setSelectedId] = useState<string>(initialGroups[0]?.id ?? "");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // 新增字段表单
  const [newName, setNewName] = useState("");
  const [newTrigger, setNewTrigger] = useState("");
  const [newMultiSelect, setNewMultiSelect] = useState(true);
  const [newShowAsColumn, setNewShowAsColumn] = useState(true);

  // 当前选中分组编辑区状态
  const selected = groups.find((g) => g.id === selectedId) ?? groups[0] ?? null;
  const [editName, setEditName] = useState(selected?.name ?? "");
  const [editTrigger, setEditTrigger] = useState(selected?.trigger ?? "");
  const [editMultiSelect, setEditMultiSelect] = useState(selected?.multiSelect ?? true);
  const [editShowAsColumn, setEditShowAsColumn] = useState(selected?.showAsColumn ?? true);
  const [newItemLabel, setNewItemLabel] = useState("");
  const [itemDrafts, setItemDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    setGroups(initialGroups);
  }, [initialGroups]);

  useEffect(() => {
    if (!selected) return;
    setEditName(selected.name);
    setEditTrigger(selected.trigger);
    setEditMultiSelect(selected.multiSelect);
    setEditShowAsColumn(selected.showAsColumn);
    setItemDrafts({});
  }, [selected?.id, selected?.name, selected?.trigger, selected?.multiSelect, selected?.showAsColumn]);

  async function refreshFromServer(preferGroupId?: string) {
    const resp = await fetch("/api/dictionary", { cache: "no-store" });
    const data = (await resp.json()) as { groups?: DictGroup[] };
    if (Array.isArray(data.groups)) {
      setGroups(data.groups);
      if (preferGroupId) setSelectedId(preferGroupId);
      else if (!data.groups.some((g) => g.id === selectedId)) {
        setSelectedId(data.groups[0]?.id ?? "");
      }
    }
  }

  async function onCreateGroup(event: React.FormEvent) {
    event.preventDefault();
    const name = newName.trim();
    if (!name || busy) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const resp = await fetch("/api/dictionary", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          trigger: normalizeTrigger(newTrigger || name) || name,
          multiSelect: newMultiSelect,
          showAsColumn: newShowAsColumn,
        }),
      });
      const payload = (await resp.json()) as DictGroup & { error?: string };
      if (!resp.ok) throw new Error(payload.error || "新建字段失败");
      setNewName("");
      setNewTrigger("");
      setNewMultiSelect(true);
      setNewShowAsColumn(true);
      await refreshFromServer(payload.id);
      setStatus(`已新增字典字段「${payload.name}」（触发词 /${payload.trigger}）`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "新建字段失败");
    } finally {
      setBusy(false);
    }
  }

  async function onSaveGroup(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || busy) return;
    const name = editName.trim();
    const trigger = normalizeTrigger(editTrigger || name);
    if (!name || !trigger) {
      setError("字段名称和触发词不能为空");
      return;
    }
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const resp = await fetch(`/api/dictionary/groups/${encodeURIComponent(selected.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name,
          trigger,
          multiSelect: editMultiSelect,
          showAsColumn: editShowAsColumn,
        }),
      });
      const payload = (await resp.json()) as DictGroup & { error?: string };
      if (!resp.ok) throw new Error(payload.error || "保存字段设置失败");
      await refreshFromServer(selected.id);
      setStatus(`已保存「${payload.name}」配置`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "保存字段设置失败");
    } finally {
      setBusy(false);
    }
  }

  async function onDeleteGroup() {
    if (!selected || busy) return;
    if (!window.confirm(`确定删除字典字段「${selected.name}」及其所有词条吗？已填写在历史订单中的标签数据会保留，但不再作为下拉选项弹出。`)) {
      return;
    }
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const resp = await fetch(`/api/dictionary/groups/${encodeURIComponent(selected.id)}`, {
        method: "DELETE",
      });
      const payload = (await resp.json()) as { ok?: boolean; error?: string };
      if (!resp.ok) throw new Error(payload.error || "删除字段失败");
      await refreshFromServer();
      setStatus(`已删除字段「${selected.name}」`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除字段失败");
    } finally {
      setBusy(false);
    }
  }

  async function onAddItem(event: React.FormEvent) {
    event.preventDefault();
    if (!selected || busy) return;
    const label = newItemLabel.trim();
    if (!label) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const resp = await fetch(`/api/dictionary/groups/${encodeURIComponent(selected.id)}/items`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label }),
      });
      const payload = (await resp.json()) as DictItem & { error?: string };
      if (!resp.ok) throw new Error(payload.error || "添加词条失败");
      setNewItemLabel("");
      await refreshFromServer(selected.id);
      setStatus(`已添加词条「${payload.label}」`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "添加词条失败");
    } finally {
      setBusy(false);
    }
  }

  async function onSaveItemLabel(item: DictItem) {
    const nextLabel = (itemDrafts[item.id] ?? item.label).trim();
    if (!nextLabel || nextLabel === item.label) return;
    setError("");
    try {
      const resp = await fetch(`/api/dictionary/items/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: nextLabel }),
      });
      const payload = (await resp.json()) as DictItem & { error?: string };
      if (!resp.ok) throw new Error(payload.error || "更新词条失败");
      await refreshFromServer(item.groupId);
      setStatus(`已更新词条「${payload.label}」`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "更新词条失败");
    }
  }

  async function onMoveItem(index: number, delta: -1 | 1) {
    if (!selected) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= selected.items.length) return;
    const a = selected.items[index];
    const b = selected.items[targetIndex];
    setError("");
    try {
      await Promise.all([
        fetch(`/api/dictionary/items/${encodeURIComponent(a.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sortOrder: targetIndex }),
        }),
        fetch(`/api/dictionary/items/${encodeURIComponent(b.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sortOrder: index }),
        }),
      ]);
      await refreshFromServer(selected.id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "调整顺序失败");
    }
  }

  async function onDeleteItem(item: DictItem) {
    setError("");
    try {
      const resp = await fetch(`/api/dictionary/items/${encodeURIComponent(item.id)}`, {
        method: "DELETE",
      });
      const payload = (await resp.json()) as { ok?: boolean; error?: string };
      if (!resp.ok) throw new Error(payload.error || "删除词条失败");
      await refreshFromServer(item.groupId);
      setStatus(`已删除词条「${item.label}」`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "删除词条失败");
    }
  }

  return (
    <div className="dict-page">
      <div className="dict-header">
        <div>
          <h1>字典表维护</h1>
          <p className="dict-subtitle">
            维护复盘快捷词条与独立结构化字段。在日志中输入 <code>/触发词</code> 即可弹出词条，选择后自动写入对应字段。
          </p>
        </div>
        <div className="dict-header-actions">
          <span className={error ? "status error" : "status"}>{error || status}</span>
          <Link href="/" className="ghost-link">返回日志</Link>
        </div>
      </div>

      <div className="dict-layout">
        <aside className="dict-sidebar">
          <div className="dict-section-title">字段分组（{groups.length}）</div>
          <div className="dict-group-list">
            {groups.map((group) => (
              <button
                type="button"
                key={group.id}
                className={selected?.id === group.id ? "dict-group-btn is-active" : "dict-group-btn"}
                onClick={() => setSelectedId(group.id)}
              >
                <div className="dict-group-name">
                  <span>{group.name}</span>
                  <span className="dict-item-count">{group.items.length} 词</span>
                </div>
                <div className="dict-group-meta">
                  <code>/{group.trigger}</code>
                  <span>{group.multiSelect ? "多选" : "单选"}</span>
                  {group.showAsColumn ? <span>独立列</span> : null}
                </div>
              </button>
            ))}
          </div>

          <form className="dict-new-group" onSubmit={onCreateGroup}>
            <div className="dict-section-title">新增字典字段</div>
            <label>
              <span>字段名称</span>
              <input
                type="text"
                placeholder="如：入场依据 / 心理状态"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
            </label>
            <label>
              <span>斜杠触发词（可选）</span>
              <input
                type="text"
                placeholder={newName.trim() ? `默认：${newName.trim()}` : "输入 / 后匹配的词"}
                value={newTrigger}
                onChange={(e) => setNewTrigger(e.target.value)}
              />
            </label>
            <div className="dict-checks">
              <label>
                <input
                  type="checkbox"
                  checked={newMultiSelect}
                  onChange={(e) => setNewMultiSelect(e.target.checked)}
                />
                允许多选标签
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={newShowAsColumn}
                  onChange={(e) => setNewShowAsColumn(e.target.checked)}
                />
                在日志中显示为独立列
              </label>
            </div>
            <button type="submit" className="primary" disabled={busy || !newName.trim()}>
              新增字段
            </button>
          </form>
        </aside>

        <section className="dict-detail">
          {selected ? (
            <>
              <div className="dict-hint-box">
                在日志的 <strong>市场背景 / 入场依据 / 复盘改进</strong> 输入框中输入{" "}
                <code>/{selected.trigger}</code>（或输入 <code>/</code> 后选择），即可弹出下方固定词条；点击选择后自动单独存入「
                <strong>{selected.name}</strong>」字段。
              </div>

              <form className="dict-group-settings" onSubmit={onSaveGroup}>
                <div className="dict-form-grid">
                  <label>
                    <span>字段名称</span>
                    <input
                      type="text"
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                    />
                  </label>
                  <label>
                    <span>斜杠触发词（/xxx）</span>
                    <input
                      type="text"
                      value={editTrigger}
                      onChange={(e) => setEditTrigger(e.target.value)}
                    />
                  </label>
                </div>
                <div className="dict-settings-row">
                  <div className="dict-checks-inline">
                    <label>
                      <input
                        type="checkbox"
                        checked={editMultiSelect}
                        onChange={(e) => setEditMultiSelect(e.target.checked)}
                      />
                      允许多选
                    </label>
                    <label>
                      <input
                        type="checkbox"
                        checked={editShowAsColumn}
                        onChange={(e) => setEditShowAsColumn(e.target.checked)}
                      />
                      在日志中展示为独立列
                    </label>
                  </div>
                  <div className="dict-settings-actions">
                    <button type="submit" className="primary" disabled={busy}>
                      保存字段设置
                    </button>
                    <button type="button" className="ghost danger-btn" disabled={busy} onClick={() => void onDeleteGroup()}>
                      删除字段
                    </button>
                  </div>
                </div>
              </form>

              <div className="dict-items-section">
                <div className="dict-section-title">
                  固定词条列表（{selected.items.length}）
                </div>
                <form className="dict-add-item" onSubmit={onAddItem}>
                  <input
                    type="text"
                    placeholder={`为「${selected.name}」新增固定词条，按回车添加…`}
                    value={newItemLabel}
                    onChange={(e) => setNewItemLabel(e.target.value)}
                  />
                  <button type="submit" className="primary" disabled={busy || !newItemLabel.trim()}>
                    添加词条
                  </button>
                </form>

                {selected.items.length === 0 ? (
                  <p className="empty">该字段暂无词条，在上方输入内容并添加。</p>
                ) : (
                  <ul className="dict-items-list">
                    {selected.items.map((item, idx) => (
                      <li key={item.id} className="dict-item-row">
                        <span className="dict-item-idx">{idx + 1}.</span>
                        <input
                          type="text"
                          value={itemDrafts[item.id] ?? item.label}
                          onChange={(e) =>
                            setItemDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))
                          }
                          onBlur={() => void onSaveItemLabel(item)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void onSaveItemLabel(item);
                            }
                          }}
                        />
                        <div className="dict-item-actions">
                          <button
                            type="button"
                            className="ghost"
                            disabled={idx === 0}
                            title="上移"
                            onClick={() => void onMoveItem(idx, -1)}
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            className="ghost"
                            disabled={idx === selected.items.length - 1}
                            title="下移"
                            onClick={() => void onMoveItem(idx, 1)}
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            className="ghost danger-btn"
                            onClick={() => void onDeleteItem(item)}
                          >
                            删除
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          ) : (
            <p className="empty">还没有任何字典字段，请先在左侧新建一个字段。</p>
          )}
        </section>
      </div>
    </div>
  );
}
