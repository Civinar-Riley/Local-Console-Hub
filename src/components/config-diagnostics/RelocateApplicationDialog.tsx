import { useState } from "react";
import { FolderOpen, X } from "lucide-react";
import type { ConfigRelocationForm, ConfigRelocationPreview } from "../../types/config-relocation";
import { commandContainsDirectory } from "../../types/config-relocation";
import { sessionErrorMessage } from "../../types/runtime";
import { useDialogFocus } from "../dialog/useDialogFocus";
import "../dialog/dialog.css";
import "./RelocateApplicationDialog.css";

interface RelocateApplicationDialogProps {
  preview: ConfigRelocationPreview;
  onPickDirectory: (cwd: string) => Promise<string | null>;
  onSubmit: (form: ConfigRelocationForm) => Promise<void>;
  onClose: () => void;
}

export default function RelocateApplicationDialog({
  preview,
  onPickDirectory,
  onSubmit,
  onClose,
}: RelocateApplicationDialogProps) {
  const [cwd, setCwd] = useState("");
  const [command, setCommand] = useState(preview.command);
  const [initialCommand, setInitialCommand] = useState(preview.initialCommand ?? "");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialog = useDialogFocus<HTMLFormElement>("input", () => {
    if (!busy) onClose();
  });
  const oldPathRemains = commandContainsDirectory(`${command}\n${initialCommand}`, preview.cwd);
  const pick = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const selected = await onPickDirectory(cwd);
      if (selected !== null) {
        setCwd(selected);
        setConfirmed(false);
      }
    } catch (reason) {
      setError(sessionErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy || !confirmed || !cwd.trim() || !command.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit({
        originalConfig: preview.originalConfig,
        index: preview.index,
        sessionId: preview.sessionId,
        cwd: cwd.trim(),
        command: command.trim(),
        initialCommand:
          preview.sessionType === "terminal"
            ? initialCommand.trim() || null
            : preview.initialCommand,
        commandConfirmed: confirmed,
      });
    } catch (reason) {
      setError(sessionErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="dialog__backdrop" role="presentation">
      <form
        ref={dialog}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="relocate-title"
        tabIndex={-1}
        onSubmit={(event) => void submit(event)}
      >
        <header className="dialog__head">
          <h2 className="dialog__title" id="relocate-title">
            重新定位目录 · {preview.name}
          </h2>
          <button
            className="dialog__close"
            type="button"
            aria-label="关闭"
            disabled={busy}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </header>
        <p className="dialog__lead">
          修复原条目 {preview.sessionId}。保存后重新加载此项；运行中的变更会保留到停止后生效。
        </p>
        <div className="dialog__body">
          <div className="dialog__field">
            <span className="dialog__label">原工作目录</span>
            <code className="relocate-application__path">{preview.cwd}</code>
          </div>
          <label className="dialog__field">
            <span className="dialog__label">
              新工作目录 <span className="dialog__required">必填</span>
            </span>
            <input
              className="dialog__input"
              value={cwd}
              disabled={busy}
              onChange={(event) => {
                setCwd(event.target.value);
                setConfirmed(false);
              }}
              autoComplete="off"
              required
            />
          </label>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={busy}
            onClick={() => void pick()}
          >
            <FolderOpen size={13} />
            选择目录
          </button>
          <label className="dialog__field">
            <span className="dialog__label">
              {preview.sessionType === "terminal" ? "Shell 启动命令" : "启动命令"}
            </span>
            <textarea
              className="dialog__input"
              rows={3}
              value={command}
              disabled={busy}
              required
              onChange={(event) => {
                setCommand(event.target.value);
                setConfirmed(false);
              }}
            />
          </label>
          {preview.sessionType === "terminal" && (
            <label className="dialog__field">
              <span className="dialog__label">初始命令</span>
              <textarea
                className="dialog__input"
                rows={2}
                value={initialCommand}
                disabled={busy}
                onChange={(event) => {
                  setInitialCommand(event.target.value);
                  setConfirmed(false);
                }}
              />
            </label>
          )}
          <p className="dialog__hint">
            请检查命令中的绝对路径，目录选择不会自动替换命令。日志来源等其他路径可在修复后通过应用编辑调整。
          </p>
          {oldPathRemains && (
            <p className="dialog__field-error" role="status">
              命令中仍包含原工作目录，请确认它仍然可用，或修改后再保存。
            </p>
          )}
          <label className="relocate-application__confirm">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={busy}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            我已检查并确认启动命令中的路径
          </label>
          {error && (
            <p className="dialog__error" role="alert">
              {error}
            </p>
          )}
        </div>
        <footer className="dialog__foot">
          <button className="btn btn--secondary" type="button" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            className="btn btn--primary"
            type="submit"
            disabled={busy || !confirmed || !cwd.trim() || !command.trim()}
          >
            {busy ? "正在处理…" : "保存并重新加载此项"}
          </button>
        </footer>
      </form>
    </div>
  );
}
