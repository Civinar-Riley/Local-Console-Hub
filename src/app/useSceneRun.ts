import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { SessionView } from "../state/session-view";
import { sessionErrorMessage } from "../types/runtime";
import type {
  SceneAction,
  SceneItemOutcome,
  SceneRun,
  SceneRunItem,
  SceneRunTarget,
} from "../types/scene-run";

export interface SceneRunOptions {
  getSession(sessionId: string): SessionView | undefined;
  execute(sessionId: string, action: SceneAction): Promise<SceneItemOutcome>;
}

/** Serial command orchestration; eligibility and confirmations belong to App's executor. */
export function createSceneRunController(options: SceneRunOptions) {
  let snapshot: SceneRun | null = null;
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
  };
  const start = async (target: SceneRunTarget, action: SceneAction): Promise<SceneRun | null> => {
    if (snapshot?.running) return null;
    const ids = [...new Set(target.sessionIds)];
    if (action === "stop") ids.reverse();
    publish({
      groupId: target.groupId,
      groupName: target.groupName,
      action,
      items: ids.map((sessionId) => ({ sessionId, name: sessionId, status: "pending" })),
      running: true,
      cancelRequested: false,
    });
    for (let index = 0; index < ids.length; index++) {
      if (snapshot!.cancelRequested) {
        updateItem(index, { status: "cancelled", message: "已取消后续操作" });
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
