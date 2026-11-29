import { afterEach, describe, expect, it, vi } from "vitest";
import { RUN_RECORD_UPDATED, SESSION_SAVED, SESSION_STATE_CHANGED } from "../types/runtime";
import { LOG_STATUS_POLL_MS, watchSessionLogRefresh, type LogRefreshBackend } from "./log-refresh";

function backend() {
  const listeners = new Map<string, (payload: unknown) => void>();
  let visibility: (visible: boolean) => void = () => {};
  const unlisten = vi.fn();
  const stopVisibility = vi.fn();
  const source: LogRefreshBackend = {
    subscribe: async (name, receive) => {
      listeners.set(name, receive);
      return unlisten;
    },
    watchVisible: (receive) => {
      visibility = receive;
      receive(true);
      return stopVisibility;
    },
  };
  return {
    source,
    unlisten,
    stopVisibility,
    emit: (name: string, sessionId: string) => listeners.get(name)?.({ sessionId }),
    visible: (visible: boolean) => visibility(visible),
  };
}

afterEach(() => vi.useRealTimers());

describe("session log refresh", () => {
  it("refreshes a saved logging policy for this session without a lifecycle event", async () => {
    vi.useFakeTimers();
    const fake = backend();
    const read = vi.fn();
    const stop = watchSessionLogRefresh(
      "svc",
      fake.source,
      read,
      vi.fn(async () => {}),
    );
    fake.emit(SESSION_SAVED, "other");
    expect(read).not.toHaveBeenCalled();
    fake.emit(SESSION_SAVED, "svc");
    expect(read).toHaveBeenCalledOnce();
    fake.emit(SESSION_STATE_CHANGED, "svc");
    fake.emit(RUN_RECORD_UPDATED, "svc");
    expect(read).toHaveBeenCalledTimes(3);
    await Promise.resolve();
    stop();
    fake.emit(SESSION_SAVED, "svc");
    expect(read).toHaveBeenCalledTimes(3);
    expect(fake.unlisten).toHaveBeenCalledTimes(3);
  });

  it("observes truncation and write errors without re-reading history or receiving lifecycle events", async () => {
    vi.useFakeTimers();
    const fake = backend();
    const readAll = vi.fn();
    let current = { truncated: false, lastError: null as string | null };
    const observed: (typeof current)[] = [];
    const readStatus = vi.fn(async () => {
      observed.push(current);
    });
    const stop = watchSessionLogRefresh("svc", fake.source, readAll, readStatus);

    current = { truncated: true, lastError: null };
    await vi.advanceTimersByTimeAsync(LOG_STATUS_POLL_MS);
    current = { truncated: false, lastError: "disk full" };
    await vi.advanceTimersByTimeAsync(LOG_STATUS_POLL_MS);

    expect(observed).toEqual([
      { truncated: true, lastError: null },
      { truncated: false, lastError: "disk full" },
    ]);
    expect(readAll).not.toHaveBeenCalled();
    stop();
  });

  it("pauses status samples while hidden, refreshes on return, and stops on cleanup", async () => {
    vi.useFakeTimers();
    const fake = backend();
    const readStatus = vi.fn(async () => {});
    const stop = watchSessionLogRefresh("svc", fake.source, vi.fn(), readStatus);
    fake.visible(false);
    await vi.advanceTimersByTimeAsync(LOG_STATUS_POLL_MS * 2);
    expect(readStatus).not.toHaveBeenCalled();
    fake.visible(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(readStatus).toHaveBeenCalledOnce();
    stop();
    await vi.advanceTimersByTimeAsync(LOG_STATUS_POLL_MS * 2);
    expect(readStatus).toHaveBeenCalledOnce();
    expect(fake.stopVisibility).toHaveBeenCalledOnce();
  });

  it("waits for an outstanding status sample before issuing another", async () => {
    vi.useFakeTimers();
    const fake = backend();
    let resolve!: () => void;
    const response = new Promise<void>((done) => {
      resolve = done;
    });
    const readStatus = vi.fn(() => response);
    const stop = watchSessionLogRefresh("svc", fake.source, vi.fn(), readStatus);
    await vi.advanceTimersByTimeAsync(LOG_STATUS_POLL_MS * 3);
    expect(readStatus).toHaveBeenCalledOnce();
    resolve();
    await vi.advanceTimersByTimeAsync(LOG_STATUS_POLL_MS);
    expect(readStatus).toHaveBeenCalledTimes(2);
    stop();
  });
});
