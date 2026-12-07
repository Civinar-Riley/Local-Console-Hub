import { describe, expect, it } from "vitest";
import { FIXTURE_SESSIONS } from "./fixtures";
import type { SessionView } from "./session-view";
import {
  DEFAULT_SCENE_RUN_READINESS,
  isSceneRunReadinessPreference,
  sceneReadiness,
} from "./scene-readiness";

function service(
  overrides: Omit<Partial<SessionView>, "config" | "runtime"> & {
    config?: Partial<SessionView["config"]>;
    runtime?: Partial<SessionView["runtime"]>;
  } = {},
): SessionView {
  const base = FIXTURE_SESSIONS[0]!;
  return {
    ...base,
    ...overrides,
    config: {
      ...base.config,
      sessionType: "service",
      display: "internal",
      lifecycle: "managed",
      port: 8000,
      url: "http://127.0.0.1:8000",
      ...overrides.config,
    },
    runtime: {
      ...base.runtime,
      status: "running",
      external: false,
      launch: null,
      health: null,
      ...overrides.runtime,
    },
  };
}

const confirmedLaunch = {
  entryPid: 100,
  entryExitCode: 0,
  entryEnded: true,
  serviceState: "confirmed" as const,
  members: [{ pid: 101, createdAt: "1", program: "service.exe", owned: true }],
  reason: "服务已确认",
  waitSeconds: 30,
};

describe("scene run readiness", () => {
  it.each(["stopped", "exited", "error", "stopping"] as const)(
    "refuses %s even with a confirmed launcher and stale healthy facts",
    (status) => {
      expect(
        sceneReadiness(
          service({
            runtime: {
              status,
              launch: confirmedLaunch,
              health: { processAlive: true, portOpen: true, http: { ok: true, status: 200 } },
            },
          }),
        ),
      ).toMatchObject({ status: "failed" });
    },
  );

  it("requires an attached running terminal", () => {
    const terminal = service({ config: { sessionType: "terminal" } });
    expect(
      sceneReadiness({ ...terminal, runtime: { ...terminal.runtime, ptyAttached: true } }),
    ).toEqual({ status: "ready" });
    expect(
      sceneReadiness({ ...terminal, runtime: { ...terminal.runtime, ptyAttached: false } }).status,
    ).toBe("waiting");
    expect(
      sceneReadiness({
        ...terminal,
        runtime: { ...terminal.runtime, status: "exited", ptyAttached: true },
      }).status,
    ).toBe("failed");
  });
  it("defaults to opt-out with a 120 second timeout and validates the inclusive range", () => {
    expect(DEFAULT_SCENE_RUN_READINESS).toEqual({ enabled: false, timeoutSeconds: 120 });
    expect(isSceneRunReadinessPreference({ enabled: false, timeoutSeconds: 5 })).toBe(true);
    expect(isSceneRunReadinessPreference({ enabled: true, timeoutSeconds: 300 })).toBe(true);
    for (const timeoutSeconds of [4, 301, 5.5, NaN]) {
      expect(isSceneRunReadinessPreference({ enabled: true, timeoutSeconds })).toBe(false);
    }
  });

  it("requires process, port, and configured HTTP checks to succeed", () => {
    expect(sceneReadiness(service()).status).toBe("waiting");
    expect(
      sceneReadiness(
        service({ runtime: { health: { processAlive: true, portOpen: true, http: null } } }),
      ),
    ).toMatchObject({ status: "waiting", message: "端口已监听，等待 HTTP 检查" });
    expect(
      sceneReadiness(
        service({
          runtime: {
            health: {
              processAlive: true,
              portOpen: true,
              http: { ok: false, status: 503 },
            },
          },
        }),
      ).status,
    ).toBe("waiting");
    expect(
      sceneReadiness(
        service({
          runtime: {
            health: {
              processAlive: true,
              portOpen: true,
              http: { ok: true, status: 200 },
            },
          },
        }),
      ),
    ).toEqual({ status: "ready" });
    expect(
      sceneReadiness(
        service({
          config: { url: undefined },
          runtime: { health: { processAlive: true, portOpen: true } },
        }),
      ),
    ).toEqual({ status: "ready" });
  });

  it("does not treat launcher exit or an unconfirmed service as the service exit", () => {
    const launcherRunning = service({
      runtime: {
        launch: {
          ...confirmedLaunch,
          serviceState: "waiting",
          members: [],
        },
      },
    });
    expect(sceneReadiness(launcherRunning)).toMatchObject({ status: "waiting" });
    expect(
      sceneReadiness(
        service({
          runtime: {
            launch: { ...confirmedLaunch, serviceState: "unconfirmed", members: [] },
          },
        }),
      ).status,
    ).toBe("waiting");
    expect(
      sceneReadiness(
        service({
          runtime: {
            launch: { ...confirmedLaunch, serviceState: "exited", members: [] },
          },
        }),
      ),
    ).toMatchObject({ status: "failed", message: "实际服务已退出，未能就绪" });
  });

  it("waits for the new run snapshot and refuses stopped or health-confirmed dead services", () => {
    expect(
      sceneReadiness(service({ runtime: { status: "stopped", runId: "old" } }), "new"),
    ).toMatchObject({ status: "waiting", message: "等待本次启动状态更新" });
    expect(
      sceneReadiness(service({ runtime: { status: "stopped", runId: "new" } }), "new"),
    ).toMatchObject({ status: "failed" });
    expect(sceneReadiness(service({ runtime: { external: true } }))).toMatchObject({
      status: "unavailable",
    });
    expect(
      sceneReadiness(service({ runtime: { health: { processAlive: false, portOpen: true } } })),
    ).toMatchObject({ status: "failed" });
  });
});
