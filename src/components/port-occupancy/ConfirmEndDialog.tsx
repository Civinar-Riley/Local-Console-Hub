import { useDialogFocus } from "../dialog/useDialogFocus";
import type { EndTarget } from "../../types/confirm-end";
import "../dialog/dialog.css";

export interface ConfirmEndDialogProps {
  target: EndTarget;
  busy: boolean;
  message: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * The explicit confirm (#110).
 *
 * Cancel leaves the process running and does not change session state.
 * Confirm is the only control that asks to end this pid.
 */
export default function ConfirmEndDialog({
  target,
  busy,
  message,
  onCancel,
  onConfirm,
}: ConfirmEndDialogProps) {
  const dialog = useDialogFocus<HTMLDivElement>(".dialog__foot button", () => {
    if (!busy) onCancel();
  });

  return (
    <div className="dialog__backdrop" role="presentation">
      <div
        className="dialog"
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-end-title"
        aria-describedby="confirm-end-description"
        tabIndex={-1}
      >
        <header className="dialog__head">
          <h2 className="dialog__title" id="confirm-end-title">
            确认结束这个进程
          </h2>
        </header>
        <p className="dialog__lead" id="confirm-end-description">
          将结束 PID {target.pid}（创建时间 {target.createdAt}）以及它此刻仍是同一进程的子进程。
          取消则这个进程继续运行，会话状态不变。不会按端口或进程名结束，也不会停止其他受管会话，也不会把外部程序收成当前会话。
        </p>
        {message && <p className="dialog__lead">{message}</p>}
        <footer className="dialog__foot">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={busy}
            onClick={onConfirm}
          >
            确认结束
          </button>
        </footer>
      </div>
    </div>
  );
}
