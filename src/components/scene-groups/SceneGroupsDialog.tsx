import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react";
import type { SceneGroup, SceneRunReadinessPreference } from "../../types/ui-preferences";
import type { SessionView } from "../../state/session-view";
import {
  isSceneRunReadinessPreference,
  MAX_SCENE_READY_TIMEOUT_SECONDS,
  MIN_SCENE_READY_TIMEOUT_SECONDS,
} from "../../state/scene-readiness";
import {
  assignSceneGroup,
  copySceneGroups,
  MAX_SCENE_GROUPS,
  MAX_SCENE_MEMBERS,
  moveSceneGroupMember,
  validateSceneGroupsDraft,
} from "../../state/scene-groups";
import { useDialogFocus } from "../dialog/useDialogFocus";
import "../dialog/dialog.css";
import "./SceneGroupsDialog.css";

export interface SceneGroupsDialogProps {
  groups: SceneGroup[];
  readiness: SceneRunReadinessPreference;
  sessions: SessionView[];
  saving: boolean;
  error: string | null;
  onSave: (
    groups: SceneGroup[],
    readiness: SceneRunReadinessPreference,
  ) => Promise<{ ok: boolean; message?: string }>;
  onClose: () => void;
}

export default function SceneGroupsDialog({
  groups,
  readiness,
  sessions,
  saving,
  error,
  onSave,
  onClose,
}: SceneGroupsDialogProps) {
  const [draft, setDraft] = useState(() => {
    const temporaryIds = new Set(
      sessions.filter((session) => session.config.temporary).map((session) => session.config.id),
    );
    return copySceneGroups(groups).map((group) => ({
      ...group,
      sessionIds: group.sessionIds.filter((id) => !temporaryIds.has(id)),
    }));
  });
  const [readinessDraft, setReadinessDraft] = useState(() => ({ ...readiness }));
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const pending = useRef(false);
  const busy = saving || submitting;
  const dialog = useDialogFocus<HTMLFormElement>("input, button", () => {
    if (!busy && !pending.current) onClose();
  });
  const savedSessions = sessions.filter((session) => !session.config.temporary);
  const byId = new Map(savedSessions.map((session) => [session.config.id, session]));

  const addGroup = () => {
    if (busy || draft.length >= MAX_SCENE_GROUPS) return;
    setDraft((current) => [
      ...current,
      { id: `scene-${crypto.randomUUID()}`, name: "新分组", sessionIds: [] },
    ]);
  };
  const assign = (sessionId: string, groupId: string) => {
    const target = draft.find((group) => group.id === groupId);
    if (
      target &&
      !target.sessionIds.includes(sessionId) &&
      target.sessionIds.length >= MAX_SCENE_MEMBERS
    ) {
      setLocalError("每个分组最多包含 256 个应用。");
      return;
    }
    setLocalError(null);
    setDraft((current) => assignSceneGroup(current, sessionId, groupId));
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || pending.current) return;
    const validation = validateSceneGroupsDraft(draft);
    if (validation) {
      setLocalError(validation);
      return;
    }
    if (!isSceneRunReadinessPreference(readinessDraft)) {
      setLocalError(
        `就绪等待时间必须是 ${MIN_SCENE_READY_TIMEOUT_SECONDS}–${MAX_SCENE_READY_TIMEOUT_SECONDS} 秒。`,
      );
      return;
    }
    pending.current = true;
    setSubmitting(true);
    setLocalError(null);
    try {
      const result = await onSave(
        draft.map((group) => ({
          ...group,
          name: group.name.trim(),
          sessionIds: [...group.sessionIds],
        })),
        { ...readinessDraft },
      );
      if (result.ok) onClose();
      else setLocalError(result.message || "保存失败，请重试。");
    } catch (cause) {
      setLocalError(cause instanceof Error ? cause.message : "保存失败，请重试。");
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="dialog__backdrop" role="presentation">
      <form
        ref={dialog}
        tabIndex={-1}
        className="dialog scene-groups"
        role="dialog"
        aria-modal="true"
        aria-labelledby="scene-groups-title"
        onSubmit={submit}
      >
        <header className="dialog__head">
          <h2 className="dialog__title" id="scene-groups-title">
            场景分组
          </h2>
          <button
            type="button"
            className="dialog__close"
            aria-label="关闭"
            disabled={busy}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </header>
        <p className="dialog__lead">每个应用只归一个组；临时终端不参与分组。</p>
        <div className="dialog__body">
          <fieldset className="scene-groups__fields" disabled={busy}>
            <div className="scene-groups__toolbar">
              <span className="dialog__label">
                分组 <span className="dialog__hint">{draft.length} / 32</span>
              </span>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                aria-label="新建分组"
                disabled={draft.length >= MAX_SCENE_GROUPS}
                onClick={addGroup}
              >
                <Plus size={12} />
                新建分组
              </button>
            </div>
            {draft.length === 0 && <p className="scene-groups__empty">还没有分组。</p>}
            {draft.map((group, groupIndex) => (
              <section
                className="scene-groups__group"
                key={group.id}
                aria-label={`分组 ${groupIndex + 1}`}
              >
                <div className="scene-groups__group-head">
                  <input
                    className="dialog__input"
                    aria-label={`分组名称 ${groupIndex + 1}`}
                    value={group.name}
                    onChange={(event) => {
                      const name = event.target.value;
                      setDraft((current) =>
                        current.map((item) => (item.id === group.id ? { ...item, name } : item)),
                      );
                    }}
                  />
                  <span className="dialog__hint">{group.sessionIds.length} / 256</span>
                  <button
                    type="button"
                    className="scene-groups__icon"
                    aria-label={`删除分组 ${group.name}`}
                    title="删除分组，成员变为未分组"
                    onClick={() =>
                      setDraft((current) => current.filter((item) => item.id !== group.id))
                    }
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
                {group.sessionIds.length === 0 ? (
                  <p className="scene-groups__empty">在下方选择应用加入此组。</p>
                ) : (
                  <ol className="scene-groups__members">
                    {group.sessionIds.map((id, index) => {
                      const name = byId.get(id)?.config.name ?? `${id}（未找到）`;
                      return (
                        <li key={id} className="scene-groups__member">
                          <span className="scene-groups__name" title={name}>
                            {name}
                          </span>
                          <button
                            type="button"
                            className="scene-groups__icon"
                            aria-label={`上移 ${name}`}
                            disabled={index === 0}
                            onClick={() =>
                              setDraft((current) => moveSceneGroupMember(current, group.id, id, -1))
                            }
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            type="button"
                            className="scene-groups__icon"
                            aria-label={`下移 ${name}`}
                            disabled={index === group.sessionIds.length - 1}
                            onClick={() =>
                              setDraft((current) => moveSceneGroupMember(current, group.id, id, 1))
                            }
                          >
                            <ArrowDown size={13} />
                          </button>
                          <button
                            type="button"
                            className="scene-groups__icon"
                            aria-label={`移出分组 ${name}`}
                            onClick={() => assign(id, "")}
                          >
                            <X size={13} />
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </section>
            ))}
            <section className="scene-groups__readiness" aria-labelledby="scene-readiness-title">
              <h3 className="scene-groups__heading" id="scene-readiness-title">
                启动等待
              </h3>
              <label className="scene-groups__readiness-toggle">
                <input
                  type="checkbox"
                  aria-label="启动后等待应用就绪"
                  checked={readinessDraft.enabled}
                  onChange={(event) =>
                    setReadinessDraft((current) => ({
                      ...current,
                      enabled: event.target.checked,
                    }))
                  }
                />
                <span>启动后等待应用就绪，再启动下一个应用</span>
              </label>
              <label className="scene-groups__readiness-timeout">
                <span>最长等待</span>
                <input
                  className="dialog__input"
                  type="number"
                  aria-label="最长等待秒数"
                  min={MIN_SCENE_READY_TIMEOUT_SECONDS}
                  max={MAX_SCENE_READY_TIMEOUT_SECONDS}
                  step={1}
                  value={readinessDraft.timeoutSeconds}
                  aria-describedby="scene-readiness-hint"
                  onChange={(event) => {
                    const value = event.currentTarget.valueAsNumber;
                    setReadinessDraft((current) => ({
                      ...current,
                      timeoutSeconds: Number.isFinite(value) ? Math.trunc(value) : 0,
                    }));
                  }}
                />
                <span>秒</span>
              </label>
              <p className="scene-groups__readiness-hint" id="scene-readiness-hint">
                范围 {MIN_SCENE_READY_TIMEOUT_SECONDS}–{MAX_SCENE_READY_TIMEOUT_SECONDS}{" "}
                秒；未检查、检查失败或超时会取消后续启动。
              </p>
            </section>
            <h3 className="scene-groups__heading">应用归属</h3>
            {savedSessions.length === 0 && (
              <p className="scene-groups__empty">还没有已保存的应用。</p>
            )}
            {savedSessions.map(({ config }) => (
              <label className="scene-groups__assignment" key={config.id}>
                <span className="scene-groups__name" title={config.name}>
                  {config.name}
                </span>
                <select
                  className="dialog__input"
                  aria-label={`${config.name} 的分组`}
                  value={draft.find((group) => group.sessionIds.includes(config.id))?.id ?? ""}
                  onChange={(event) => assign(config.id, event.target.value)}
                >
                  <option value="">未分组</option>
                  {draft.map((group) => (
                    <option
                      key={group.id}
                      value={group.id}
                      disabled={
                        group.sessionIds.length >= MAX_SCENE_MEMBERS &&
                        !group.sessionIds.includes(config.id)
                      }
                    >
                      {group.name.trim() || "未命名分组"}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </fieldset>
          {(localError || error) && (
            <p className="dialog__error" role="alert">
              {localError || error}
            </p>
          )}
        </div>
        <footer className="dialog__foot">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button type="submit" className="btn btn--primary btn--sm" disabled={busy}>
            {busy ? "正在保存…" : "保存分组"}
          </button>
        </footer>
      </form>
    </div>
  );
}
