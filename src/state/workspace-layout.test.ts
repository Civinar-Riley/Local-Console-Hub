import { describe, expect, it } from "vitest";
import {
  createDefaultWorkspaceLayout,
  isRunningLaunch,
  isWorkspaceLayout,
  requestedSessionId,
  usedLaunchSessionIds,
} from "./workspace-layout";
import { FIXTURE_SESSIONS } from "./fixtures";

describe("workspace layout", () => {
  it("provides defaults that preserve the collapsed external port list", () => {
    expect(createDefaultWorkspaceLayout()).toEqual({
      sessionOrder: [],
      collapsedGroupIds: ["port:external"],
      selectedSessionId: null,
      lastLaunchSessionIds: [],
    });
  });

  it("accepts opaque nonempty collapse ids and validates stable session ids without duplicates", () => {
    const valid = {
      sessionOrder: ["app_1", "terminal-2"],
      collapsedGroupIds: ["scene:folder:one", "port:external"],
      selectedSessionId: "app_1",
      lastLaunchSessionIds: ["terminal-2"],
    };
    expect(isWorkspaceLayout(valid)).toBe(true);
    for (const invalid of [
      { ...valid, sessionOrder: ["app_1", "app_1"] },
      { ...valid, collapsedGroupIds: ["scene:one", "scene:one"] },
      { ...valid, collapsedGroupIds: [""] },
      { ...valid, selectedSessionId: "unknown id" },
      { ...valid, lastLaunchSessionIds: ["con"] },
    ]) {
      expect(isWorkspaceLayout(invalid)).toBe(false);
    }
  });

  it("accepts well-formed session deep links without fixture membership filtering", () => {
    expect(requestedSessionId("#session=real_backend_id")).toBe("real_backend_id");
    expect(requestedSessionId("#session=bad%20id")).toBeNull();
    expect(requestedSessionId("#session=bad.id")).toBeNull();
    expect(requestedSessionId(null)).toBeNull();
  });

  it("tracks only stable, confirmed running sessions and starts a visit's set on first success", () => {
    const base = FIXTURE_SESSIONS[0]!;
    const session = (id: string, overrides: Partial<typeof base.runtime> = {}) => ({
      ...base,
      config: { ...base.config, id, temporary: false },
      runtime: { ...base.runtime, status: "running" as const, ...overrides },
    });
    const running = session("already-running");
    const unconfirmed = session("waiting-service", {
      launch: {
        entryPid: null,
        entryExitCode: null,
        entryEnded: true,
        serviceState: "waiting",
        members: [],
        reason: "waiting",
        waitSeconds: 10,
      },
    });
    const temporary = {
      ...session("temporary"),
      config: { ...session("temporary").config, temporary: true },
    };
    expect(isRunningLaunch(running)).toBe(true);
    expect(isRunningLaunch(unconfirmed)).toBe(false);
    expect(isRunningLaunch(temporary)).toBe(false);
    expect(usedLaunchSessionIds(null, "new-success", [running, unconfirmed, temporary])).toEqual([
      "already-running",
      "new-success",
    ]);
    expect(usedLaunchSessionIds(["first"], "second", [])).toEqual(["first", "second"]);
    expect(usedLaunchSessionIds(["first"], "first", [])).toEqual(["first"]);
  });
});
