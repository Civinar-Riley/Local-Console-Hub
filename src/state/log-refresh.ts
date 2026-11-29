import { RUN_RECORD_UPDATED, SESSION_SAVED, SESSION_STATE_CHANGED } from "../types/runtime";

export const LOG_STATUS_POLL_MS = 5_000;

export interface LogRefreshBackend {
  subscribe(name: string, receive: (payload: unknown) => void): Promise<() => void>;
  watchVisible(receive: (visible: boolean) => void): () => void;
}

/** Follow record/config changes and sample current logging while the window is
 * visible. Output can truncate or fail a log without changing session state. */
export function watchSessionLogRefresh(
  sessionId: string,
  backend: LogRefreshBackend,
  readAll: () => void,
  readStatus: () => Promise<void>,
): () => void {
  let stopped = false;
  let visible = true;
  let readingStatus = false;
  const unlisteners: Array<() => void> = [];

  const sample = () => {
    if (stopped || !visible || readingStatus) return;
    readingStatus = true;
    void Promise.resolve()
      .then(() => {
        if (!stopped && visible) return readStatus();
      })
      .catch(() => {
        // Keep the last confirmed status when a sample cannot reach Core.
      })
      .finally(() => {
        readingStatus = false;
      });
  };

  const stopVisibility = backend.watchVisible((next) => {
    const resumed = !visible && next;
    visible = next;
    if (resumed) sample();
  });
  const timer = setInterval(sample, LOG_STATUS_POLL_MS);
  for (const name of [SESSION_STATE_CHANGED, RUN_RECORD_UPDATED, SESSION_SAVED]) {
    void backend
      .subscribe(name, (payload) => {
        if (
          !stopped &&
          typeof payload === "object" &&
          payload !== null &&
          "sessionId" in payload &&
          payload.sessionId === sessionId
        ) {
          readAll();
        }
      })
      .then((unlisten) => {
        if (stopped) unlisten();
        else unlisteners.push(unlisten);
      })
      .catch(() => {
        // Browser previews have no event channel; their initial read remains.
      });
  }

  return () => {
    stopped = true;
    clearInterval(timer);
    stopVisibility();
    for (const unlisten of unlisteners) unlisten();
  };
}
