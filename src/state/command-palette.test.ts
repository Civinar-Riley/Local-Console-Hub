import { describe, expect, it } from "vitest";
import { FIXTURE_SESSIONS } from "./fixtures";
import { clampPaletteIndex, movePaletteIndex, paletteCommands } from "./command-palette";

describe("command palette state", () => {
  it("finds a session by its purpose and offers only currently available actions", () => {
    const commands = paletteCommands(FIXTURE_SESSIONS, {
      query: "聊天前端",
      selectedSessionId: "koboldcpp",
      live: true,
    });

    expect(commands.length).toBeGreaterThan(0);
    expect(commands.every((command) => command.sessionId === "sillytavern")).toBe(true);
    expect(commands.find((command) => command.action === "open-url")?.disabledReason).toBeNull();
    expect(
      commands.find((command) => command.action === "open-directory")?.disabledReason,
    ).toBeNull();
    expect(commands.find((command) => command.action === "switch")?.disabledReason).toBeNull();
  });

  it("keeps unavailable targets visible with a reason and gates actions when disconnected", () => {
    const terminal = FIXTURE_SESSIONS.find((session) => session.config.sessionType === "terminal")!;
    const commands = paletteCommands([terminal], {
      selectedSessionId: "other",
      live: false,
    });

    expect(commands.find((command) => command.action === "open-url")?.disabledReason).toBe(
      "未配置网页地址",
    );
    expect(commands.find((command) => command.action === "start")?.disabledReason).toBe(
      "尚未连接到后端",
    );
    expect(commands.find((command) => command.action === "switch")?.disabledReason).toBeNull();
  });

  it("wraps keyboard movement and clamps the active result after filtering", () => {
    expect(movePaletteIndex(0, -1, 3)).toBe(2);
    expect(movePaletteIndex(2, 1, 3)).toBe(0);
    expect(clampPaletteIndex(7, 3)).toBe(2);
    expect(clampPaletteIndex(0, 0)).toBe(0);
  });
});
