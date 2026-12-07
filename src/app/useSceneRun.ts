import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { SessionView } from "../state/session-view";
import {
  DEFAULT_SCENE_RUN_READINESS,
  MAX_SCENE_READY_TIMEOUT_SECONDS,
  MIN_SCENE_READY_TIMEOUT_SECONDS,
} from "../state/scene-readiness";
import { sessionErrorMessage } from "../types/runtime";
import type {
  SceneAction,
  SceneItemOutcome,
  SceneReadiness,
  SceneRun,
  SceneRunItem,
  SceneRunStartOptions,
  SceneRunTarget,
} from "../types/scene-run";

const READINESS_POLL_MS = 500;

export interface SceneRunOptions {
  getSession(sessionId: string): SessionView | undefined;
  execute(sessionId: string, action: SceneAction): Promise<SceneItemOutcome>;
  checkReadiness?(sessionId: string, runId?: string): SceneReadiness;
}

/** Serial command orchestration; eligibility and confirmations belong to App's executor. */
export function createSceneRunController(options: SceneRunOptions) {
  let snapshot: SceneRun | null = null;
  let cancelReadinessWait: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: SceneRun | null) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const updateItem = (index: number, change: Partial<SceneRunItem>) => {
    if (!snapshot) return;
    publish({
      ...snapshot,
      items: snapshot.items.map((item, i) => (i === index ? { ...item, ...change } : item)),
    });
  };
  const cancel = () => {
    if (snapshot?.running && !snapshot.cancelRequested)
      publish({ ...snapshot, cancelRequested: true });
    cancelReadinessWait?.();
  };
  const waitUntilReady = async (
    sessionId: string,
    index: number,
    timeoutSeconds: number,
    runId?: string,
  ): Promise<{ outcome: SceneItemOutcome; stoppedSequence: boolean }> => {
    const timeoutMs = timeoutSeconds * 1000;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (snapshot?.cancelRequested) {
        return {
          outcome: {
            status: "cancelled",
            message: "就绪等待已取消；已提交的启动不会被撤销，应用可能仍在运行",
          },
          stoppedSequence: false,
        };
      }

      let readiness: SceneReadiness;
      try {
        readiness = options.checkReadiness?.(sessionId, runId) ?? {
          status: "unavailable",
          message: "没有可用的健康检查，无法确认就绪",
        };
      } catch (cause) {
        readiness = {
          status: "failed",
          message: sessionErrorMessage(cause),
        };
      }
      if (readiness.status === "ready") {
        return { outcome: { status: "success", message: "应用已就绪" }, stoppedSequence: false };
      }
      if (readiness.status === "failed" || readiness.status === "unavailable") {
        return {
          outcome: { status: "failed", message: readiness.message },
          stoppedSequence: true,
        };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const reason = readiness.message ? `；${readiness.message}` : "";
        return {
          outcome: {
            status: "failed",
            message: `等待就绪超时（${timeoutSeconds} 秒）${reason}`,
          },
          stoppedSequence: true,
        };
      }
      updateItem(index, {
        status: "waiting",
        message: `${readiness.message ?? "等待应用就绪"} · 最多等待 ${Math.ceil(remaining / 1000)} 秒`,
      });

      const elapsed = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(
          () => {
            if (cancelReadinessWait === cancelWait) cancelReadinessWait = null;
            resolve(true);
          },
          Math.min(READINESS_POLL_MS, remaining),
        );
        const cancelWait = () => {
          clearTimeout(timer);
          if (cancelReadinessWait === cancelWait) cancelReadinessWait = null;
          resolve(false);
        };
        cancelReadinessWait = cancelWait;
      });
      if (!elapsed) {
        return {
          outcome: {
            status: "cancelled",
            message: "就绪等待已取消；已提交的启动不会被撤销，应用可能仍在运行",
          },
          stoppedSequence: false,
        };
      }
    }
  };

  const start = async (
    target: SceneRunTarget,
    action: SceneAction,
    startOptions: SceneRunStartOptions = {},
  ): Promise<SceneRun | null> => {
    if (snapshot?.running) return null;
    const ids = [...new Set(target.sessionIds)];
    if (action === "stop") ids.reverse();
    const waitForReady = action === "start" && startOptions.waitForReady === true;
    const requestedTimeout = startOptions.timeoutSeconds;
    const timeoutSeconds =
      Number.isInteger(requestedTimeout) &&
      requestedTimeout! >= MIN_SCENE_READY_TIMEOUT_SECONDS &&
      requestedTimeout! <= MAX_SCENE_READY_TIMEOUT_SECONDS
        ? requestedTimeout!
        : DEFAULT_SCENE_RUN_READINESS.timeoutSeconds;
    publish({
      groupId: target.groupId,
      groupName: target.groupName,
      action,
      items: ids.map((sessionId) => ({ sessionId, name: sessionId, status: "pending" })),
      running: true,
      cancelRequested: false,
      waitForReady,
      ...(waitForReady ? { timeoutSeconds } : {}),
    });
    let sequenceStopReason: string | null = null;
    for (let index = 0; index < ids.length; index++) {
      if (snapshot!.cancelRequested) {
        updateItem(index, { status: "cancelled", message: "已取消后续操作" });
        continue;
      }
      if (sequenceStopReason !== null) {
        updateItem(index, { status: "cancelled", message: sequenceStopReason });
        continue;
      }
      const sessionId = ids[index];
      let outcome: SceneItemOutcome;
      try {
        const session = options.getSession(sessionId);
        if (!session) {
          updateItem(index, { status: "skipped", message: "会话已不存在" });
          continue;
        }
        updateItem(index, { name: session.config.name, status: "running" });
        outcome = await options.execute(sessionId, action);
      } catch (cause) {
        outcome = { status: "failed", message: sessionErrorMessage(cause) };
      }
      // A submitted command has a real result. Cancellation stops later work,
      // but must not start a new readiness wait after that answer has arrived.
      if (
        action === "start" &&
        waitForReady &&
        (outcome.status === "success" ||
          (outcome.status === "skipped" && outcome.alreadyRunning === true)) &&
        !snapshot!.cancelRequested
      ) {
        const readiness = await waitUntilReady(sessionId, index, timeoutSeconds, outcome.runId);
        outcome = readiness.outcome;
        if (readiness.stoppedSequence) {
          sequenceStopReason = `因「${snapshot!.items[index].name}」未就绪，已取消后续启动`;
          publish({ ...snapshot!, sequenceStopReason });
        }
      }
      // A failed start is a sequence failure: later applications must not be
      // started against a dependency that did not come up. Stop keeps its
      // historical best-effort behavior and continues after ordinary failures.
      if (
        action === "start" &&
        waitForReady &&
        outcome.status === "failed" &&
        sequenceStopReason === null
      ) {
        sequenceStopReason = `因「${snapshot!.items[index].name}」启动失败，已取消后续启动`;
        publish({ ...snapshot!, sequenceStopReason });
      }
      // Cancelling cannot undo a submitted command. Keep its actual answer,
      // even if cancel() was requested while it or its confirmation was pending.
      updateItem(index, outcome);
      if (outcome.status === "cancelled") cancel();
    }
    const completed: SceneRun = { ...snapshot!, running: false };
    publish(completed);
    return completed;
  };
  return {
    updateOptions: (next: SceneRunOptions) => {
      options = next;
    },
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    cancel,
    clear: () => {
      if (!snapshot?.running) publish(null);
    },
  };
}

export function useSceneRun(options: SceneRunOptions) {
  const [controller] = useState(() => createSceneRunController(options));
  useLayoutEffect(() => controller.updateOptions(options), [controller, options]);
  const run = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  useEffect(() => () => controller.cancel(), [controller]);
  return { run, start: controller.start, cancel: controller.cancel, clear: controller.clear };
}
