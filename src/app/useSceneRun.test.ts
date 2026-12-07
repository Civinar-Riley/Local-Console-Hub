import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_SESSIONS } from "../state/fixtures";
import type { SessionView } from "../state/session-view";
import type { SceneAction, SceneItemOutcome } from "../types/scene-run";
import { createSceneRunController } from "./useSceneRun";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const target = { groupId: "work", groupName: "工作组", sessionIds: ["a", "b", "c"] };
function host() {
  const sessions = new Map<string, SessionView>(
    target.sessionIds.map((id) => [
      id,
      {
        ...FIXTURE_SESSIONS[0],
        config: { ...FIXTURE_SESSIONS[0].config, id, name: `应用 ${id}` },
      },
    ]),
  );
  const execute = vi.fn<(sessionId: string, action: SceneAction) => Promise<SceneItemOutcome>>(
    async () => ({ status: "success" }),
  );
  const getSession = vi.fn((id: string) => sessions.get(id));
  return { sessions, execute, getSession };
}
async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}
afterEach(() => vi.useRealTimers());

describe("scene command sequence", () => {
  it("checks an already-running dependency before starting later members", async () => {
    vi.useFakeTimers();
    const ipc = host();
    ipc.execute.mockResolvedValueOnce({
      status: "skipped",
      alreadyRunning: true,
      message: "already active",
    });
    const checkReadiness = vi
      .fn()
      .mockReturnValueOnce({ status: "waiting" })
      .mockReturnValue({ status: "ready" });
    const controller = createSceneRunController({ ...ipc, checkReadiness });
    const running = controller.start(target, "start", { waitForReady: true, timeoutSeconds: 5 });
    await flush();
    expect(ipc.execute).toHaveBeenCalledExactlyOnceWith("a", "start");
    expect(controller.getSnapshot()?.items[0].status).toBe("waiting");
    await vi.advanceTimersByTimeAsync(500);
    expect((await running)?.items.map((item) => item.status)).toEqual([
      "success",
      "success",
      "success",
    ]);
  });

  it("does not wait on a skipped busy member or infer readiness eligibility from its message", async () => {
    const ipc = host();
    ipc.execute.mockResolvedValueOnce({ status: "skipped", message: "已运行或正在启动" });
    const checkReadiness = vi.fn(() => ({ status: "ready" as const }));
    const result = await createSceneRunController({ ...ipc, checkReadiness }).start(
      target,
      "start",
      { waitForReady: true },
    );
    expect(result?.items.map((item) => item.status)).toEqual(["skipped", "success", "success"]);
    expect(checkReadiness.mock.calls).toEqual([
      ["b", undefined],
      ["c", undefined],
    ]);
  });

  it("passes the submitted run identity to the cached readiness check", async () => {
    const ipc = host();
    ipc.execute.mockResolvedValueOnce({ status: "success", runId: "new-run" });
    const checkReadiness = vi.fn(() => ({ status: "ready" as const }));
    await createSceneRunController({ ...ipc, checkReadiness }).start(target, "start", {
      waitForReady: true,
    });
    expect(checkReadiness).toHaveBeenNthCalledWith(1, "a", "new-run");
  });
  it("waits for readiness before starting the next member", async () => {
    vi.useFakeTimers();
    const ipc = host();
    const checkReadiness = vi
      .fn()
      .mockReturnValueOnce({ status: "waiting", message: "等待 HTTP 检查" })
      .mockReturnValue({ status: "ready" });
    const controller = createSceneRunController({ ...ipc, checkReadiness });
    const running = controller.start(target, "start", { waitForReady: true, timeoutSeconds: 5 });
    await flush();

    expect(ipc.execute).toHaveBeenCalledExactlyOnceWith("a", "start");
    expect(controller.getSnapshot()?.items.map((item) => item.status)).toEqual([
      "waiting",
      "pending",
      "pending",
    ]);
    expect(controller.getSnapshot()?.items[0]?.message).toContain("等待 HTTP 检查");

    await vi.advanceTimersByTimeAsync(500);
    const result = await running;
    expect(result?.items.map((item) => item.status)).toEqual(["success", "success", "success"]);
    expect(ipc.execute.mock.calls).toEqual([
      ["a", "start"],
      ["b", "start"],
      ["c", "start"],
    ]);
  });

  it("cancels the active readiness timer and later starts without cancelling the submitted command", async () => {
    vi.useFakeTimers();
    const ipc = host();
    const checkReadiness = vi.fn(() => ({ status: "waiting" as const, message: "未就绪" }));
    const controller = createSceneRunController({ ...ipc, checkReadiness });
    const running = controller.start(target, "start", { waitForReady: true, timeoutSeconds: 5 });
    await flush();
    expect(controller.getSnapshot()?.items[0]?.status).toBe("waiting");

    controller.cancel();
    const result = await running;
    expect(result?.items.map((item) => item.status)).toEqual([
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
    expect(ipc.execute).toHaveBeenCalledExactlyOnceWith("a", "start");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("blocks later starts on missing health checks, failed readiness, and timeout", async () => {
    vi.useFakeTimers();
    const ipc = host();
    const noCheck = await createSceneRunController(ipc).start(target, "start", {
      waitForReady: true,
      timeoutSeconds: 5,
    });
    expect(noCheck?.items.map((item) => item.status)).toEqual(["failed", "cancelled", "cancelled"]);
    expect(ipc.execute).toHaveBeenCalledExactlyOnceWith("a", "start");

    const checkReadiness = vi.fn(() => ({ status: "failed" as const, message: "进程已退出" }));
    const failedController = createSceneRunController({ ...host(), checkReadiness });
    const failed = await failedController.start(target, "start", {
      waitForReady: true,
      timeoutSeconds: 5,
    });
    expect(failed?.items.map((item) => item.status)).toEqual(["failed", "cancelled", "cancelled"]);

    const timeoutHost = host();
    const waitingController = createSceneRunController({
      ...timeoutHost,
      checkReadiness: () => ({ status: "waiting", message: "等待健康检查" }),
    });
    const waiting = waitingController.start(target, "start", {
      waitForReady: true,
      timeoutSeconds: 5,
    });
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    const timedOut = await waiting;
    expect(timedOut?.items.map((item) => item.status)).toEqual([
      "failed",
      "cancelled",
      "cancelled",
    ]);
    expect(timedOut?.items[0]?.message).toContain("等待就绪超时（5 秒）");
    expect(timeoutHost.execute).toHaveBeenCalledExactlyOnceWith("a", "start");
  });

  it("cancels later starts after a failed submitted start when readiness waiting is enabled", async () => {
    const ipc = host();
    ipc.execute.mockResolvedValueOnce({ status: "failed", message: "启动命令失败" });
    const checkReadiness = vi.fn(() => ({ status: "ready" as const }));
    const result = await createSceneRunController({ ...ipc, checkReadiness }).start(
      target,
      "start",
      { waitForReady: true, timeoutSeconds: 5 },
    );

    expect(result?.items.map((item) => [item.status, item.message])).toEqual([
      ["failed", "启动命令失败"],
      ["cancelled", "因「应用 a」启动失败，已取消后续启动"],
      ["cancelled", "因「应用 a」启动失败，已取消后续启动"],
    ]);
    expect(ipc.execute).toHaveBeenCalledExactlyOnceWith("a", "start");
    expect(checkReadiness).not.toHaveBeenCalled();
  });

  it("does not gate ordinary failures when readiness waiting is disabled", async () => {
    const ipc = host();
    ipc.execute.mockResolvedValueOnce({ status: "failed", message: "启动被拒绝" });
    const checkReadiness = vi.fn(() => ({ status: "unavailable" as const, message: "无检查" }));
    const result = await createSceneRunController({ ...ipc, checkReadiness }).start(
      target,
      "start",
    );
    expect(result?.items.map((item) => [item.status, item.message])).toEqual([
      ["failed", "启动被拒绝"],
      ["success", undefined],
      ["success", undefined],
    ]);
    expect(checkReadiness).not.toHaveBeenCalled();
    expect(ipc.execute).toHaveBeenCalledTimes(3);
  });

  it("awaits the current confirmation and command before opening the next item", async () => {
    const ipc = host();
    const confirmation = deferred<SceneItemOutcome>();
    ipc.execute.mockReturnValueOnce(confirmation.promise);
    const controller = createSceneRunController(ipc);
    const running = controller.start(target, "start");
    await flush();
    expect(ipc.execute.mock.calls).toEqual([["a", "start"]]);
    expect(controller.getSnapshot()?.items.map((item) => item.status)).toEqual([
      "running",
      "pending",
      "pending",
    ]);
    expect(await controller.start(target, "stop")).toBeNull();
    confirmation.resolve({ status: "success", message: "已确认并启动" });
    const result = await running;
    expect(ipc.execute.mock.calls).toEqual([
      ["a", "start"],
      ["b", "start"],
      ["c", "start"],
    ]);
    expect(result?.items[0]).toMatchObject({
      sessionId: "a",
      name: "应用 a",
      status: "success",
      message: "已确认并启动",
    });
    expect(result?.running).toBe(false);
  });

  it("stops in reverse order and records failure and skip reasons without claiming success", async () => {
    const ipc = host();
    ipc.execute.mockResolvedValueOnce({ status: "failed", message: "停止被拒绝" });
    ipc.execute.mockResolvedValueOnce({ status: "skipped", message: "未运行" });
    const result = await createSceneRunController(ipc).start(target, "stop");
    expect(ipc.execute.mock.calls).toEqual([
      ["c", "stop"],
      ["b", "stop"],
      ["a", "stop"],
    ]);
    expect(
      result?.items.map(({ sessionId, status, message }) => ({ sessionId, status, message })),
    ).toEqual([
      { sessionId: "c", status: "failed", message: "停止被拒绝" },
      { sessionId: "b", status: "skipped", message: "未运行" },
      { sessionId: "a", status: "success", message: undefined },
    ]);
  });

  it("looks up each session when its turn arrives and lets the executor use current state", async () => {
    const ipc = host();
    const first = deferred<SceneItemOutcome>();
    ipc.execute.mockReturnValueOnce(first.promise);
    const controller = createSceneRunController(ipc);
    const running = controller.start(target, "start");
    ipc.sessions.delete("b");
    const latest = {
      ...ipc.sessions.get("c")!,
      config: { ...ipc.sessions.get("c")!.config, name: "新名称" },
    };
    ipc.sessions.set("c", latest);
    first.resolve({ status: "success" });
    const result = await running;
    expect(ipc.getSession.mock.calls).toEqual([["a"], ["b"], ["c"]]);
    expect(ipc.execute.mock.calls).toEqual([
      ["a", "start"],
      ["c", "start"],
    ]);
    expect(result?.items[1]).toMatchObject({ status: "skipped", message: "会话已不存在" });
    expect(result?.items[2]).toMatchObject({ name: "新名称", status: "success" });
  });

  it.each(["success", "failed"] as const)(
    "cancel preserves the current command's real %s outcome and only cancels later items",
    async (status) => {
      const ipc = host();
      const first = deferred<SceneItemOutcome>();
      ipc.execute.mockReturnValueOnce(first.promise);
      const controller = createSceneRunController(ipc);
      const running = controller.start(target, "start");
      controller.cancel();
      controller.clear();
      expect(controller.getSnapshot()).toMatchObject({ running: true, cancelRequested: true });
      expect(controller.getSnapshot()?.items[0].status).toBe("running");
      let settled = false;
      void running.then(() => {
        settled = true;
      });
      await flush();
      expect(settled).toBe(false);
      first.resolve({ status, message: "当前命令真实结果" });
      const result = await running;
      expect(result?.items.map((item) => item.status)).toEqual([status, "cancelled", "cancelled"]);
      expect(result?.items[0].message).toBe("当前命令真实结果");
      expect(ipc.execute).toHaveBeenCalledTimes(1);
      controller.clear();
      expect(controller.getSnapshot()).toBeNull();
    },
  );

  it("stops subsequent items when App cancels the current instance or port confirmation", async () => {
    const ipc = host();
    ipc.execute.mockResolvedValueOnce({ status: "cancelled", message: "用户取消实例选择" });
    const result = await createSceneRunController(ipc).start(target, "start");
    expect(ipc.execute).toHaveBeenCalledExactlyOnceWith("a", "start");
    expect(result).toMatchObject({ running: false, cancelRequested: true });
    expect(result?.items.map((item) => item.status)).toEqual([
      "cancelled",
      "cancelled",
      "cancelled",
    ]);
    expect(result?.items[0].message).toBe("用户取消实例选择");
  });

  it("records rejected and synchronously thrown executor errors and still finishes the sequence", async () => {
    const ipc = host();
    ipc.execute.mockRejectedValueOnce({
      kind: "failed",
      sessionId: "a",
      operation: "activate_session",
      message: "端口不可用",
    });
    ipc.execute.mockImplementationOnce(() => {
      throw new Error("执行失败");
    });
    const result = await createSceneRunController(ipc).start(target, "start");
    expect(result?.items.map((item) => item.status)).toEqual(["failed", "failed", "success"]);
    expect(result?.items[0].message).toBe("端口不可用");
    expect(result?.items[1].message).toBe("执行失败");
    expect(result?.running).toBe(false);
  });

  it("freezes the target order, avoids duplicate commands and allows another run after completion", async () => {
    const ipc = host();
    const ids = ["a", "a", "b"];
    const first = deferred<SceneItemOutcome>();
    ipc.execute.mockReturnValueOnce(first.promise);
    const controller = createSceneRunController(ipc);
    const running = controller.start({ ...target, sessionIds: ids }, "start");
    ids.splice(0, ids.length, "c");
    first.resolve({ status: "success" });
    expect((await running)?.items.map((item) => item.sessionId)).toEqual(["a", "b"]);
    expect((await controller.start({ ...target, sessionIds: [] }, "stop"))?.running).toBe(false);
    expect(ipc.execute.mock.calls).toEqual([
      ["a", "start"],
      ["b", "start"],
    ]);
  });
});
