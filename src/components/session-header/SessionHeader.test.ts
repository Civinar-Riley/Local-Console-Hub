import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FIXTURE_SESSIONS } from "../../state/fixtures";
import type { LaunchRuntimeDto } from "../../types/runtime";
import SessionHeader, { type SessionHeaderProps } from "./SessionHeader";

const session = FIXTURE_SESSIONS[0];

const LAUNCH: LaunchRuntimeDto = {
  entryPid: 700,
  entryExitCode: 0,
  entryEnded: true,
  serviceState: "waiting",
  members: [],
  reason: "正在等待本次服务确认",
  waitSeconds: 30,
};

function launcherHeader(overrides: Partial<SessionHeaderProps> = {}): string {
  return renderToStaticMarkup(
    createElement(SessionHeader, {
      config: session.config,
      runtime: {
        ...session.runtime,
        status: "running",
        pid: 700,
        launch: LAUNCH,
        startedAt: "2026-09-28T08:14:18Z",
        health: null,
      },
      busy: false,
      // Deliberately stale: launch truth must override it.
      ready: true,
      now: new Date("2026-09-28T08:14:30Z"),
      onAction: vi.fn(),
      closing: false,
      pendingAction: null,
      ...overrides,
    }),
  );
}

function headerButtons(markup: string): string[] {
  return markup.match(/<button[^>]*>[\s\S]*?<\/button>/g) ?? [];
}

