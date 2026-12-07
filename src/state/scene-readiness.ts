import type { SceneRunReadinessPreference } from "../types/ui-preferences";
import type { SceneReadiness } from "../types/scene-run";
import { isPresent } from "../types/runtime";
import { isReady } from "./derivations";
import type { SessionView } from "./session-view";

export const DEFAULT_SCENE_RUN_READINESS: SceneRunReadinessPreference = {
  enabled: false,
  timeoutSeconds: 120,
};

export const MIN_SCENE_READY_TIMEOUT_SECONDS = 5;
export const MAX_SCENE_READY_TIMEOUT_SECONDS = 300;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSceneRunReadinessPreference(
  value: unknown,
): value is SceneRunReadinessPreference {
  return (
    record(value) &&
    typeof value.enabled === "boolean" &&
    typeof value.timeoutSeconds === "number" &&
    Number.isInteger(value.timeoutSeconds) &&
    value.timeoutSeconds >= MIN_SCENE_READY_TIMEOUT_SECONDS &&
    value.timeoutSeconds <= MAX_SCENE_READY_TIMEOUT_SECONDS
  );
}

/** Readiness comes only from this session's lifecycle and existing health facts. */
export function sceneReadiness(
  session: SessionView | undefined,
  expectedRunId?: string,
): SceneReadiness {
  if (session === undefined) return { status: "failed", message: "会话已不存在，无法确认就绪" };

  const { config, runtime } = session;
  const launch = runtime.launch;

  if (expectedRunId !== undefined && runtime.runId !== expectedRunId) {
    return { status: "waiting", message: "等待本次启动状态更新" };
  }

  if (config.sessionType === "terminal") {
    if (["stopped", "exited", "error", "stopping"].includes(runtime.status)) {
      return { status: "failed", message: `终端状态为${runtime.status}，未能就绪` };
    }
    return isReady(runtime) ? { status: "ready" } : { status: "waiting", message: "等待终端接入" };
  }

  if (
    config.sessionType !== "service" ||
    config.display !== "internal" ||
    config.lifecycle !== "managed" ||
    runtime.external ||
    config.port === undefined
  ) {
    return { status: "unavailable", message: "此应用没有可用的健康检查，无法等待就绪" };
  }

  // The launcher is only an entry point. Its normal exit is not the service's
  // exit; only the service tracker can establish that the actual service ended.
  if (launch?.serviceState === "exited") {
    return { status: "failed", message: "实际服务已退出，未能就绪" };
  }
  if (["stopped", "exited", "error", "stopping"].includes(runtime.status)) {
    return { status: "failed", message: `应用状态为${runtime.status}，未能就绪` };
  }
  if (!launch && runtime.status !== "starting" && runtime.status !== "running") {
    return { status: "failed", message: "应用运行状态未知，未能确认就绪" };
  }

  if (launch && launch.serviceState !== "confirmed") {
    return {
      status: "waiting",
      message:
        launch.serviceState === "unconfirmed" ? "启动器尚未确认实际服务" : "等待实际服务得到确认",
    };
  }

  const health = runtime.health;
  if (!isPresent(health)) return { status: "waiting", message: "等待首次健康检查" };
  if (!health.processAlive) {
    return { status: "failed", message: "健康检查确认应用进程已退出" };
  }
  if (!health.portOpen) return { status: "waiting", message: "等待端口开始监听" };

  if (config.url !== undefined) {
    if (!isPresent(health.http)) {
      return { status: "waiting", message: "端口已监听，等待 HTTP 检查" };
    }
    if (!health.http.ok) {
      return { status: "waiting", message: "端口已监听，等待 HTTP 检查成功" };
    }
  }

  if (!launch && runtime.status !== "running") {
    return { status: "waiting", message: "端口可达，等待服务运行确认" };
  }
  return { status: "ready" };
}
