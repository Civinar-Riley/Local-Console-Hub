import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SessionExitNotice, type SessionExitNoticeProps } from "./SessionExitNotice";

function render(overrides: Partial<SessionExitNoticeProps> = {}) {
  return renderToStaticMarkup(
    createElement(SessionExitNotice, {
      name: "后端 API",
      exitCode: 23,
      reason: "服务自行退出。",
      recentOutput: "本次运行的最后一行",
      attempts: 2,
      maxAttempts: 2,
      state: "exhausted",
      onRestart: vi.fn(),
      onCancel: vi.fn(),
      onDismiss: vi.fn(),
      ...overrides,
    }),
  );
}

describe("SessionExitNotice", () => {
  it("keeps the exit evidence and exhausted budget visible with a restart action", () => {
    const html = render();
    expect(html).toContain("退出码：23");
    expect(html).toContain("已用完本轮重试次数，停止自动启动");
    expect(html).toContain("已尝试 2/2 次");
    expect(html).toContain("本次运行的最后一行");
    expect(html).toMatch(/<button[^>]*>重新启动<\/button>/);
    expect(html).not.toContain("取消重试");
  });

  it("offers cancellation while waiting and requires cancelling before hiding the reminder", () => {
    const html = render({ state: "waiting", attempts: 0 });
    expect(html).toContain("取消重试");
    expect(html).toContain("已尝试 0/2 次");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>关闭提醒<\/button>/);
  });

  it("does not invent a successful exit code or output when neither was captured", () => {
    const html = render({ exitCode: null, recentOutput: "", state: "disabled", maxAttempts: 0 });
    expect(html).toContain("退出码：未知");
    expect(html).toContain("本次运行未取得可显示的输出。");
    expect(html).not.toContain("已尝试");
  });
});
