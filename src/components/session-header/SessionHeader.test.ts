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
