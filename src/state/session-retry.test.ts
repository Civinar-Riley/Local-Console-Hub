import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_SESSIONS } from "./fixtures";
import {
  createSessionRetryController,
  sessionRetryPolicy,
  type SessionRetryOptions,
} from "./session-retry";
import type { SessionRuntimeDto } from "../types/runtime";

const base = FIXTURE_SESSIONS[0];
const config = {
  ...base.config,
  sessionType: "service" as const,
  lifecycle: "managed" as const,
  retry: { maxAttempts: 2, intervalSeconds: 1 },
};
const policy = sessionRetryPolicy(config, { external: false })!;
function runtime(
  runId: string,
  kind: "unexpected" | "requested" | "completed" = "unexpected",
): SessionRuntimeDto {
  return {
    ...base.runtime,
    sessionId: config.id,
    status: kind === "unexpected" ? "error" : "stopped",
    runId,
    exitCode: kind === "unexpected" ? 23 : 0,
    termination: { kind, reason: "进程以非零代码退出", recentOutput: "最后一行" },
    external: false,
  };
}
function options(overrides: Partial<SessionRetryOptions> = {}): SessionRetryOptions {
  return {
    canProceed: () => null,
    configChangeReason: () => null,
    start: vi.fn<SessionRetryOptions["start"]>().mockResolvedValue({ ok: true, runId: "retry-1" }),
    onChange: () => {},
    ...overrides,
  };
}

afterEach(() => vi.useRealTimers());

