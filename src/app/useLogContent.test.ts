import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { LogContentDto } from "../types/log-content";
import { useLogContent } from "./useLogContent";

// Run the real hook with the same browser-free hook harness as useSessionLogs.test.ts.
const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  callbacks: [] as Array<{ deps: readonly unknown[]; callback: unknown }>,
  effects: [] as Array<{
    deps: readonly unknown[];
    create: () => void | (() => void);
    cleanup?: () => void;
  }>,
  pending: [] as Array<() => void>,
  stateIndex: 0,
  refIndex: 0,
  callbackIndex: 0,
  effectIndex: 0,
  stateWrites: vi.fn(),
}));
const visibility = vi.hoisted(() => ({
  receive: undefined as ((visible: boolean) => void) | undefined,
  unwatch: vi.fn(),
}));

vi.mock("react", () => ({
  useState: (initial: unknown) => {
    const index = hooks.stateIndex++;
    if (index >= hooks.states.length)
      hooks.states[index] = typeof initial === "function" ? initial() : initial;
    return [
      hooks.states[index],
      (value: unknown) => {
        hooks.stateWrites();
        hooks.states[index] = typeof value === "function" ? value(hooks.states[index]) : value;
      },
    ];
  },
  useRef: (initial: unknown) => (hooks.refs[hooks.refIndex++] ??= { current: initial }),
  useCallback: (callback: unknown, deps: readonly unknown[]) => {
    const index = hooks.callbackIndex++;
    const previous = hooks.callbacks[index];
    if (
      !previous ||
      deps.length !== previous.deps.length ||
      deps.some((item, i) => !Object.is(item, previous.deps[i]))
    )
      hooks.callbacks[index] = { callback, deps };
    return hooks.callbacks[index].callback;
  },
  useEffect: (create: () => void | (() => void), deps: readonly unknown[]) => {
    const index = hooks.effectIndex++;
    const previous = hooks.effects[index];
    if (
      previous &&
      deps.length === previous.deps.length &&
      deps.every((item, i) => Object.is(item, previous.deps[i]))
    )
      return;
    hooks.pending.push(() => {
      previous?.cleanup?.();
      hooks.effects[index] = { deps, create, cleanup: create() || undefined };
    });
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./tauriWindowHost", () => ({
  watchMainWindowVisible: (receive: (visible: boolean) => void) => {
    visibility.receive = receive;
    receive(true);
    return () => {
      visibility.receive = undefined;
      visibility.unwatch();
    };
  },
}));

const request = vi.mocked(invoke);
let props: { sessionId: string; runId: string | undefined; active: boolean };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function page(text = "first\n", overrides: Partial<LogContentDto> = {}): LogContentDto {
  const startOffset = overrides.startOffset ?? 0;
  const nextOffset = startOffset + new TextEncoder().encode(text).length;
  return {
    sessionId: "session-a",
    runId: "run-a",
    path: "D:/logs/session-a/run-a.log",
    text,
    startOffset,
    nextOffset,
    totalBytes: nextOffset,
    endOfFile: true,
    reset: false,
    ...overrides,
  };
}

async function flush() {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function LogContentHarness() {
  return useLogContent(props.sessionId, props.runId, props.active);
}

function render(beforeEffects?: (logs: ReturnType<typeof useLogContent>) => void) {
  hooks.stateIndex = hooks.refIndex = hooks.callbackIndex = hooks.effectIndex = 0;
  const logs = LogContentHarness();
  beforeEffects?.(logs);
  for (const effect of hooks.pending.splice(0)) effect();
  return logs;
}

async function settle() {
  await flush();
  return render();
}

function unmount() {
  for (const effect of [...hooks.effects].reverse()) effect.cleanup?.();
  hooks.effects = [];
}

function replayMountEffects() {
  // StrictMode replays effect cleanup/setup while retaining state and refs.
  for (const effect of [...hooks.effects].reverse()) effect.cleanup?.();
  for (const effect of hooks.effects) effect.cleanup = effect.create() || undefined;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setInterval, clearInterval });
  hooks.states = [];
  hooks.refs = [];
  hooks.callbacks = [];
  hooks.effects = [];
  hooks.pending = [];
  hooks.stateWrites.mockClear();
  visibility.receive = undefined;
  visibility.unwatch.mockClear();
  props = { sessionId: "session-a", runId: "run-a", active: true };
  request.mockReset();
  request.mockReturnValue(new Promise<never>(() => {}));
});

afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("log content reads and polling", () => {
  it.each([undefined, "history-run"])(
    "starts at byte zero for the requested session and run (%s)",
    async (runId) => {
      props.runId = runId;
      const first = page("selected file\n", { runId: runId ?? "current-run" });
      request.mockResolvedValueOnce(first);
      render();
      expect(request).toHaveBeenCalledExactlyOnceWith("read_log_content", {
        sessionId: "session-a",
        runId: runId ?? null,
        offset: 0,
        maxBytes: 128 * 1024,
      });
      expect(render().busy).toBe(true);
      const logs = await settle();
      expect(logs.content?.text).toBe("selected file\n");
      expect(logs.busy).toBe(false);
      expect(logs.error).toBeNull();
    },
  );

  it("leaves a large file unread until loadMore and uses the backend byte cursor", async () => {
    const first = page("中文\n", { totalBytes: 8_000_000, endOfFile: false });
    const second = page("next\n", {
      startOffset: first.nextOffset,
      totalBytes: first.totalBytes,
      endOfFile: false,
    });
    request.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    render();
    let logs = await settle();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(logs.content?.text).toBe(first.text);
    await logs.loadMore();
    logs = await settle();
    expect(request).toHaveBeenNthCalledWith(2, "read_log_content", {
      sessionId: "session-a",
      runId: "run-a",
      offset: first.nextOffset,
      maxBytes: 128 * 1024,
    });
    expect(logs.content?.text).toBe(first.text + second.text);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("polls from nextOffset at EOF and appends only the new bytes", async () => {
    const first = page("中文\n");
    const tail = page("new output\n", { startOffset: first.nextOffset });
    request.mockResolvedValueOnce(first).mockResolvedValueOnce(tail);
    render();
    await settle();
    await vi.advanceTimersByTimeAsync(1_500);
    const logs = await settle();
    expect(request).toHaveBeenNthCalledWith(2, "read_log_content", {
      sessionId: "session-a",
      runId: "run-a",
      offset: first.nextOffset,
      maxBytes: 128 * 1024,
    });
    expect(logs.content?.text).toBe(first.text + tail.text);
    expect(logs.busy).toBe(false);
  });

  it.each(["inactive", "hidden"] as const)(
    "pauses automatic reads while %s and resumes when visible and active",
    async (pausedBy) => {
      const first = page();
      const tail = page("tail\n", { startOffset: first.nextOffset });
      request.mockResolvedValueOnce(first).mockResolvedValueOnce(tail);
      props.active = pausedBy !== "inactive";
      render();
      await settle();
      if (pausedBy === "hidden") visibility.receive!(false);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(request).toHaveBeenCalledTimes(1);

      props.active = true;
      visibility.receive!(true);
      render();
      await vi.advanceTimersByTimeAsync(1_500);
      await settle();
      expect(request).toHaveBeenCalledTimes(2);

      if (pausedBy === "hidden") visibility.receive!(false);
      else props.active = false;
      render();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("blocks concurrent manual reads and polling until the pending read finishes", async () => {
    const initial = deferred<LogContentDto>();
    const following = deferred<LogContentDto>();
    const first = page();
    request.mockReturnValueOnce(initial.promise).mockReturnValueOnce(following.promise);
    let logs = render();
    void logs.reload();
    void logs.loadMore();
    expect(request).toHaveBeenCalledTimes(1);
    initial.resolve(first);
    logs = await settle();

    void logs.loadMore();
    void logs.reload();
    void logs.loadMore();
    expect(request).toHaveBeenCalledTimes(2);
    expect(render().busy).toBe(true);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(request).toHaveBeenCalledTimes(2);

    following.resolve(page("tail\n", { startOffset: first.nextOffset }));
    logs = await settle();
    expect(logs.busy).toBe(false);
    void logs.reload();
    expect(request).toHaveBeenNthCalledWith(3, "read_log_content", {
      sessionId: "session-a",
      runId: "run-a",
      offset: 0,
      maxBytes: 128 * 1024,
    });
  });

  it("keeps displayed content on error, pauses polling and lets reload replace it from zero", async () => {
    const first = page();
    const reread = deferred<LogContentDto>();
    request
      .mockResolvedValueOnce(first)
      .mockRejectedValueOnce(new Error("log file is unavailable"))
      .mockReturnValueOnce(reread.promise);
    render();
    await settle();
    await vi.advanceTimersByTimeAsync(1_500);
    let logs = await settle();
    expect(logs.content?.text).toBe(first.text);
    expect(logs.error).toBe("log file is unavailable");
    expect(logs.busy).toBe(false);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(request).toHaveBeenCalledTimes(2);

    void logs.reload();
    logs = render();
    expect(logs.content?.text).toBe(first.text);
    expect(logs.error).toBeNull();
    expect(logs.busy).toBe(true);
    expect(request).toHaveBeenNthCalledWith(3, "read_log_content", {
      sessionId: "session-a",
      runId: "run-a",
      offset: 0,
      maxBytes: 128 * 1024,
    });
    reread.resolve(page("replacement\n"));
    logs = await settle();
    expect(logs.content?.text).toBe("replacement\n");
    expect(logs.error).toBeNull();
    expect(logs.busy).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(request).toHaveBeenCalledTimes(4);
  });
});

describe("log content async ownership", () => {
  it.each([
    { changed: "session", sessionId: "session-b", runId: "run-a", rejected: false },
    { changed: "run", sessionId: "session-a", runId: "run-b", rejected: true },
  ])("ignores an old $changed read without unlocking the new request", async (next) => {
    const oldRead = deferred<LogContentDto>();
    const newRead = deferred<LogContentDto>();
    request.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
    render();
    props.sessionId = next.sessionId;
    props.runId = next.runId;
    render();
    expect(request).toHaveBeenNthCalledWith(2, "read_log_content", {
      sessionId: next.sessionId,
      runId: next.runId,
      offset: 0,
      maxBytes: 128 * 1024,
    });

    if (next.rejected) oldRead.reject(new Error("old file failure"));
    else oldRead.resolve(page("stale output\n", { reset: true }));
    let logs = await settle();
    expect(logs.content).toBeNull();
    expect(logs.error).toBeNull();
    expect(logs.resetNotice).toBe(false);
    expect(logs.busy).toBe(true);
    void logs.reload();
    void logs.loadMore();
    expect(request).toHaveBeenCalledTimes(2);

    newRead.resolve(
      page("new selection\n", {
        sessionId: next.sessionId,
        runId: next.runId,
        path: `D:/logs/${next.sessionId}/${next.runId}.log`,
      }),
    );
    logs = await settle();
    expect(logs.content?.text).toBe("new selection\n");
    expect(logs.busy).toBe(false);
    expect(logs.error).toBeNull();
  });

  it.each([
    { changed: "session", sessionId: "session-b", runId: "run-a" },
    { changed: "run", sessionId: "session-a", runId: "run-b" },
  ])(
    "isolates the old $changed view immediately and keeps its cursor out of a failed first read",
    async (next) => {
      const first = page("old file\n", { totalBytes: 1_000, endOfFile: false, reset: true });
      const newRead = deferred<LogContentDto>();
      request
        .mockResolvedValueOnce(first)
        .mockRejectedValueOnce(new Error("old file read failure"))
        .mockReturnValueOnce(newRead.promise);
      render();
      let logs = await settle();
      await logs.loadMore();
      logs = await settle();
      expect(logs.content?.text).toBe(first.text);
      expect(logs.error).toBe("old file read failure");
      expect(logs.resetNotice).toBe(true);

      props.sessionId = next.sessionId;
      props.runId = next.runId;
      render((selected) => {
        expect(selected.content).toBeNull();
        expect(selected.error).toBeNull();
        expect(selected.resetNotice).toBe(false);
        expect(selected.busy).toBe(true);
      });
      expect(request).toHaveBeenNthCalledWith(3, "read_log_content", {
        sessionId: next.sessionId,
        runId: next.runId,
        offset: 0,
        maxBytes: 128 * 1024,
      });
      newRead.reject(new Error("new file temporarily unavailable"));
      logs = await settle();
      expect(logs.content).toBeNull();
      expect(logs.resetNotice).toBe(false);
      expect(logs.error).toBe("new file temporarily unavailable");
      expect(logs.busy).toBe(false);
      void logs.loadMore();
      expect(request).toHaveBeenNthCalledWith(4, "read_log_content", {
        sessionId: next.sessionId,
        runId: next.runId,
        offset: 0,
        maxBytes: 128 * 1024,
      });
    },
  );

  it.each([false, true])(
    "starts fresh after a rapid switch back (rejected: %s)",
    async (rejected) => {
      const abandoned = deferred<LogContentDto>();
      const returned = deferred<LogContentDto>();
      request
        .mockResolvedValueOnce(page("previous selection\n", { reset: true }))
        .mockReturnValueOnce(abandoned.promise)
        .mockReturnValueOnce(returned.promise);
      render();
      await settle();
      props.runId = "run-b";
      render();
      props.runId = "run-a";
      render((selected) => {
        expect(selected.content).toBeNull();
        expect(selected.error).toBeNull();
        expect(selected.resetNotice).toBe(false);
        expect(selected.busy).toBe(true);
      });
      expect(request).toHaveBeenNthCalledWith(3, "read_log_content", {
        sessionId: "session-a",
        runId: "run-a",
        offset: 0,
        maxBytes: 128 * 1024,
      });

      if (rejected) abandoned.reject(new Error("abandoned selection failure"));
      else abandoned.resolve(page("abandoned selection\n", { runId: "run-b", reset: true }));
      let logs = await settle();
      expect(logs.content).toBeNull();
      expect(logs.error).toBeNull();
      expect(logs.resetNotice).toBe(false);
      expect(logs.busy).toBe(true);
      void logs.loadMore();
      expect(request).toHaveBeenCalledTimes(3);

      returned.resolve(page("fresh selection\n"));
      logs = await settle();
      expect(logs.content?.text).toBe("fresh selection\n");
      expect(logs.resetNotice).toBe(false);
      expect(logs.busy).toBe(false);
    },
  );

  it.each([false, true])("discards replies after unmount (rejected: %s)", async (rejected) => {
    const pending = deferred<LogContentDto>();
    request.mockReturnValueOnce(pending.promise);
    render();
    unmount();
    hooks.stateWrites.mockClear();
    if (rejected) pending.reject(new Error("closed file failure"));
    else pending.resolve(page("closed viewer output\n"));
    await flush();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(hooks.stateWrites).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    expect(visibility.unwatch).toHaveBeenCalledTimes(1);
    expect(visibility.receive).toBeUndefined();
  });

  it.each([false, true])(
    "isolates StrictMode cleanup/remount replies from the live reader (rejected: %s)",
    async (rejected) => {
      const abandoned = deferred<LogContentDto>();
      const remounted = deferred<LogContentDto>();
      const following = deferred<LogContentDto>();
      request
        .mockReturnValueOnce(abandoned.promise)
        .mockReturnValueOnce(remounted.promise)
        .mockReturnValueOnce(following.promise);
      render();
      replayMountEffects();
      expect(request).toHaveBeenCalledTimes(2);
      expect(visibility.unwatch).toHaveBeenCalledTimes(1);
      const first = page("fresh mount\n");
      remounted.resolve(first);
      let logs = await settle();
      expect(logs.content?.text).toBe(first.text);
      void logs.loadMore();
      expect(request).toHaveBeenCalledTimes(3);

      if (rejected) abandoned.reject(new Error("abandoned mount failure"));
      else abandoned.resolve(page("abandoned mount\n", { reset: true }));
      logs = await settle();
      expect(logs.content?.text).toBe(first.text);
      expect(logs.error).toBeNull();
      expect(logs.resetNotice).toBe(false);
      expect(logs.busy).toBe(true);
      void logs.reload();
      void logs.loadMore();
      expect(request).toHaveBeenCalledTimes(3);

      const tail = page("tail\n", { startOffset: first.nextOffset });
      following.resolve(tail);
      logs = await settle();
      expect(logs.content?.text).toBe(first.text + tail.text);
      expect(logs.busy).toBe(false);
    },
  );
});
