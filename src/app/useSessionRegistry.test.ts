import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { FIXTURE_SESSIONS } from "../state/fixtures";
import type { BackendConnection } from "../state/backend-connection";
import type { ActivationOutcomeDto, SessionRuntimeDto } from "../types/runtime";
import { useSessionRegistry } from "./useSessionRegistry";

const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  stateIndex: 0,
  refIndex: 0,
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
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
  // These tests exercise command transport. Registry event reconciliation has
  // its own state/session-registry tests and must not be simulated by replies.
  useLayoutEffect: (effect: () => void) => effect(),
  useEffect: () => {},
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
const request = vi.mocked(invoke);
let connection: BackendConnection;
function render() {
  hooks.stateIndex = hooks.refIndex = 0;
  // eslint-disable-next-line react-hooks/rules-of-hooks -- hooks are injected by this test harness.
  return useSessionRegistry(connection);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const runtime: SessionRuntimeDto = {
  ...FIXTURE_SESSIONS[0].runtime,
  sessionId: "a",
  status: "stopped",
};
const activation: ActivationOutcomeDto = { runtime, started: true };
async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}
beforeEach(() => {
  hooks.states = [];
  hooks.refs = [];
  connection = { state: "connected", version: "test" };
  request.mockReset().mockResolvedValue(runtime);
});

