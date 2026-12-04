import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  isLiveLogChunk,
  type LiveLogChunk,
  type LiveLogCursor,
  type LiveLogSource,
} from "../types/log-content";
import { sessionErrorMessage } from "../types/runtime";
import { appendLogContent, LOG_READ_BYTES, type LogContentWindow } from "../state/log-content";
import { watchMainWindowVisible } from "./tauriWindowHost";

interface LiveContentState {
  sessionId: string;
  source: LiveLogSource;
  content: LogContentWindow | null;
  connection: LiveLogChunk | null;
  busy: boolean;
  error: string | null;
  resetNotice: boolean;
}

interface Subscription {
  sessionId: string;
  source: LiveLogSource;
  mounted: boolean;
  disposed: boolean;
  inFlight: boolean;
  failed: boolean;
  cursor?: LiveLogCursor;
  viewerRunId?: string;
  viewer?: ViewerLease;
  content: LogContentWindow | null;
  connection: LiveLogChunk | null;
}

interface ViewerLease {
  sessionId: string;
  holders: Set<Subscription>;
  pending?: Promise<void>;
  viewerRunId?: string;
}

// Panels can hand the same backend viewer to each other while an open is
// pending. Serialize open/close per session and release only the last holder.
const viewers = new Map<string, ViewerLease>();

function viewerOperation<T>(viewer: ViewerLease, operation: () => Promise<T>): Promise<T> {
  const result = viewer.pending ? viewer.pending.then(operation) : operation();
  const pending = result.then(
    () => undefined,
    () => undefined,
  );
  viewer.pending = pending;
  void pending.then(() => {
    if (viewer.pending !== pending) return;
    viewer.pending = undefined;
    if (viewer.holders.size === 0 && viewers.get(viewer.sessionId) === viewer) {
      viewers.delete(viewer.sessionId);
    }
  });
  return result;
}

function openViewer(subscription: Subscription) {
  const viewer = subscription.viewer!;
  return viewerOperation(viewer, async () => {
    const value: unknown = await invoke("open_log_viewer", { sessionId: viewer.sessionId });
    if (
      isLiveLogChunk(value) &&
      value.sessionId === viewer.sessionId &&
      value.source === "command"
    ) {
      viewer.viewerRunId = value.viewerRunId;
    }
    return value;
  });
}

function closeViewer(subscription: Subscription) {
  const viewer = subscription.viewer;
  if (!viewer) return;
  viewer.holders.delete(subscription);
  return viewerOperation(viewer, async () => {
    if (viewer.holders.size > 0 || !viewer.viewerRunId) return;
    await invoke("close_log_viewer", {
      sessionId: viewer.sessionId,
      viewerRunId: viewer.viewerRunId,
    });
    viewer.viewerRunId = undefined;
  });
}

