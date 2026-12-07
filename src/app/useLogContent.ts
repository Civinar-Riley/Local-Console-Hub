import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isLogContentDto } from "../types/log-content";
import { isSessionErrorDto } from "../types/runtime";
import { appendLogContent, LOG_READ_BYTES, type LogContentWindow } from "../state/log-content";
import { watchMainWindowVisible } from "./tauriWindowHost";

interface LogContentState {
  sessionId: string;
  runId: string | undefined;
  content: LogContentWindow | null;
  busy: boolean;
  error: string | null;
  resetNotice: boolean;
}

export function useLogContent(sessionId: string, runId: string | undefined, active: boolean) {
  const [reported, setReported] = useState<LogContentState>({
    sessionId,
    runId,
    content: null,
    busy: true,
    error: null,
    resetNotice: false,
  });
  // Derive the selected file's view before its effect starts the new read.
  const state = reported.sessionId === sessionId && reported.runId === runId ? reported : null;
  const current = useRef<LogContentWindow | null>(null);
  const mounted = useRef(false);
  const inFlight = useRef(false);
  const failed = useRef(false);
  const visible = useRef(true);
  const generation = useRef(0);

  const read = useCallback(
    async (restart = false) => {
      if (!mounted.current || inFlight.current) return;
      inFlight.current = true;
      failed.current = false;
      setReported((previous) =>
        previous.sessionId === sessionId && previous.runId === runId
          ? { ...previous, busy: true, error: null }
          : { sessionId, runId, content: null, busy: true, error: null, resetNotice: false },
      );
      const mine = generation.current;
      try {
        const value: unknown = await invoke("read_log_content", {
          sessionId,
          runId: runId ?? null,
          offset: restart ? 0 : (current.current?.page.nextOffset ?? 0),
          maxBytes: LOG_READ_BYTES,
        });
        if (!mounted.current || mine !== generation.current) return;
        if (
          !isLogContentDto(value) ||
          value.sessionId !== sessionId ||
          (runId !== undefined && value.runId !== runId)
        ) {
          throw new Error("日志内容与读取请求不符");
        }
        const next = appendLogContent(restart ? null : current.current, value);
        current.current = next;
        setReported((previous) => ({
          ...previous,
          content: next,
          resetNotice: value.reset || (!restart && previous.resetNotice),
        }));
      } catch (cause: unknown) {
        if (!mounted.current || mine !== generation.current) return;
        failed.current = true;
        const message = isSessionErrorDto(cause)
          ? cause.message
          : cause instanceof Error
            ? cause.message
            : "无法读取日志文件，可能尚未创建或已不在磁盘上";
        setReported((previous) => ({ ...previous, error: message }));
      } finally {
        if (mounted.current && mine === generation.current) {
          inFlight.current = false;
          setReported((previous) => ({ ...previous, busy: false }));
        }
      }
    },
    [runId, sessionId],
  );

  useEffect(() => {
    mounted.current = true;
    current.current = null;
    failed.current = false;
    void read(true);
    return () => {
      mounted.current = false;
      generation.current += 1;
      inFlight.current = false;
    };
  }, [read]);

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
      if (visible.current && !failed.current && current.current?.page.endOfFile) void read();
    }, 1500);
    return () => window.clearInterval(timer);
  }, [active, read]);

  return {
    content: state?.content ?? null,
    busy: state?.busy ?? true,
    error: state?.error ?? null,
    resetNotice: state?.resetNotice ?? false,
    loadMore: () => read(),
    reload: () => read(true),
  };
}