describe("launcher service header", () => {
  it("separates a completed launcher from waiting for its actual service", () => {
    const markup = launcherHeader();
    expect(markup).toContain("已结束 · 退出码 0 · PID 700（仅启动器结果）");
    expect(markup).toContain("<dt>实际服务</dt><dd>等待确认</dd>");
    expect(markup).toContain("<dt>归属</dt><dd>尚未确认</dd>");
    expect(markup).toContain("无已确认成员");
    expect(markup).toContain("<dt>启动等待</dt><dd>12s / 30s</dd>");
    expect(markup).toContain("正在等待本次服务确认");
    expect(markup).toContain(">等待服务<");
    expect(markup).toContain("badge--warn");
    expect(markup).not.toContain(">Ready<");
    expect(markup).not.toContain(">Running<");
    expect(markup).not.toContain("<dt>PID</dt>");
    const buttons = headerButtons(markup);
    expect(buttons.find((button) => /停止本次运行<\/button>$/.test(button))).not.toContain(
      "disabled",
    );
    expect(buttons.find((button) => /重启<\/button>$/.test(button))).toContain("disabled");
  });

  it("shows each verified member and distinguishes a PID-file target from an associated instance", () => {
    const markup = launcherHeader({
      runtime: {
        ...session.runtime,
        pid: 700,
        health: null,
        launch: {
          ...LAUNCH,
          serviceState: "confirmed",
          members: [
            {
              pid: 701,
              createdAt: "134091720000000001",
              program: "C:/app/worker.exe",
              owned: true,
            },
            {
              pid: 702,
              createdAt: "134091720000000002",
              program: "C:/app/worker.exe",
              owned: false,
            },
          ],
        },
      },
    });
    expect(markup).toContain("存活（2 个进程）");
    expect(markup).toContain("本次启动（含已确认树外服务）");
    expect(markup).toContain("PID 701 · worker.exe · 本次进程组");
    expect(markup).toContain("PID 702 · worker.exe · PID 文件已确认（树外）");
    expect(markup).toContain("C:/app/worker.exe · 创建时间 134091720000000001");
    expect(markup).not.toContain("<dt>PID</dt>");
    expect(markup).not.toContain(">Ready<");
    expect(
      headerButtons(markup).find((button) => /停止服务<\/button>$/.test(button)),
    ).not.toContain("disabled");
  });

  it("does not call unconfirmed service ready even after a successful TCP/HTTP reading", () => {
    const markup = launcherHeader({
      runtime: {
        ...session.runtime,
        launch: { ...LAUNCH, serviceState: "unconfirmed", reason: "等待超时，未匹配到服务程序" },
        health: { processAlive: true, portOpen: true, http: { ok: true, status: 200 } },
      },
    });
    expect(markup).toContain(">服务未确认<");
    expect(markup).toContain("<dt>实际服务</dt><dd>尚未确认</dd>");
    expect(markup).toContain("上次检查：监听中");
    expect(markup).toContain("等待超时，未匹配到服务程序");
    expect(markup).not.toContain("<dt>启动等待</dt>");
    expect(markup).not.toContain(">Ready<");
    expect(markup).not.toContain(">Running<");
  });

  it("shows an exited service while its launcher shell remains alive", () => {
    const markup = launcherHeader({
      runtime: {
        ...session.runtime,
        launch: { ...LAUNCH, entryEnded: false, entryExitCode: null, serviceState: "exited" },
      },
    });
    expect(markup).toContain("<dt>启动器</dt><dd>运行中 · PID 700</dd>");
    expect(markup).toContain("<dt>实际服务</dt><dd>已退出</dd>");
    expect(markup).toContain(">服务已退出<");
    expect(markup).toContain("badge--idle");
    expect(markup).not.toContain(">Ready<");
  });

  it("offers recovery stop and force stop after failure without a service PID", () => {
    const markup = launcherHeader({
      runtime: {
        ...session.runtime,
        status: "error",
        pid: null,
        runId: "launcher-run",
        launch: { ...LAUNCH, serviceState: "unconfirmed" },
        lastError: { operation: "stop", message: "未确认本次进程组已结束" },
      },
    });
    expect(markup).toContain("未确认本次进程组已结束");
    const buttons = headerButtons(markup);
    expect(buttons.find((button) => /停止本次运行<\/button>$/.test(button))).not.toContain(
      "disabled",
    );
    expect(buttons.find((button) => /强制停止<\/button>$/.test(button))).not.toContain("disabled");
    expect(buttons.find((button) => /重启<\/button>$/.test(button))).toContain("disabled");
    expect(buttons.some((button) => /启动<\/button>$/.test(button))).toBe(false);
    expect(buttons.some((button) => /编辑<\/button>$/.test(button))).toBe(false);
  });

  it("keeps recovery controls after the actual service exited but job cleanup failed", () => {
    const markup = launcherHeader({
      runtime: {
        ...session.runtime,
        status: "error",
        pid: null,
        runId: "launcher-run",
        launch: { ...LAUNCH, serviceState: "exited", members: [] },
        lastError: { operation: "stop", message: "进程组尚未完全停止" },
      },
    });
    expect(markup).toContain("进程组尚未完全停止");
    const buttons = headerButtons(markup);
    expect(buttons.find((button) => /停止本次运行<\/button>$/.test(button))).not.toContain(
      "disabled",
    );
    expect(buttons.find((button) => /强制停止<\/button>$/.test(button))).not.toContain("disabled");
    expect(buttons.some((button) => /启动<\/button>$/.test(button))).toBe(false);
  });

  it("keeps recovery requests disabled and labels the pending force stop", () => {
    const markup = launcherHeader({
      pendingAction: "force-stop",
      runtime: {
        ...session.runtime,
        status: "error",
        pid: null,
        launch: LAUNCH,
      },
    });
    const controls = headerButtons(markup).filter((button) => button.includes("正在强制停止…"));
    expect(controls).toHaveLength(2);
    expect(controls.every((button) => button.includes("disabled"))).toBe(true);
  });

  it.each([false, true])(
    "keeps stopping unavailable for independent/associated instances (%s)",
    (associated) => {
      const markup = launcherHeader({
        config: { ...session.config, lifecycle: associated ? "managed" : "independent" },
        runtime: { ...session.runtime, external: associated, launch: LAUNCH },
      });
      const buttons = headerButtons(markup);
      expect(buttons.some((button) => /停止本次运行<\/button>$/.test(button))).toBe(false);
      expect(buttons.some((button) => /强制停止<\/button>$/.test(button))).toBe(false);
      expect(buttons.find((button) => /重启<\/button>$/.test(button))).toContain("disabled");
      expect(buttons.find((button) => /打开<\/button>$/.test(button))).toBeDefined();
    },
  );
});