describe("bounded session retry", () => {
  it("retries only managed services and permits a managed launcher service", () => {
    expect(sessionRetryPolicy(config, { external: false })).toMatchObject({ maxAttempts: 2 });
    expect(
      sessionRetryPolicy(
        {
          ...config,
          launch: {
            behavior: "launcher",
            waitSeconds: 30,
            target: { program: "run.exe", args: [] },
          },
        },
        { external: false },
      ),
    ).not.toBeNull();
    expect(
      sessionRetryPolicy({ ...config, sessionType: "terminal" }, { external: false }),
    ).toBeNull();
    expect(
      sessionRetryPolicy({ ...config, lifecycle: "independent" }, { external: false }),
    ).toBeNull();
    expect(sessionRetryPolicy(config, { external: true })).toBeNull();
    expect(sessionRetryPolicy({ ...config, retry: undefined }, { external: false })).toBeNull();
  });

  it("keeps one finite budget across quickly crashing retry runs and deduplicates events", async () => {
    vi.useFakeTimers();
    const start = vi
      .fn<SessionRetryOptions["start"]>()
      .mockResolvedValueOnce({ ok: true, runId: "retry-1" })
      .mockResolvedValueOnce({ ok: true, runId: "retry-2" });
    const controller = createSessionRetryController(options({ start }));
    controller.observe(config.id, runtime("run-0"), policy);
    controller.observe(config.id, runtime("run-0"), policy);
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().get(config.id)).toMatchObject({
      phase: "monitoring",
      attempt: 1,
    });

    controller.observe(config.id, runtime("retry-1"), policy);
    controller.observe(config.id, runtime("retry-1"), policy);
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().get(config.id)).toMatchObject({
      phase: "monitoring",
      attempt: 2,
    });

    controller.observe(config.id, runtime("retry-2"), policy);
    expect(controller.getSnapshot().get(config.id)).toMatchObject({
      phase: "exhausted",
      attempt: 2,
      exitCode: 23,
      reason: "已达到配置的最大重试次数",
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("retains a same-run crash observed before the start IPC answer arrives", async () => {
    vi.useFakeTimers();
    let answer!: (result: { ok: true; runId: string }) => void;
    const start = vi.fn(
      () => new Promise<{ ok: true; runId: string }>((resolve) => (answer = resolve)),
    );
    const controller = createSessionRetryController(options({ start }));
    controller.observe(config.id, runtime("run-0"), policy);
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledOnce();

    controller.observe(
      config.id,
      {
        ...runtime("retry-fast", "completed"),
        status: "running",
        termination: null,
        exitCode: null,
      },
      policy,
    );
    controller.observe(config.id, runtime("retry-fast"), policy);
    answer({ ok: true, runId: "retry-fast" });
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getSnapshot().get(config.id)).toMatchObject({
      phase: "waiting",
      runId: "retry-fast",
      attempt: 1,
      exitCode: 23,
    });
    expect(start).toHaveBeenCalledOnce();
  });

  it("cancels a retry when a new run appears outside its own starting phase", async () => {
    vi.useFakeTimers();
    const controller = createSessionRetryController(options());
    controller.observe(config.id, runtime("run-0"), policy);
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot().get(config.id)?.phase).toBe("monitoring");
    controller.observe(
      config.id,
      {
        ...runtime("manual-run", "completed"),
        status: "running",
        termination: null,
        exitCode: null,
      },
      policy,
    );
    expect(controller.getSnapshot().get(config.id)).toMatchObject({
      phase: "cancelled",
      reason: "检测到新的运行，本轮自动重试已失效",
    });
  });

  it("starts a fresh retry budget after a new run begins and fails", async () => {
    vi.useFakeTimers();
    const start = vi
      .fn<SessionRetryOptions["start"]>()
      .mockResolvedValueOnce({ ok: true, runId: "retry-1" })
      .mockResolvedValueOnce({ ok: true, runId: "retry-2" });
    const controller = createSessionRetryController(options({ start }));
    controller.observe(config.id, runtime("run-0"), policy);
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot().get(config.id)).toMatchObject({
      runId: "retry-1",
      phase: "monitoring",
      attempt: 1,
    });

    controller.observe(
      config.id,
      {
        ...runtime("manual-run", "completed"),
        status: "running",
        exitCode: null,
        termination: null,
      },
      policy,
    );
    expect(controller.getSnapshot().get(config.id)?.phase).toBe("cancelled");

    controller.observe(config.id, runtime("manual-run"), policy);
    expect(controller.getSnapshot().get(config.id)).toMatchObject({
      runId: "manual-run",
      phase: "waiting",
      attempt: 0,
      maxAttempts: 2,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenLastCalledWith(
      config.id,
      "manual-run",
      expect.any(Function),
      expect.any(Function),
    );
    expect(controller.getSnapshot().get(config.id)).toMatchObject({
      runId: "retry-2",
      phase: "monitoring",
      attempt: 1,
    });
  });

  it.each(["requested", "completed"] as const)("does not retry a %s termination", async (kind) => {
    vi.useFakeTimers();
    const start = vi.fn(options().start);
    const controller = createSessionRetryController(options({ start }));
    controller.observe(config.id, runtime("run-0"), policy);
    controller.observe(config.id, runtime("run-0", kind), policy);
    await vi.advanceTimersByTimeAsync(5000);
    expect(start).not.toHaveBeenCalled();
    expect(controller.getSnapshot().get(config.id)?.phase).toBe("cancelled");
  });

  it("invalidates the active confirmation on disconnect and never resumes its budget", async () => {
    vi.useFakeTimers();
    const start = vi.fn(options().start);
    const controller = createSessionRetryController(options({ start }));
    controller.observe(config.id, runtime("run-0"), policy);
    controller.cancelAll();
    controller.reconnect();
    controller.observe(config.id, runtime("run-0"), policy);
    await vi.advanceTimersByTimeAsync(5000);
    expect(start).not.toHaveBeenCalled();
    expect(controller.getSnapshot().get(config.id)).toMatchObject({ phase: "cancelled" });
  });

  it("rechecks the saved config after a confirmation is opened", async () => {
    vi.useFakeTimers();
    let changed = false;
    let confirm!: () => void;
    const start = vi.fn(
      (
        _id: string,
        _runId: string,
        isCurrent: () => boolean,
        onCancel: (cancel: () => void) => void,
      ) =>
        new Promise<{ ok: boolean; runId?: string; cancelled?: boolean }>((resolve) => {
          confirm = () =>
            resolve(isCurrent() ? { ok: true, runId: "retry-1" } : { ok: false, cancelled: true });
          onCancel(() => resolve({ ok: false, cancelled: true }));
        }),
    );
    const controller = createSessionRetryController(
      options({
        start,
        configChangeReason: () => (changed ? "会话配置已更改，本轮自动重试已取消" : null),
      }),
    );
    controller.observe(config.id, runtime("run-0"), policy);
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledOnce();
    changed = true;
    controller.validate();
    confirm();
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.getSnapshot().get(config.id)).toMatchObject({
      phase: "cancelled",
      reason: "会话配置已更改，本轮自动重试已取消",
    });
  });
});
