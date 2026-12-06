import "./SessionExitNotice.css";

export type SessionRetryNoticeState =
  "disabled" | "waiting" | "starting" | "running" | "cancelled" | "exhausted" | "failed";

export interface SessionExitNoticeProps {
  name: string;
  exitCode: number | null;
  reason: string;
  recentOutput: string;
  attempts: number;
  maxAttempts: number;
  state: SessionRetryNoticeState;
  detail?: string;
  onRestart: () => void;
  onCancel: () => void;
  onDismiss: () => void;
  busy?: boolean;
}

const LABELS: Record<SessionRetryNoticeState, string> = {
  disabled: "未启用自动重试",
  waiting: "等待重试",
  starting: "正在处理启动；如需确认，请完成当前选择",
  running: "已重新启动；后续异常仍使用本轮剩余次数",
  cancelled: "自动重试已取消",
  exhausted: "已用完本轮重试次数，停止自动启动",
  failed: "本轮重试已停止",
};

export function SessionExitNotice({
  name,
  exitCode,
  reason,
  recentOutput,
  attempts,
  maxAttempts,
  state,
  detail,
  onRestart,
  onCancel,
  onDismiss,
  busy = false,
}: SessionExitNoticeProps) {
  const active = state === "waiting" || state === "starting" || state === "running";
  return (
    <section className={`session-exit session-exit--${state}`} aria-label={`${name}的退出提醒`}>
      <header className="session-exit__head">
        <strong title={name}>
          {state === "running" ? "已重新启动" : "异常退出"} · {name}
        </strong>
        <div className="session-exit__actions">
          {active && (
            <button type="button" className="session-exit__button" onClick={onCancel}>
              {state === "waiting" ? "取消重试" : "取消后续重试"}
            </button>
          )}
          <button
            type="button"
            className="session-exit__button"
            disabled={busy || state === "starting" || state === "running"}
            onClick={onRestart}
          >
            重新启动
          </button>
          <button
            type="button"
            className="session-exit__button"
            disabled={active}
            onClick={onDismiss}
            title={active ? "先取消后续重试，再关闭提醒" : "关闭这条退出提醒"}
          >
            关闭提醒
          </button>
        </div>
      </header>
      <p className="session-exit__reason">
        退出码：{exitCode === null ? "未知" : exitCode} · {reason}
      </p>
      <p className="session-exit__status" role="status">
        {LABELS[state]}
        {maxAttempts > 0 ? ` · 已尝试 ${attempts}/${maxAttempts} 次` : ""}
        {detail ? ` · ${detail}` : ""}
      </p>
      <details className="session-exit__output">
        <summary>查看本次运行的最近输出</summary>
        <pre>{recentOutput || "本次运行未取得可显示的输出。"}</pre>
      </details>
    </section>
  );
}
