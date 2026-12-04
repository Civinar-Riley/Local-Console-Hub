import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { isLiveLogChunk, type LiveLogChunk, type LiveLogSource } from "../types/log-content";
import { useLiveLogContent } from "./useLiveLogContent";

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
}));
const visibility = vi.hoisted(() => ({
  receive: undefined as ((visible: boolean) => void) | undefined,
}));
vi.mock("react", () => ({
  useState: (initial: unknown) => {
    const index = hooks.stateIndex++;
    if (index >= hooks.states.length)
      hooks.states[index] = typeof initial === "function" ? initial() : initial;
    return [
      hooks.states[index],
      (value: unknown) => {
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
    ) {
      hooks.callbacks[index] = { callback, deps };
    }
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
    };
  },
}));

const request = vi.mocked(invoke);
let sessionId: string;
let source: LiveLogSource;
let active: boolean;
let onNotice: ((message: string) => void) | undefined;
function LiveContentHarness() {
  return useLiveLogContent(sessionId, source, active, onNotice);
}
function render() {
  hooks.stateIndex = hooks.refIndex = hooks.callbackIndex = hooks.effectIndex = 0;
  const result = LiveContentHarness();
  for (const effect of hooks.pending.splice(0)) effect();
  return result;
}
async function settle() {
  for (let i = 0; i < 24; i += 1) await Promise.resolve();
  return render();
}
function mountNewPanel() {
  hooks.states = [];
  hooks.refs = [];
  hooks.callbacks = [];
  return render();
}
function unmount() {
  for (const effect of [...hooks.effects].reverse()) effect.cleanup?.();
  hooks.effects = [];
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function page(text = "first\n", extra: Partial<LiveLogChunk> = {}): LiveLogChunk {
  const startOffset = extra.startOffset ?? 0;
  const nextOffset = startOffset + new TextEncoder().encode(text).length;
  return {
    sessionId: "svc",
    source,
    text,
    startOffset,
    nextOffset,
    totalBytes: nextOffset,
    hasMore: false,
    reset: false,
    state: "connected",
    ...(source === "command" ? { viewerRunId: "viewer-a" } : {}),
    cursor: {
      offset: nextOffset,
      ...(source === "command"
        ? { viewerRunId: "viewer-a" }
        : { fileId: "file-a", anchor: "tail" }),
    },
    ...extra,
  };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setInterval, clearInterval });
  hooks.states = [];
  hooks.refs = [];
  hooks.callbacks = [];
  hooks.effects = [];
  hooks.pending = [];
  sessionId = "svc";
  source = "command";
  active = true;
  onNotice = undefined;
  request
    .mockReset()
    .mockImplementation(async (command) => (command === "close_log_viewer" ? undefined : page()));
});
afterEach(async () => {
  unmount();
  for (let i = 0; i < 24; i += 1) await Promise.resolve();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("independent live log viewing", () => {
  it("opens only the viewer and continues with its opaque cursor", async () => {
    const first = page("中文\n");
    const next = page("next\n", { startOffset: first.nextOffset });
    request.mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    render();
    expect(request).toHaveBeenCalledExactlyOnceWith("open_log_viewer", { sessionId: "svc" });
    await settle();
    await vi.advanceTimersByTimeAsync(1500);
    const logs = await settle();
    expect(request).toHaveBeenNthCalledWith(2, "read_live_log", {
      sessionId: "svc",
      cursor: first.cursor,
      maxBytes: 128 * 1024,
    });
    expect(logs.content?.text).toBe(first.text + next.text);
    unmount();
    await Promise.resolve();
    expect(request).toHaveBeenLastCalledWith("close_log_viewer", {
      sessionId: "svc",
      viewerRunId: "viewer-a",
    });
    expect(
      request.mock.calls.every(([command]) =>
        ["open_log_viewer", "read_live_log", "close_log_viewer"].includes(command),
      ),
    ).toBe(true);
  });

  it("keeps polling a missing file and replaces text after file rotation", async () => {
    source = "file";
    request
      .mockResolvedValueOnce(page("", { state: "waiting", cursor: { offset: 0 } }))
      .mockResolvedValueOnce(page("old\n"))
      .mockResolvedValueOnce(
        page("new\n", { reset: true, cursor: { offset: 4, fileId: "file-b" } }),
      );
    render();
    await settle();
    await vi.advanceTimersByTimeAsync(1500);
    await settle();
    await vi.advanceTimersByTimeAsync(1500);
    const logs = await settle();
    expect(logs.content?.text).toBe("new\n");
    expect(logs.resetNotice).toBe(true);
    unmount();
    await Promise.resolve();
    expect(request.mock.calls.every(([command]) => command === "read_live_log")).toBe(true);
  });

  it("retains text on command exit, stops polling, and reconnects without starting the service", async () => {
    const first = page("output\n");
    request.mockResolvedValueOnce(first).mockResolvedValueOnce(
      page("", {
        startOffset: first.nextOffset,
        state: "error",
        message: "日志查看器退出，退出码 7。",
      }),
    );
    render();
    await settle();
    await vi.advanceTimersByTimeAsync(1500);
    let logs = await settle();
    expect(logs.content?.text).toBe("output\n");
    expect(logs.connection?.state).toBe("error");
    await vi.advanceTimersByTimeAsync(6000);
    expect(request).toHaveBeenCalledTimes(2);
    request.mockResolvedValueOnce(
      page("new viewer\n", {
        viewerRunId: "viewer-b",
        cursor: { offset: 11, viewerRunId: "viewer-b" },
      }),
    );
    await logs.reload();
    logs = await settle();
    expect(logs.content?.text).toBe("new viewer\n");
    expect(logs.resetNotice).toBe(true);
    expect(request).toHaveBeenLastCalledWith("open_log_viewer", { sessionId: "svc" });
  });

  it("keeps the file tail and cursor through a missing interval and appends when it returns", async () => {
    source = "file";
    const first = page("old\n");
    const next = page("new\n", { startOffset: first.nextOffset });
    request
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(page("", { state: "waiting", cursor: { offset: 0 } }))
      .mockResolvedValueOnce(next);
    render();
    await settle();
    await vi.advanceTimersByTimeAsync(1500);
    expect((await settle()).content?.text).toBe("old\n");
    await vi.advanceTimersByTimeAsync(1500);
    expect((await settle()).content?.text).toBe("old\nnew\n");
    expect(request).toHaveBeenLastCalledWith("read_live_log", {
      sessionId: "svc",
      cursor: first.cursor,
      maxBytes: 128 * 1024,
    });
  });

  it("does not acquire or close a replacement viewer from passive polling", async () => {
    request.mockResolvedValueOnce(page("original\n")).mockResolvedValueOnce(
      page("replacement\n", {
        viewerRunId: "viewer-b",
        cursor: { offset: 12, viewerRunId: "viewer-b" },
        reset: true,
      }),
    );
    render();
    await settle();
    await vi.advanceTimersByTimeAsync(1500);
    const logs = await settle();
    expect(logs.content?.text).toBe("original\n");
    expect(logs.connection?.state).toBe("closed");
    await vi.advanceTimersByTimeAsync(3000);
    expect(request).toHaveBeenCalledTimes(2);
    unmount();
    await Promise.resolve();
    expect(request).toHaveBeenLastCalledWith("close_log_viewer", {
      sessionId: "svc",
      viewerRunId: "viewer-a",
    });
  });

  it("retains output when a reconnect reports no owner and no viewer run", async () => {
    render();
    let logs = await settle();
    request.mockResolvedValueOnce(
      page("", {
        state: "closed",
        viewerRunId: undefined,
        cursor: { offset: 0 },
      }),
    );
    await logs.reload();
    logs = await settle();
    expect(logs.content?.text).toBe("first\n");
    expect(logs.connection?.state).toBe("closed");
    await vi.advanceTimersByTimeAsync(3000);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not reopen on notice callback changes and reports close failures to the latest callback", async () => {
    const previous = vi.fn();
    const latest = vi.fn();
    onNotice = previous;
    render();
    await settle();
    onNotice = latest;
    render();
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
    request.mockRejectedValueOnce(new Error("无法关闭"));
    unmount();
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    expect(previous).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledWith("关闭日志查看失败：无法关闭");
  });

  it("drains remaining pages after a command exits before stopping automatic reads", async () => {
    const first = page("first\n", { state: "exited", hasMore: true, totalBytes: 11 });
    const last = page("last\n", { startOffset: first.nextOffset, state: "exited" });
    request.mockResolvedValueOnce(first).mockResolvedValueOnce(last);
    render();
    await settle();
    await vi.advanceTimersByTimeAsync(1500);
    expect((await settle()).content?.text).toBe("first\nlast\n");
    await vi.advanceTimersByTimeAsync(3000);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("closes only the old session viewer when a pending open finishes after switching", async () => {
    const pending = deferred<LiveLogChunk>();
    request.mockReturnValueOnce(pending.promise);
    render();
    sessionId = "other";
    request.mockResolvedValueOnce(
      page("other\n", {
        sessionId: "other",
        viewerRunId: "viewer-b",
        cursor: { offset: 6, viewerRunId: "viewer-b" },
      }),
    );
    render();
    await settle();
    pending.resolve(page("old\n"));
    const logs = await settle();
    expect(logs.content?.text).toBe("other\n");
    expect(request).toHaveBeenLastCalledWith("close_log_viewer", {
      sessionId: "svc",
      viewerRunId: "viewer-a",
    });
  });

  it("closes an open that finishes after the panel was removed", async () => {
    const pending = deferred<LiveLogChunk>();
    request.mockReturnValueOnce(pending.promise);
    render();
    unmount();
    await Promise.resolve();
    pending.resolve(page());
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    expect(request).toHaveBeenLastCalledWith("close_log_viewer", {
      sessionId: "svc",
      viewerRunId: "viewer-a",
    });
  });

  it("does not close the pending viewer during React mount replay", async () => {
    const pending = deferred<LiveLogChunk>();
    request.mockReturnValueOnce(pending.promise);
    render();
    for (const effect of [...hooks.effects].reverse()) effect.cleanup?.();
    for (const effect of hooks.effects) effect.cleanup = effect.create() || undefined;
    await Promise.resolve();
    pending.resolve(page());
    const logs = await settle();
    expect(logs.content?.text).toBe("first\n");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("hands a pending open to a new panel without letting the disposed panel close its run", async () => {
    const pending = deferred<LiveLogChunk>();
    request.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page("shared\n"));
    render();
    unmount();
    await Promise.resolve();
    mountNewPanel();
    expect(request).toHaveBeenCalledTimes(1);

    pending.resolve(page("shared\n"));
    const logs = await settle();
    expect(logs.content?.text).toBe("shared\n");
    expect(logs.connection?.viewerRunId).toBe("viewer-a");
    expect(request.mock.calls.map(([command]) => command)).toEqual([
      "open_log_viewer",
      "open_log_viewer",
    ]);

    unmount();
    for (let i = 0; i < 24; i += 1) await Promise.resolve();
    expect(request.mock.calls.filter(([command]) => command === "close_log_viewer")).toEqual([
      ["close_log_viewer", { sessionId: "svc", viewerRunId: "viewer-a" }],
    ]);
  });

  it("closes after the last replacement panel leaves while its open is still pending", async () => {
    const first = deferred<LiveLogChunk>();
    const second = deferred<LiveLogChunk>();
    request.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render();
    unmount();
    await Promise.resolve();
    mountNewPanel();
    first.resolve(page());
    await settle();
    expect(request).toHaveBeenCalledTimes(2);

    unmount();
    await Promise.resolve();
    expect(request.mock.calls.some(([command]) => command === "close_log_viewer")).toBe(false);
    second.resolve(page());
    for (let i = 0; i < 24; i += 1) await Promise.resolve();
    expect(request.mock.calls.filter(([command]) => command === "close_log_viewer")).toEqual([
      ["close_log_viewer", { sessionId: "svc", viewerRunId: "viewer-a" }],
    ]);
  });

  it("waits for an already started close before a new panel opens its viewer", async () => {
    render();
    await settle();
    const closing = deferred<undefined>();
    request.mockReturnValueOnce(closing.promise).mockResolvedValueOnce(
      page("new\n", {
        viewerRunId: "viewer-b",
        cursor: { offset: 4, viewerRunId: "viewer-b" },
      }),
    );
    unmount();
    await Promise.resolve();
    expect(request).toHaveBeenLastCalledWith("close_log_viewer", {
      sessionId: "svc",
      viewerRunId: "viewer-a",
    });
    mountNewPanel();
    expect(request).toHaveBeenCalledTimes(2);
    closing.resolve(undefined);
    const logs = await settle();
    expect(request.mock.calls.map(([command]) => command)).toEqual([
      "open_log_viewer",
      "close_log_viewer",
      "open_log_viewer",
    ]);
    expect(logs.connection?.viewerRunId).toBe("viewer-b");
    expect(logs.content?.text).toBe("new\n");
  });

  it("does not close an acquired viewer during React mount replay", async () => {
    render();
    await settle();
    for (const effect of [...hooks.effects].reverse()) effect.cleanup?.();
    for (const effect of hooks.effects) effect.cleanup = effect.create() || undefined;
    await settle();
    expect(request.mock.calls.some(([command]) => command === "close_log_viewer")).toBe(false);
    unmount();
    for (let i = 0; i < 24; i += 1) await Promise.resolve();
    expect(request.mock.calls.filter(([command]) => command === "close_log_viewer")).toEqual([
      ["close_log_viewer", { sessionId: "svc", viewerRunId: "viewer-a" }],
    ]);
  });

  it("pauses reads while hidden and recovers a failed read only on request", async () => {
    render();
    await settle();
    visibility.receive?.(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(request).toHaveBeenCalledTimes(1);
    visibility.receive?.(true);
    request.mockRejectedValueOnce(new Error("暂时无法读取"));
    await vi.advanceTimersByTimeAsync(1500);
    let logs = await settle();
    expect(logs.content?.text).toBe("first\n");
    expect(logs.error).toBe("暂时无法读取");
    await vi.advanceTimersByTimeAsync(3000);
    expect(request).toHaveBeenCalledTimes(2);
    await logs.reload();
    logs = await settle();
    expect(logs.error).toBeNull();
  });
});

describe("live log payload guard", () => {
  it("accepts file and command pages and rejects mismatched byte and viewer cursors", () => {
    expect(isLiveLogChunk(page())).toBe(true);
    source = "file";
    expect(isLiveLogChunk(page())).toBe(true);
    expect(isLiveLogChunk(page("x", { cursor: { offset: 2 } }))).toBe(false);
    source = "command";
    expect(isLiveLogChunk(page("x", { cursor: { offset: 1, viewerRunId: "other" } }))).toBe(false);
    expect(isLiveLogChunk(page("x", { nextOffset: -1 }))).toBe(false);
  });
});