export function useLiveLogContent(
  sessionId: string,
  source: LiveLogSource,
  active: boolean,
  onNotice?: (message: string) => void,
) {
  const [reported, setReported] = useState<LiveContentState>({
    sessionId,
    source,
    content: null,
    connection: null,
    busy: true,
    error: null,
    resetNotice: false,
  });
  const state = reported.sessionId === sessionId && reported.source === source ? reported : null;
  const subscription = useRef<Subscription | null>(null);
  const visible = useRef(true);
  const notice = useRef(onNotice);
  useEffect(() => {
    notice.current = onNotice;
  }, [onNotice]);

  const read = useCallback(
    async (restart = false) => {
      const mine = subscription.current;
      if (
        !mine ||
        mine.sessionId !== sessionId ||
        mine.source !== source ||
        !mine.mounted ||
        mine.disposed ||
        mine.inFlight
      )
        return;
      mine.inFlight = true;
      mine.failed = false;
      setReported((previous) =>
        previous.sessionId === sessionId && previous.source === source
          ? { ...previous, busy: true, error: null }
          : {
              sessionId,
              source,
              content: null,
              connection: null,
              busy: true,
              error: null,
              resetNotice: false,
            },
      );
      try {
        const opening = source === "command" && (restart || !mine.viewerRunId);
        const value: unknown = await (opening
          ? openViewer(mine)
          : invoke("read_live_log", {
              sessionId,
              cursor: restart ? null : (mine.cursor ?? null),
              maxBytes: LOG_READ_BYTES,
            }));
        if (!isLiveLogChunk(value) || value.sessionId !== sessionId || value.source !== source) {
          throw new Error("日志内容与当前查看来源不符");
        }
        // A passive read must never acquire a replacement viewer's ownership.
        // Its run may have changed while this panel was inactive or hidden.
        if (!opening && source === "command" && value.viewerRunId !== mine.viewerRunId) {
          if (!mine.disposed && mine.mounted && subscription.current === mine) {
            const connection = {
              ...value,
              state: "closed" as const,
              hasMore: false,
              message: "日志查看运行已变化，已保留原内容；可重新连接日志。",
            };
            mine.connection = connection;
            setReported((previous) => ({ ...previous, connection }));
          }
          return;
        }
        if (opening && value.viewerRunId) mine.viewerRunId = value.viewerRunId;
        // Unmount already queued a release behind any pending open. A late
        // response must not release a viewer now held by a replacement panel.
        if (mine.disposed) return;
        if (!mine.mounted || subscription.current !== mine) return;
        const page = {
          sessionId,
          runId: value.viewerRunId ?? null,
          path: source,
          text: value.text,
          startOffset: value.startOffset,
          nextOffset: value.nextOffset,
          totalBytes: value.totalBytes,
          endOfFile: !value.hasMore,
          reset: value.reset,
        };
        // Missing files and closed viewers may report no new size/identity.
        // Keep both the displayed tail and its continuation until bytes return.
        const disconnected =
          value.text === "" &&
          !value.reset &&
          !value.hasMore &&
          value.state !== "connected" &&
          mine.content !== null;
        const next = disconnected
          ? mine.content
          : appendLogContent(restart ? null : mine.content, page);
        if (!disconnected) mine.cursor = value.cursor;
        mine.content = next;
        mine.connection = value;
        setReported((previous) => ({
          ...previous,
          content: next,
          connection: value,
          resetNotice:
            value.reset || (restart && previous.content !== null) || previous.resetNotice,
        }));
      } catch (cause: unknown) {
        if (mine.disposed || !mine.mounted || subscription.current !== mine) return;
        mine.failed = true;
        setReported((previous) => ({ ...previous, error: sessionErrorMessage(cause) }));
      } finally {
        mine.inFlight = false;
        if (!mine.disposed && mine.mounted && subscription.current === mine) {
          setReported((previous) => ({ ...previous, busy: false }));
        }
      }
    },
    [sessionId, source],
  );

  useEffect(() => {
    let mine = subscription.current;
    if (!mine || mine.sessionId !== sessionId || mine.source !== source || mine.disposed) {
      mine = {
        sessionId,
        source,
        mounted: true,
        disposed: false,
        inFlight: false,
        failed: false,
        content: null,
        connection: null,
      };
      subscription.current = mine;
    }
    mine.mounted = true;
    if (source === "command") {
      const viewer = viewers.get(sessionId) ?? { sessionId, holders: new Set<Subscription>() };
      viewers.set(sessionId, viewer);
      viewer.holders.add(mine);
      mine.viewer = viewer;
    }
    void read();
    return () => {
      mine.mounted = false;
      // React replays mount effects in development. Reuse the same pending open
      // across that replay; a real unmount still closes only this viewer run.
      void Promise.resolve().then(async () => {
        if (mine.mounted) return;
        mine.disposed = true;
        try {
          await closeViewer(mine);
        } catch (cause: unknown) {
          const message = `关闭日志查看失败：${sessionErrorMessage(cause)}`;
          if (notice.current) notice.current(message);
          else console.error(message);
        }
      });
    };
  }, [read, sessionId, source]);

  useEffect(
    () =>
      watchMainWindowVisible((next) => {
        visible.current = next;
      }),
    [],
  );

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      const mine = subscription.current;
      if (!mine || !visible.current || mine.failed) return;
      const connection = mine.connection;
      if (
        !connection ||
        connection.hasMore ||
        connection.state === "waiting" ||
        connection.state === "connected"
      ) {
        void read();
      }
    }, 1500);
    return () => window.clearInterval(timer);
  }, [active, read]);

  return {
    content: state?.content ?? null,
    connection: state?.connection ?? null,
    busy: state?.busy ?? true,
    error: state?.error ?? null,
    resetNotice: state?.resetNotice ?? false,
    loadMore: () => read(),
    reload: () => read(true),
  };
}
