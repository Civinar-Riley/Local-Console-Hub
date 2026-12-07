import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  commandContainsDirectory,
  isConfigRelocationPreview,
  type ConfigRelocationPreview,
} from "../../types/config-relocation";
import RelocateApplicationDialog from "./RelocateApplicationDialog";

const preview: ConfigRelocationPreview = {
  originalConfig: "sessions: []",
  index: 1,
  sessionId: "moved",
  name: "Moved service",
  cwd: "E:/old/app",
  command: 'node "E:/old/app/server.js"',
  sessionType: "service",
  initialCommand: null,
};

function render(value = preview) {
  return renderToStaticMarkup(
    createElement(RelocateApplicationDialog, {
      preview: value,
      onPickDirectory: async () => null,
      onSubmit: async () => undefined,
      onClose: () => undefined,
    }),
  );
}

describe("relocating an application", () => {
  it("shows the original identity and command without silently rewriting paths", () => {
    const markup = render();
    expect(markup).toContain("moved");
    expect(markup).toContain("E:/old/app/server.js");
    expect(markup).toContain("命令中仍包含原工作目录");
    expect(markup).toContain('type="submit" disabled=""');
    expect(markup).toContain("我已检查并确认启动命令中的路径");
  });

  it("lets a terminal repair both its shell and initial command", () => {
    const markup = render({
      ...preview,
      sessionType: "terminal",
      command: "pwsh",
      initialCommand: "npm run dev",
    });
    expect(markup).toContain("Shell 启动命令");
    expect(markup).toContain("初始命令");
    expect(markup).toContain("npm run dev");
  });

  it("recognizes the old directory across Windows slash and case spelling", () => {
    expect(commandContainsDirectory('node "E:\\OLD\\app\\server.js"', preview.cwd)).toBe(true);
    expect(commandContainsDirectory("node server.js", preview.cwd)).toBe(false);
    expect(commandContainsDirectory("node server.js", "")).toBe(false);
  });

  it("rejects malformed or misidentified repair previews", () => {
    expect(isConfigRelocationPreview(preview)).toBe(true);
    for (const invalid of [
      null,
      {},
      { ...preview, index: 0 },
      { ...preview, sessionType: "unknown" },
      { ...preview, initialCommand: 3 },
    ]) {
      expect(isConfigRelocationPreview(invalid)).toBe(false);
    }
  });
});
