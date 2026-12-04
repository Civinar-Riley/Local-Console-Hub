import {
  AppWindow,
  ExternalLink,
  FolderOpen,
  Pencil,
  Trash2,
  X,
  Play,
  RotateCw,
  Square,
} from "lucide-react";
import type { SessionConfigDto } from "../../types/config";
import type { SessionRuntimeDto } from "../../types/runtime";
import type { SessionAction } from "../../state/actions";
import type { SessionLifecycleAction } from "../../state/session-requests";
import {
  availableActions,
  headerCallout,
  metadataPairs,
  serviceStatusDetails,
  sessionStatusBadge,
  typeLabel,
} from "../../state/derivations";
import "./SessionHeader.css";

export interface SessionHeaderProps {
  config: SessionConfigDto;
  runtime: SessionRuntimeDto;
  busy: boolean;
  ready: boolean;
  now: Date;
  /** What the control was asked for; the caller decides what it means. */
  onAction: (action: SessionAction) => void;
  closing: boolean;
  pendingAction: SessionLifecycleAction | null;
  onOpenHighlightRules?: () => void;
}

/** Selected-session header: identity, state, close impact, metadata, actions. */
export default function SessionHeader({
  config,
  runtime,
  busy,
  ready,
  now,
  onAction,
  closing,
  pendingAction,
  onOpenHighlightRules,
}: SessionHeaderProps) {
  const actions = availableActions(config, runtime);
  const callout = headerCallout(config, runtime);
  const metadata = metadataPairs(config, runtime, now);
  const serviceStatus = serviceStatusDetails(config, runtime, now);
  const badge = sessionStatusBadge(runtime, busy, ready);
  const tone = badge.tone;
  const launch = serviceStatus?.launch;
  const lifecycleFeedback =
    pendingAction === "start"
      ? "正在启动…"
      : pendingAction === "stop"
        ? "正在停止…"
        : pendingAction === "force-stop"
          ? "正在强制停止…"
          : undefined;
  return (
    <header className="session-header">
      <div className="session-header__top">
        <div className="session-header__identity">
          <div className="session-header__title-row">
            <h1 className="session-header__name">{config.name}</h1>
            <span className="badge badge--outline">{typeLabel(config.sessionType)}</span>
            <span className={`badge badge--${tone}`}>
              <span className={`pip pip--${tone} badge__pip`} aria-hidden="true" />
              {badge.label}
            </span>
          </div>
          <p className="session-header__purpose">{config.purpose}</p>
        </div>
        <div className="session-header__actions">
          {/* The primary control of a run the Hub owns is 启动/停止. For a
              standalone application it is neither: stopping is not the Hub's
              to do (#66), so the control that remains is the one that works —
              opening the application, which is also what brings its own window
              forward when it is already running. */}
          {actions.start ? (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={closing || pendingAction !== null || actions.stopDisabled}
              onClick={() => onAction("start")}
            >
              <Play size={14} />
              {lifecycleFeedback ?? "启动"}
            </button>
          ) : actions.stop ? (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={closing || pendingAction !== null || actions.stopDisabled}
              onClick={() => onAction("stop")}
            >
              <Square size={14} />
              {lifecycleFeedback ??
                (launch
                  ? runtime.launch?.serviceState === "confirmed"
                    ? "停止服务"
                    : "停止本次运行"
                  : "停止")}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={
                closing ||
                pendingAction !== null ||
                actions.stopDisabled ||
                (actions.managed && !actions.associated)
              }
              title={
                actions.managed && !actions.associated
                  ? "服务状态尚未确认，需先结束本次运行"
                  : "唤起应用的窗口"
              }
              onClick={() => onAction("start")}
            >
              <AppWindow size={14} />
              {pendingAction === "start"
                ? "正在打开…"
                : pendingAction === "stop"
                  ? "正在停止…"
                  : actions.managed && !actions.associated
                    ? "等待确认"
                    : "打开"}
            </button>
          )}
          {launch && runtime.status === "error" && actions.forceStop && (
            <button
              type="button"
              className="btn btn--ghost btn--sm session-header__force-stop"
              disabled={closing || pendingAction !== null}
              title="强制停止本次拥有的进程组与已确认的服务，不结束未确认进程"
              onClick={() => onAction("force-stop")}
            >
              <Square size={14} />
              {pendingAction === "force-stop" ? "正在强制停止…" : "强制停止"}
            </button>
          )}
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={closing || pendingAction !== null || !actions.restart}
            title={
              actions.associated
                ? "这个实例是在 Hub 之外启动的；Hub 没有启动它，也不会重启或结束它"
                : actions.managed
                  ? actions.restart
                    ? undefined
                    : launch
                      ? "服务状态尚未确认或旧运行尚未结束；请先停止本次运行"
                      : "需等待上一次运行结束"
                  : "此应用由自己管理生命周期；在配置中启用 Hub 生命周期管理后可从这里重启"
            }
            onClick={() => onAction("restart")}
          >
            <RotateCw size={14} />
            {pendingAction === "restart" ? "正在重启…" : "重启"}
          </button>
          {actions.openUrl !== undefined && (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              title={actions.openUrl}
              onClick={() => onAction("open-url")}
            >
              <ExternalLink size={14} />
              打开网页
            </button>
          )}
          {actions.directory && (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              title={config.cwd}
              onClick={() => onAction("open-directory")}
            >
              <FolderOpen size={14} />
              目录
            </button>
          )}
          {onOpenHighlightRules && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={onOpenHighlightRules}>
              此应用高亮规则
            </button>
          )}
          {actions.edit && (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={closing || pendingAction !== null}
              title="编辑这个应用的启动配置"
              onClick={() => onAction("edit-application")}
            >
              <Pencil size={14} />
              编辑
            </button>
          )}
          <button
            type="button"
            className="btn btn--ghost btn--sm session-header__remove"
            disabled={
              closing ||
              pendingAction !== null ||
              actions.stopDisabled ||
              runtime.status === "starting"
            }
            title={
              config.temporary
                ? "结束这个临时终端并从列表移除"
                : "移除已保存的启动配置，不删除应用文件"
            }
            onClick={() => onAction(config.temporary ? "remove-session" : "remove-application")}
          >
            {config.temporary ? <X size={14} /> : <Trash2 size={14} />}
            {config.temporary ? (closing ? "正在关闭…" : "关闭") : "移除"}
          </button>
        </div>
      </div>

      {callout && (
        <div className={`callout callout--${callout.kind}`} role="note">
          <p className="callout__title">{callout.title}</p>
          <p className="callout__text">{callout.text}</p>
          {callout.note && <p className="callout__note">{callout.note}</p>}
        </div>
      )}

      {serviceStatus && (
        <dl className="session-header__health" aria-label="进程与健康检查">
          {launch && (
            <div>
              <dt>启动器</dt>
              <dd>{launch.entry}</dd>
            </div>
          )}
          <div>
            <dt>{launch ? "实际服务" : "进程"}</dt>
            <dd>{serviceStatus.process}</dd>
          </div>
          {launch && (
            <>
              <div>
                <dt>归属</dt>
                <dd>{launch.ownership}</dd>
              </div>
              <div className="session-header__service-members">
                <dt>成员</dt>
                <dd>
                  {launch.members.length === 0
                    ? "无已确认成员"
                    : launch.members.map((member) => (
                        <span
                          key={`${member.pid}:${member.createdAt}`}
                          className="session-header__service-member"
                          title={`${member.program} · 创建时间 ${member.createdAt} · ${member.ownership}`}
                        >
                          PID {member.pid} · {member.program.split(/[\\/]/).pop()} ·{" "}
                          {member.ownership}
                        </span>
                      ))}
                </dd>
              </div>
            </>
          )}
          <div>
            <dt>端口</dt>
            <dd>{serviceStatus.tcp}</dd>
          </div>
          <div>
            <dt>HTTP</dt>
            <dd>{serviceStatus.http}</dd>
          </div>
          {serviceStatus.wait !== undefined && (
            <div>
              <dt>{runtime.launch?.serviceState === "waiting" ? "启动等待" : "启动后"}</dt>
              <dd>{serviceStatus.wait}</dd>
            </div>
          )}
          <div className="session-header__health-reason">
            <dt>当前情况</dt>
            <dd>{serviceStatus.reason}</dd>
          </div>
        </dl>
      )}

      <dl className="session-header__meta">
        {metadata.map((pair) => (
          <div key={pair.label} className="session-header__meta-pair">
            <dt>{pair.label}</dt>
            <dd title={pair.value}>{pair.value}</dd>
          </div>
        ))}
      </dl>
    </header>
  );
}
