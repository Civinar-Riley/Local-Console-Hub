import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { FIXTURE_SESSIONS } from "../state/fixtures";
import { previewLogStatus } from "../state/logs";
import { LOG_STATUS_POLL_MS } from "../state/log-refresh";
import { SESSION_SAVED } from "../types/runtime";
import { useSessionLogs } from "./useSessionLogs";

const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  callbacks: [] as Array<{ deps: readonly unknown[]; callback: unknown }>,
  effects: [] as Array<{ deps: readonly unknown[]; cleanup?: () => void }>,
  pending: [] as Array<() => void>,
  stateIndex: 0,
  refIndex: 0,
  effectIndex: 0,
  callbackIndex: 0,
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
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
  useRef: (initial: unknown) => {
    const index = hooks.refIndex++;
    return (hooks.refs[index] ??= { current: initial });
  },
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
      hooks.effects[index] = { deps, cleanup: create() || undefined };
    });
  },
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, receive: (event: { payload: unknown }) => void) => {
    hooks.listeners.set(name, receive);
    return () => {
      hooks.listeners.delete(name);
    };
  }),
}));
vi.mock("./tauriWindowHost", () => ({ watchMainWindowVisible: () => () => {} }));

const session = FIXTURE_SESSIONS[0];
const status = {
  ...previewLogStatus(session),
  mode: "manual" as const,
  source: "captured" as const,
  state: "off" as const,
};
const report = { removed: ["old.log"], freedBytes: 10, failures: [] };
const notice = vi.fn();
const request = vi.mocked(invoke);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function flush() {
  // Drain command replies and their then/catch/finally continuations.
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function SessionLogsHarness() {
  return useSessionLogs(session, notice);
}

function render() {
  hooks.stateIndex = hooks.refIndex = hooks.effectIndex = hooks.callbackIndex = 0;
  const logs = SessionLogsHarness();
  for (const effect of hooks.pending.splice(0)) effect();
  return logs;
}

function reply(command: string): Promise<unknown> {
  if (command === "get_log_info") return Promise.resolve(status);
  if (command === "get_run_history") return Promise.resolve({ runs: [], unreadable: [] });
  if (command === "set_log_recording") return Promise.resolve({ ...status, state: "capturing" });
  return Promise.resolve(report);
}

async function mount() {
  render();
  await flush();
  return render();
}

beforeEach(() => {
  vi.useFakeTimers();
  hooks.states = [];
  hooks.refs = [];
  hooks.callbacks = [];
  hooks.effects = [];
  hooks.pending = [];
  hooks.listeners.clear();
  notice.mockClear();
  request.mockReset();
  request.mockImplementation((command) => reply(command) as ReturnType<typeof invoke>);
});

afterEach(async () => {
  for (const effect of [...hooks.effects].reverse()) effect.cleanup?.();
  await flush();
  vi.useRealTimers();
});

describe("session log async ownership", () => {
  it("does not let an earlier status sample overwrite a recording mutation", async () => {
    const logs = await mount();
    const sample = deferred<unknown>();
    request.mockImplementation(
      (command) =>
        (command === "get_log_info" ? sample.promise : reply(command)) as ReturnType<typeof invoke>,
    );
    await vi.advanceTimersByTimeAsync(LOG_STATUS_POLL_MS);
    logs.actions.setRecording(true);
    await flush();
    expect(render().status.state).toBe("capturing");
    sample.resolve(status);
    await flush();
    expect(render().status.state).toBe("capturing");
  });

  it("blocks repeated cleanup and recording requests before a render can disable their buttons", async () => {
    const logs = await mount();
    const preview = deferred<unknown>();
    request.mockImplementation(
      (command) =>
        (command === "preview_log_cleanup" ? preview.promise : reply(command)) as ReturnType<
          typeof invoke
        >,
    );
    request.mockClear();
    logs.cleanup.preview();
    logs.cleanup.preview();
    logs.actions.setRecording(true);
    expect(request.mock.calls.map(([command]) => command)).toEqual(["preview_log_cleanup"]);
    expect(render().logActionBusy).toBe(true);
    preview.resolve(report);
    await flush();
    const planned = render();
    expect(planned.cleanup.plan).toEqual(report);

    const sweep = deferred<unknown>();
    request.mockImplementation(
      (command) =>
        (command === "cleanup_logs" ? sweep.promise : reply(command)) as ReturnType<typeof invoke>,
    );
    request.mockClear();
    planned.cleanup.confirm();
    planned.cleanup.confirm();
    expect(request.mock.calls.map(([command]) => command)).toEqual(["cleanup_logs"]);
    sweep.resolve(report);
    await flush();
    expect(render().cleanup.plan).toBeNull();
    expect(request.mock.calls.map(([command]) => command)).toEqual([
      "cleanup_logs",
      "get_log_info",
      "get_run_history",
    ]);
  });

  it("discards reads made before cleanup and refreshes events received during the sweep", async () => {
    let logs = await mount();
    logs.cleanup.preview();
    await flush();
    logs = render();
    const oldRead = deferred<unknown>();
    request.mockImplementation(
      (command) =>
        (command === "get_log_info" ? oldRead.promise : reply(command)) as ReturnType<
          typeof invoke
        >,
    );
    hooks.listeners.get(SESSION_SAVED)?.({ payload: { sessionId: session.config.id } });
    const sweep = deferred<unknown>();
    request.mockImplementation(
      (command) =>
        (command === "cleanup_logs" ? sweep.promise : reply(command)) as ReturnType<typeof invoke>,
    );
    logs.cleanup.confirm();
    oldRead.resolve({ ...status, logFilePresent: true, truncated: true });
    hooks.listeners.get(SESSION_SAVED)?.({ payload: { sessionId: session.config.id } });
    await flush();
    expect(render().status.truncated).toBe(false);
    sweep.resolve(report);
    await flush();
    expect(render().status.truncated).toBe(false);
    expect(render().cleanup.busy).toBe(false);
  });

  it.each([false, true])(
    "ignores cleanup replies after the panel closes (failure: %s)",
    async (failure) => {
      const logs = await mount();
      const preview = deferred<unknown>();
      request.mockImplementation(
        (command) =>
          (command === "preview_log_cleanup" ? preview.promise : reply(command)) as ReturnType<
            typeof invoke
          >,
      );
      logs.cleanup.preview();
      for (const effect of [...hooks.effects].reverse()) effect.cleanup?.();
      hooks.effects = [];
      if (failure) preview.reject(new Error("disk unavailable"));
      else preview.resolve(report);
      await flush();
      expect(notice).not.toHaveBeenCalled();
      expect(hooks.states[6]).toBeNull(); // The closed panel's cleanup plan.
    },
  );
});
