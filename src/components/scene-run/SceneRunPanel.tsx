import type { SceneItemStatus, SceneRun } from "../../types/scene-run";
import "./SceneRunPanel.css";

export interface SceneRunPanelProps {
  run: SceneRun;
  onCancel: () => void;
  onClose: () => void;
}

const LABELS: Record<SceneItemStatus, string> = {
  pending: "等待中",
  running: "处理中",
  waiting: "等待就绪",
  success: "成功",
  skipped: "已跳过",
  failed: "失败",
  cancelled: "已取消",
};

/** Command results live below the workspace; confirmations keep their own focus. */
export default function SceneRunPanel({ run, onCancel, onClose }: SceneRunPanelProps) {
  const completed = run.items.filter(
    (item) => item.status !== "pending" && item.status !== "running" && item.status !== "waiting",
  ).length;
  const failed = run.items.filter((item) => item.status === "failed").length;
  const summary = run.running
    ? run.cancelRequested
      ? "正在结束当前项，后续不再执行"
      : "正在执行"
    : run.cancelRequested
      ? "已结束 · 后续操作已取消"
      : "已完成";

  return (
    <section className="scene-run" aria-label="场景操作进度">
      <header className="scene-run__head">
        <div className="scene-run__heading">
          <strong title={run.groupName}>{run.groupName}</strong>
          <span>{run.action === "start" ? "顺序启动" : "倒序停止"}</span>
        </div>
        {run.running ? (
          <button
            type="button"
            className="scene-run__button"
            disabled={run.cancelRequested}
            onClick={onCancel}
          >
            {run.cancelRequested ? "已请求取消后续" : "取消后续"}
          </button>
        ) : (
          <button type="button" className="scene-run__button" onClick={onClose}>
            关闭结果
          </button>
        )}
      </header>
      <p className="scene-run__summary" role="status">
        {summary} · {completed}/{run.items.length}
        {failed > 0 ? ` · ${failed} 项失败` : ""}
      </p>
      {run.running && (
        <p className="scene-run__hint">
          {run.waitForReady
            ? "启动成功后正在等待就绪；未检查、检查失败或超时会取消后续启动。"
            : "普通失败会继续下一项；取消确认会结束后续。已提交的命令会等待实际结果。"}
        </p>
      )}
      {run.items.length === 0 ? (
        <p className="scene-run__hint">此组还没有应用。</p>
      ) : (
        <ol className="scene-run__items">
          {run.items.map((item) => (
            <li className="scene-run__item" key={item.sessionId}>
              <span className="scene-run__name" title={item.name}>
                {item.name}
              </span>
              <span className={`scene-run__status scene-run__status--${item.status}`}>
                {LABELS[item.status]}
              </span>
              {item.message && <span className="scene-run__message">{item.message}</span>}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
