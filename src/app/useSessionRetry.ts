import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import {
  createSessionRetryController,
  type SessionRetryNotice,
  type SessionRetryOptions,
  type SessionRetryPolicy,
} from "../state/session-retry";
import type { SessionRuntimeDto } from "../types/runtime";

export function useSessionRetry(options: SessionRetryOptions) {
  const [controller] = useState(() => createSessionRetryController(options));
  useLayoutEffect(() => controller.updateOptions(options), [controller, options]);
  const notices = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );
  useEffect(() => () => controller.cancelAll("窗口已关闭，本轮自动重试已取消"), [controller]);
  return {
    notices: notices as ReadonlyMap<string, SessionRetryNotice>,
    observe: (sessionId: string, runtime: SessionRuntimeDto, policy: SessionRetryPolicy | null) =>
      controller.observe(sessionId, runtime, policy),
    cancel: (sessionId: string, reason?: string) => controller.cancel(sessionId, reason),
    cancelAll: (reason?: string) => controller.cancelAll(reason),
    reconnect: controller.reconnect,
    validate: controller.validate,
    clear: controller.clear,
  };
}
