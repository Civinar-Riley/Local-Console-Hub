import { healthReading, isReady, statusLabel } from "./derivations";
import type { SessionView } from "./session-view";
import { formatCpu, formatMemory, resourceTotals, type ResourceView } from "./resources";
import { isPresent } from "../types/runtime";

const UNKNOWN = "未知";

/** A compact, shareable snapshot of facts already present in the UI state. */
export function diagnosticSummary(
  session: SessionView,
  appVersion?: string | null,
  resources?: ResourceView,
): string {
  const { config, runtime } = session;
  const pids = isPresent(runtime.launch)
    ? [
        ...(isPresent(runtime.launch.entryPid) ? [`启动器 ${runtime.launch.entryPid}`] : []),
        ...runtime.launch.members.map((member) => String(member.pid)),
      ]
    : isPresent(runtime.pid)
      ? [String(runtime.pid)]
      : [];
  const runMode = [
    config.sessionType === "terminal" ? "交互终端" : "受管服务",
    config.display === "internal" ? "Hub 内嵌" : "应用独立窗口",
    config.lifecycle === "managed" ? "Hub 管理生命周期" : "应用自行管理生命周期",
    ...(config.sessionType === "service"
      ? [config.launch?.behavior === "launcher" ? "启动器接管服务" : "常驻服务"]
      : []),
  ].join(" / ");
  const health = healthReading(runtime) ?? "未知（尚未检查）";
  const resource = resourceSummary(resources);

  return [
    "Local Console Hub 诊断摘要",
    `应用版本：${appVersion || UNKNOWN}`,
    `应用名称：${config.name || UNKNOWN}`,
    `运行方式：${runMode || UNKNOWN}`,
    `状态：${statusLabel(runtime.status, session.busy ?? false, isReady(runtime))}`,
    `PID：${pids.length > 0 ? pids.join("，") : UNKNOWN}`,
    `端口：${config.port === undefined ? "未配置" : String(config.port)}`,
    `Run ID：${isPresent(runtime.runId) && runtime.runId !== "" ? runtime.runId : UNKNOWN}`,
    `退出码：${isPresent(runtime.exitCode) ? String(runtime.exitCode) : UNKNOWN}`,
    `健康状态：${health}`,
    `最近错误：${isPresent(runtime.lastError) ? "有已知错误" : "无已知错误"}`,
    `资源采样：${resource}`,
  ].join("\n");
}

function resourceSummary(resources?: ResourceView): string {
  if (resources === undefined || resources.phase === "idle") return "摘要未取得资源采样";
  if (resources.phase === "unconfirmed" || resources.checkedAtMs === null) {
    return "本次资源采样未确认";
  }
  if (resources.members.length === 0) return "摘要未取得资源采样";
  const totals = resourceTotals(resources.members);
  const cpu =
    totals?.cpu ??
    (resources.members.length === 1
      ? formatCpu(resources.members[0].cpuPercentHundredths)
      : UNKNOWN);
  const memory =
    totals?.memory ??
    (resources.members.length === 1 ? formatMemory(resources.members[0].memoryBytes) : UNKNOWN);
  const checked = new Date(resources.checkedAtMs);
  const checkedAt = Number.isNaN(checked.getTime()) ? UNKNOWN : checked.toISOString();
  return `${cpu} CPU / ${memory} 内存 · ${checkedAt}`;
}
