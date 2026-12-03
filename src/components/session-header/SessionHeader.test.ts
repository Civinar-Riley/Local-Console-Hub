import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FIXTURE_SESSIONS } from "../../state/fixtures";
import SessionHeader from "./SessionHeader";

const session = FIXTURE_SESSIONS[0];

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
    const button = markup.match(/<button[^>]*>[\s\S]*?<\/button>/g)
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
