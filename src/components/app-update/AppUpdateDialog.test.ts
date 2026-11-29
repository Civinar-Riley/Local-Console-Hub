import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AppUpdate } from "../../app/useAppUpdate";
import AppUpdateDialog from "./AppUpdateDialog";

function render(change: Partial<AppUpdate> = {}, connected = true) {
  const update: AppUpdate = {
    phase: "idle",
    release: null,
    progress: { downloaded: 0, total: null },
    error: null,
    check: vi.fn(),
    download: vi.fn(),
    install: vi.fn(),
    ...change,
  };
  return renderToStaticMarkup(
    createElement(AppUpdateDialog, {
      currentVersion: "0.3.2",
      connected,
      update,
      onClose: vi.fn(),
    }),
  );
}

describe("application update dialog", () => {
  it("keeps installation unavailable until a verified download exists", () => {
    expect(render()).toContain("检查更新");
    expect(render()).not.toContain("停止会话并安装更新");
    expect(render({ phase: "available" })).toContain("下载更新");
    expect(render({ phase: "available" })).not.toContain("停止会话并安装更新");
  });

  it("offers a fresh check after a stale release or installer fails", () => {
    expect(render({ phase: "available", error: "旧下载地址不可用" })).toContain("重新检查");
    expect(render({ phase: "downloaded", error: "安装失败" })).toContain("重新检查");
    expect(render({ phase: "downloading" })).not.toContain("重新检查");
    expect(render({ phase: "installing" })).not.toContain("重新检查");
    expect(render({ phase: "available" }, false)).toMatch(/disabled=""[^>]*>重新检查/);
  });

  it("describes the real shutdown impact before the install confirmation", () => {
    const markup = render({ phase: "downloaded" });
    expect(markup).toContain("停止会话并安装更新");
    expect(markup).toContain("请先保存终端中的工作");
    expect(markup).toContain("临时终端及其运行状态不会恢复");
    expect(markup).toContain("稍后安装");
  });

  it("uses an indeterminate progress bar when the server omits content length", () => {
    const markup = render({ phase: "downloading", progress: { downloaded: 128, total: null } });
    expect(markup).toContain('aria-label="更新下载进度"');
    expect(markup).not.toContain('value="');
    expect(markup).toContain("关闭此窗口后会继续下载");
  });

  it("renders release notes as text and keeps errors visible", () => {
    const markup = render({
      phase: "available",
      release: { currentVersion: "0.3.2", version: "0.4.0", notes: "<script>alert(1)</script>" },
      error: "下载失败，请重试",
    });
    expect(markup).toContain("&lt;script&gt;");
    expect(markup).not.toContain("<script>");
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("下载失败，请重试");
  });

  it("does not offer a working check button in the browser preview", () => {
    const markup = render({}, false);
    expect(markup).toContain("需要在桌面版 Hub 中使用");
    expect(markup).toMatch(/disabled=""[^>]*>检查更新/);
  });
});
