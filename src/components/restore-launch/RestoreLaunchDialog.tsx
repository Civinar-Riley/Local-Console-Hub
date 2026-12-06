import { useState } from "react";
import { X } from "lucide-react";
import { useDialogFocus } from "../dialog/useDialogFocus";
import "../dialog/dialog.css";
import "./RestoreLaunchDialog.css";

export interface RestoreLaunchCandidate {
  id: string;
  name: string;
  available: boolean;
  running: boolean;
}

/** Only stable IDs for entries in the current saved configuration can be confirmed. */
export function availableRestoreLaunchIds(
  candidates: readonly RestoreLaunchCandidate[],
  ids: readonly string[],
): string[] {
  return ids.filter((id) =>
    candidates.some((candidate) => candidate.id === id && candidate.available),
  );
}

export default function RestoreLaunchDialog({
  candidates,
  initialSelectedIds,
  onConfirm,
  onClose,
}: {
  candidates: readonly RestoreLaunchCandidate[];
  initialSelectedIds: readonly string[];
  onConfirm: (sessionIds: string[]) => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(
    () => new Set(availableRestoreLaunchIds(candidates, initialSelectedIds)),
  );
  const dialog = useDialogFocus<HTMLDivElement>("button, input", onClose);
  const available = candidates.filter((candidate) => candidate.available);
  return (
    <div className="dialog__backdrop" role="presentation">
      <div
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="restore-launch-title"
        className="dialog"
      >
        <header className="dialog__head">
          <h2 id="restore-launch-title" className="dialog__title">
            恢复上次启动项
          </h2>
          <button
            type="button"
            className="dialog__close"
            aria-label="关闭恢复窗口"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </header>
        <p className="dialog__lead">
          选择本次要启动或复用的已保存会话。不会重放终端输入，也不会重建临时终端。
        </p>
        <div className="dialog__body">
          {candidates.length === 0 ? (
            <p className="dialog__hint">还没有可恢复的已保存启动项。</p>
          ) : (
            <ul className="restore-launch__list" aria-label="恢复启动项列表">
              {candidates.map((candidate) => {
                const isSelected = candidate.available && selected.has(candidate.id);
                return (
                  <li key={candidate.id} className="restore-launch__item">
                    <label className="restore-launch__check">
                      <input
                        type="checkbox"
                        value={candidate.id}
                        checked={isSelected}
                        disabled={!candidate.available}
                        onChange={(event) => {
                          setSelected((current) => {
                            const next = new Set(current);
                            if (event.target.checked) next.add(candidate.id);
                            else next.delete(candidate.id);
                            return next;
                          });
                        }}
                      />
                      <span>
                        <strong>{candidate.name}</strong> <code>{candidate.id}</code>
                        {!candidate.available
                          ? " · 目前不可用"
                          : candidate.running
                            ? " · 已运行，将复用"
                            : " · 可启动"}
                      </span>
                    </label>
                    {!candidate.available && (
                      <p className="dialog__hint">
                        目前不可用：会话未出现在当前配置中，不能据此判断它已被删除。
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {available.length > 0 && (
            <p className="dialog__hint">
              已选择 {selected.size} 项。逐项执行，端口或外部实例确认仍按原流程处理。
            </p>
          )}
        </div>
        <footer className="dialog__foot">
          <span className="dialog__hint">只保存稳定会话 ID。</span>
          <button type="button" className="btn btn--secondary btn--sm" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={selected.size === 0}
            onClick={() => onConfirm(availableRestoreLaunchIds(candidates, [...selected]))}
          >
            恢复选中
          </button>
        </footer>
      </div>
    </div>
  );
}