describe("session header lifecycle feedback", () => {
  it("offers application highlight rules during a run and pending lifecycle action", () => {
    const markup = renderToStaticMarkup(
      createElement(SessionHeader, {
        config: session.config,
        runtime: { ...session.runtime, status: "running" },
        busy: false,
        ready: true,
        now: new Date(),
        onAction: vi.fn(),
        closing: false,
        pendingAction: "restart",
        onOpenHighlightRules: vi.fn(),
      }),
    );
    const button = markup
      .match(/<button[^>]*>[\s\S]*?<\/button>/g)
      ?.find((item) => item.includes("此应用高亮规则"));
    expect(button).toBeDefined();
    expect(button).not.toContain("disabled");
  });

  it("shows startup time and independent port and HTTP status in the selected header", () => {
    const markup = renderToStaticMarkup(
      createElement(SessionHeader, {
        config: session.config,
        runtime: {
          ...session.runtime,
          status: "starting",
          startedAt: "2026-09-28T08:14:18Z",
          health: { processAlive: true, portOpen: true, http: { ok: false, status: 503 } },
        },
        busy: false,
        ready: false,
        now: new Date("2026-09-28T08:14:30Z"),
        onAction: vi.fn(),
        closing: false,
        pendingAction: null,
      }),
    );

    expect(markup).toContain("进程与健康检查");
    expect(markup).toContain("<dt>进程</dt><dd>存活</dd>");
    expect(markup).toContain("<dt>端口</dt><dd>监听中</dd>");
    expect(markup).toContain("<dt>HTTP</dt><dd>HTTP 503 探测失败</dd>");
    expect(markup).toContain("<dt>启动后</dt><dd>12s</dd>");
    expect(markup).toContain("端口可达，但 HTTP 检查失败");
  });

  it("shows unconfigured checks distinctly from missing probe results", () => {
    const markup = renderToStaticMarkup(
      createElement(SessionHeader, {
        config: { ...session.config, port: undefined, url: undefined },
        runtime: { ...session.runtime, status: "running", health: null },
        busy: false,
        ready: false,
        now: new Date(),
        onAction: vi.fn(),
        closing: false,
        pendingAction: null,
      }),
    );

    expect(markup).toContain("<dt>端口</dt><dd>未配置</dd>");
    expect(markup).toContain("<dt>HTTP</dt><dd>未配置</dd>");
    expect(markup).toContain("未配置检查");
  });

  it("disables lifecycle controls and names the pending request without changing backend status", () => {
    const markup = renderToStaticMarkup(
      createElement(SessionHeader, {
        config: session.config,
        runtime: session.runtime,
        busy: false,
        ready: true,
        now: new Date(),
        onAction: vi.fn(),
        closing: false,
        pendingAction: "restart",
      }),
    );

    expect(markup).toContain("正在重启…");
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*正在重启…[\s\S]*<\/button>/);
    expect(markup).toContain(">Ready<");
  });

  it("keeps stop-pending feedback while the runtime snapshot is stopped", () => {
    const markup = renderToStaticMarkup(
      createElement(SessionHeader, {
        config: session.config,
        runtime: { ...session.runtime, status: "stopped" },
        busy: false,
        ready: false,
        now: new Date(),
        onAction: vi.fn(),
        closing: false,
        pendingAction: "stop",
      }),
    );

    expect(markup).toContain("正在停止…");
    expect(markup).toContain(">Stopped<");
    expect(markup).not.toContain("正在重启…");
  });
});
