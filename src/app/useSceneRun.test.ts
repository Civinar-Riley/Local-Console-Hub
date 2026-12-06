import { describe, expect, it, vi } from "vitest";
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

describe("scene command sequence", () => {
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