describe("awaitable registry lifecycle results", () => {
  it("waits for the backend stop, publishes pending, and leaves runtime truth to events", async () => {
    const reply = deferred<unknown>();
    request.mockReturnValueOnce(reply.promise);
    const initial = render();
    const stopped = initial.stopWithResult("a");
    expect(render().pendingLifecycleActions.get("a")).toBe("stop");
    await flush();
    expect(request).toHaveBeenCalledExactlyOnceWith("stop_session", { sessionId: "a" });
    expect(render().pendingLifecycleActions.has("a")).toBe(true);
    reply.resolve(runtime);
    expect(await stopped).toEqual({ ok: true });
    const settled = render();
    expect(settled.pendingLifecycleActions.size).toBe(0);
    expect(settled.sessions).toBe(initial.sessions);
    expect(settled.source).toBe("loading");
    expect(settled.sessions).toEqual([]);
  });

  it("returns and reports the backend refusal, then permits retry", async () => {
    request.mockRejectedValueOnce({
      kind: "invalid_transition",
      sessionId: "a",
      operation: "stop_session",
      message: "服务仍在启动，无法停止",
    });
    expect(await render().stopWithResult("a")).toEqual({
      ok: false,
      message: "服务仍在启动，无法停止",
    });
    expect(render().error).toBe("服务仍在启动，无法停止");
    expect(render().pendingLifecycleActions.size).toBe(0);
    expect(await render().stopWithResult("a")).toEqual({ ok: true });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("refuses busy sessions across every lifecycle entry without submitting another request", async () => {
    const reply = deferred<unknown>();
    request.mockReturnValueOnce(reply.promise);
    const registry = render();
    const stopping = registry.stopWithResult("a");
    const refused = await registry.activateWithResult("a");
    expect(refused).toMatchObject({ ok: false, message: expect.stringContaining("已有操作") });
    expect(await registry.resolveOpenWithResult("a", { kind: "new" })).toEqual(refused);
    expect(await registry.stopWithResult("a")).toEqual(refused);
    expect(await registry.activate("a")).toBeNull();
    expect(await registry.resolveOpen("a", { kind: "new" })).toBeNull();
    expect(registry.stop("a")).toBeUndefined();
    expect(registry.restart("a")).toBeUndefined();
    expect(registry.forceStop("a")).toBeUndefined();
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    expect(render().error).toContain("已有操作");
    reply.resolve(runtime);
    await stopping;
  });

  it("allows independent sessions to complete without clearing another session's pending request", async () => {
    const reply = deferred<unknown>();
    request.mockReturnValueOnce(reply.promise);
    const first = render().stopWithResult("a");
    await flush();
    expect(await render().stopWithResult("b")).toEqual({ ok: true });
    expect([...render().pendingLifecycleActions]).toEqual([["a", "stop"]]);
    reply.resolve(runtime);
    await first;
  });

  it("refuses closing sessions with a reason and preserves the existing close path", async () => {
    const reading = deferred<unknown>();
    request.mockReturnValueOnce(reading.promise);
    const registry = render();
    const closing = registry.closeTerminal("a");
    expect(render().closingSessionIds.has("a")).toBe(true);
    const refused = { ok: false, message: "会话正在关闭，请等待关闭完成" };
    expect(await registry.stopWithResult("a")).toEqual(refused);
    expect(await registry.activateWithResult("a")).toEqual(refused);
    expect(await registry.resolveOpenWithResult("a", { kind: "new" })).toEqual(refused);
    expect(request).toHaveBeenCalledExactlyOnceWith("get_session", { sessionId: "a" });
    reading.resolve(runtime);
    await closing;
    expect(request).toHaveBeenLastCalledWith("remove_session", { sessionId: "a" });
    expect(render().closingSessionIds.size).toBe(0);
  });

  it.each([null, {}, { status: "stopped" }])(
    "does not report success for a malformed stop reply (%s)",
    async (bad) => {
      request.mockResolvedValueOnce(bad);
      expect(await render().stopWithResult("a")).toEqual({
        ok: false,
        message: "stop_session 返回了无法识别的载荷",
      });
      expect(render().error).toContain("无法识别");
    },
  );

  it("returns activation choices intact and maps the old API to outcome or null", async () => {
    const choice: ActivationOutcomeDto = {
      ...activation,
      started: false,
      choice: { reason: "请确认实例", candidates: [] },
    };
    request
      .mockResolvedValueOnce(choice)
      .mockResolvedValueOnce(activation)
      .mockResolvedValueOnce(null);
    expect(await render().activateWithResult("a")).toEqual({ ok: true, outcome: choice });
    expect(await render().activate("a")).toBe(activation);
    expect(await render().activate("a")).toBeNull();
    expect(render().error).toBe("activate_session 返回了无法识别的载荷");
  });

  it("passes instance identity through the shared pending path and retains exact resolve errors", async () => {
    const reply = deferred<unknown>();
    const resolution = { kind: "associate" as const, pid: 123, createdAt: "116444736000000000" };
    request.mockReturnValueOnce(reply.promise);
    const resolving = render().resolveOpenWithResult("a", resolution);
    expect(render().pendingLifecycleActions.get("a")).toBe("start");
    await flush();
    expect(request).toHaveBeenCalledExactlyOnceWith("resolve_session_open", {
      sessionId: "a",
      resolution,
    });
    reply.reject({
      kind: "failed",
      sessionId: "a",
      operation: "resolve_session_open",
      message: "所选实例已退出",
    });
    expect(await resolving).toEqual({ ok: false, message: "所选实例已退出" });
    expect(render().error).toBe("所选实例已退出");
    request.mockResolvedValueOnce(activation);
    expect(await render().resolveOpen("a", { kind: "new" })).toBe(activation);
  });

  it("keeps the stop, restart and force-stop APIs void while using the guarded lifecycle path", async () => {
    const registry = render();
    expect(registry.stop("a")).toBeUndefined();
    expect(registry.restart("b")).toBeUndefined();
    expect(registry.forceStop("c")).toBeUndefined();
    expect([...render().pendingLifecycleActions]).toEqual([
      ["a", "stop"],
      ["b", "restart"],
      ["c", "force-stop"],
    ]);
    await flush();
    expect(request.mock.calls.map(([command]) => command)).toEqual([
      "stop_session",
      "restart_session",
      "force_stop_session",
    ]);
    expect(render().pendingLifecycleActions.size).toBe(0);
  });

  it.each(["pending", "unavailable"] as const)(
    "guards lifecycle transport when the backend is %s, including previously captured callbacks",
    async (state) => {
      const registry = render();
      connection = { state };
      render();
      const refused = { ok: false, message: "后端尚未连接，无法执行会话操作" };
      expect(await registry.stopWithResult("a")).toEqual(refused);
      expect(await registry.activateWithResult("a")).toEqual(refused);
      expect(await registry.resolveOpenWithResult("a", { kind: "new" })).toEqual(refused);
      registry.stop("a");
      registry.restart("b");
      registry.forceStop("c");
      await flush();
      expect(request).not.toHaveBeenCalled();
      expect(render().pendingLifecycleActions.size).toBe(0);
      expect(render().error).toBe(refused.message);
    },
  );

  it("checks transport again before a queued request is submitted", async () => {
    const stopping = render().stopWithResult("a");
    connection = { state: "unavailable" };
    render();
    expect(await stopping).toMatchObject({
      ok: false,
      message: expect.stringContaining("后端尚未连接"),
    });
    expect(request).not.toHaveBeenCalled();
    expect(render().pendingLifecycleActions.size).toBe(0);
  });

  it("guards other command transport and a close continuation after disconnect", async () => {
    const reading = deferred<unknown>();
    request.mockReturnValueOnce(reading.promise);
    const registry = render();
    const closing = registry.closeTerminal("a");
    connection = { state: "unavailable" };
    render();
    reading.resolve(runtime);
    await closing;
    expect(request).toHaveBeenCalledTimes(1);
    registry.openUrl("a");
    registry.openDirectory("a");
    expect(await registry.createTerminal()).toBeNull();
    const form = {} as Parameters<typeof registry.addApplication>[0];
    expect((await registry.addApplication(form)).ok).toBe(false);
    expect((await registry.updateApplication("a", form)).ok).toBe(false);
    expect(
      (await registry.saveTerminal("a", {} as Parameters<typeof registry.saveTerminal>[1])).ok,
    ).toBe(false);
    expect((await registry.removeApplication("a")).ok).toBe(false);
    await registry.closeTerminal("b");
    await flush();
    expect(request).toHaveBeenCalledTimes(1);
    expect(render().closingSessionIds.size).toBe(0);
  });
});
