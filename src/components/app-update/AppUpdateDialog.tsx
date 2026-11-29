import { useEffect, useRef } from "react";
import type { AppUpdate } from "../../app/useAppUpdate";
import "../dialog/dialog.css";
import "./AppUpdateDialog.css";

export interface AppUpdateDialogProps {
  currentVersion: string | null;
  connected: boolean;
  update: AppUpdate;
  onClose: () => void;
}

export default function AppUpdateDialog({
  currentVersion,
  connected,
  update,
  onClose,
}: AppUpdateDialogProps) {
  const dialog = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const { phase, release, progress, error } = update;
  const installing = phase === "installing";
  const busy = phase === "checking" || phase === "downloading" || installing;
  const percent =
    progress.total !== null && progress.total > 0
      ? Math.min(100, Math.floor((progress.downloaded / progress.total) * 100))
      : undefined;

  useEffect(() => {
    const previous = document.activeElement;
    close.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  return (
    <div className="dialog__backdrop" role="presentation">
      <div
        className="dialog app-update"
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="app-update-title"
        aria-describedby="app-update-description"
        aria-busy={busy}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !installing) onClose();
          if (event.key !== "Tab") return;
          const buttons = dialog.current?.querySelectorAll<HTMLButtonElement>(
            "button:not(:disabled), a[href]",
          );
          if (!buttons?.length) {
            event.preventDefault();
            return;
          }
          const first = buttons[0];
          const last = buttons[buttons.length - 1];
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }}
      >
        <header className="dialog__head">
          <h2 className="dialog__title" id="app-update-title">
            应用更新
          </h2>
        </header>
        <p className="dialog__lead" id="app-update-description">
          Local Console Hub · 当前版本 {currentVersion === null ? "未知" : `v${currentVersion}`}
        </p>
        <div className="dialog__body app-update__body">
          {!connected && <p>应用内更新需要在桌面版 Hub 中使用。</p>}
          <p role="status" aria-live="polite">
            {phase === "idle" && "检查是否有可用的新版本。"}
            {phase === "checking" && "正在检查更新…"}
            {phase === "current" && "当前已是最新版本。"}
            {phase === "available" && `发现新版本 v${release?.version}，可下载更新。`}
            {phase === "downloading" &&
              `正在下载更新${percent === undefined ? "" : ` · ${percent}%`}…`}
            {phase === "downloaded" && "更新已下载并通过签名验证，可以安装。"}
            {phase === "installing" && "正在停止受管会话并启动安装程序…"}
          </p>
          {phase === "downloading" && (
            <div>
              <progress
                className="app-update__progress"
                aria-label="更新下载进度"
                max={100}
                value={percent}
              />
              <p className="app-update__downloaded">
                {(progress.downloaded / 1024 / 1024).toFixed(1)} MB
                {progress.total !== null && ` / ${(progress.total / 1024 / 1024).toFixed(1)} MB`}·
                关闭此窗口后会继续下载
              </p>
            </div>
          )}
          {release?.notes && (
            <section className="app-update__notes" aria-label="更新说明">
              <h3>更新说明</h3>
              <p>{release.notes}</p>
            </section>
          )}
          {(phase === "downloaded" || installing) && (
            <p className="app-update__impact">
              安装会停止由 Hub 负责停止的服务和终端，然后退出 Hub 并启动安装程序。
              请先保存终端中的工作；独立窗口应用和仅关联的实例按原有退出规则保留。
              已保存的启动配置和日志会保留，临时终端及其运行状态不会恢复。
            </p>
          )}
          {error !== null && (
            <p className="dialog__error" role="alert">
              {error}
            </p>
          )}
        </div>
        <footer className="dialog__foot">
          <button
            ref={close}
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={installing}
            onClick={onClose}
          >
            {phase === "downloaded" ? "稍后安装" : "关闭"}
          </button>
          {(phase === "idle" || phase === "current" || phase === "checking") && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={!connected || busy}
              onClick={() => void update.check()}
            >
              {phase === "checking" ? "正在检查…" : "检查更新"}
            </button>
          )}
          {(phase === "available" || phase === "downloading") && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={!connected || busy}
              onClick={() => void update.download()}
            >
              {phase === "downloading" ? "正在下载…" : "下载更新"}
            </button>
          )}
          {(phase === "downloaded" || installing) && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={!connected || busy}
              onClick={() => void update.install()}
            >
              {installing ? "正在安装…" : "停止会话并安装更新"}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
