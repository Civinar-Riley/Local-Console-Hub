import { describe, expect, it } from "vitest";
import { isUiPreferences } from "../components/highlight-rules/preferences";
import { createDefaultUiPreferences } from "./highlight-rules";
import {
  assignSceneGroup,
  isSceneGroups,
  moveSceneGroupMember,
  sceneSessionGroups,
} from "./scene-groups";
import { groupForConfig, sessionsFromLive } from "./session-view";

const groups = [{ id: "work", name: "工作", sessionIds: ["b", "a"] }];
const sessions = sessionsFromLive(
  ["a", "b", "c", "temp"].map((id) => ({
    id,
    name: id,
    sessionType: "terminal" as const,
    display: "internal" as const,
    lifecycle: "managed" as const,
    logging: { mode: "off" as const, source: "none" as const },
    ...(id === "temp" ? { temporary: true } : {}),
  })),
  [],
);

describe("scene groups", () => {
  it("preserves member order, claims once, and keeps ungrouped and temporary sessions", () => {
    const input = [
      { ...groups[0], sessionIds: ["b", "a", "b", "temp"] },
      { id: "other", name: "其他", sessionIds: ["a"] },
    ];
    const result = sceneSessionGroups(sessions, input);
    expect(
      result.map((entry) => [
        entry.sceneId ?? entry.group.id,
        entry.items.map((item) => item.config.id),
      ]),
    ).toEqual([
      ["work", ["b", "a"]],
      ["other", []],
      ["configured", ["c"]],
      ["temporary", ["temp"]],
    ]);
    expect(sessions.map((session) => session.group)).toEqual(
      sessions.map((session) => groupForConfig(session.config)),
    );
  });

  it("searches display rows without changing membership or operation identity", () => {
    const result = sceneSessionGroups(sessions, groups, undefined, "b");
    expect(result[0].sceneId).toBe("work");
    expect(result[0].items.map((item) => item.config.id)).toEqual(["b"]);
    expect(groups[0].sessionIds).toEqual(["b", "a"]);
    expect(
      sceneSessionGroups(sessions, [{ id: "empty", name: "空组", sessionIds: [] }]),
    ).toHaveLength(3);
  });

  it("moves members in the draft and assigns to one group without mutating the source", () => {
    const draft = moveSceneGroupMember(groups, "work", "a", -1);
    expect(draft[0].sessionIds).toEqual(["a", "b"]);
    const assigned = assignSceneGroup(
      [...draft, { id: "next", name: "新组", sessionIds: [] }],
      "a",
      "next",
    );
    expect(assigned.map((group) => group.sessionIds)).toEqual([["b"], ["a"]]);
    expect(assignSceneGroup(assigned, "a", "").map((group) => group.sessionIds)).toEqual([
      ["b"],
      [],
    ]);
    expect(groups[0].sessionIds).toEqual(["b", "a"]);
  });

  it("accepts legacy preferences and preserves absent versus explicitly empty groups", () => {
    const defaults = createDefaultUiPreferences();
    expect(defaults).not.toHaveProperty("groups");
    for (const preferences of [defaults, { ...defaults, groups: [] }, { ...defaults, groups }]) {
      expect(isUiPreferences(preferences)).toBe(true);
    }
    expect(isSceneGroups([{ id: "retained", name: "保留", sessionIds: ["missing-app"] }])).toBe(
      true,
    );
  });

  it("accepts v1 preferences with or without layout and validates present layout values", () => {
    const defaults = createDefaultUiPreferences();
    const layout = {
      sessionOrder: ["saved"],
      collapsedGroupIds: ["scene:work:folder"],
      selectedSessionId: null,
      lastLaunchSessionIds: [],
    };
    expect(isUiPreferences(defaults)).toBe(true);
    expect(isUiPreferences({ ...defaults, layout })).toBe(true);
    expect(
      isUiPreferences({ ...defaults, layout: { ...layout, collapsedGroupIds: ["", ""] } }),
    ).toBe(false);
  });

  it.each(
    [
      [{ id: "中文", name: "工作", sessionIds: [] }],
      [{ id: "a".repeat(129), name: "工作", sessionIds: [] }],
      [{ id: "work", name: " ", sessionIds: [] }],
      [{ id: "work", name: "a".repeat(65), sessionIds: [] }],
      [{ id: "work", name: "工作", sessionIds: ["a", "a"] }],
      [{ id: "work", name: "工作", sessionIds: ["con"] }],
      [{ id: "work", name: "工作", sessionIds: ["_app"] }],
      [{ id: "work", name: "工作", sessionIds: ["a".repeat(65)] }],
      [
        { id: "work", name: "工作", sessionIds: ["a"] },
        { id: "other", name: "其他", sessionIds: ["a"] },
      ],
      Array.from({ length: 33 }, (_, i) => ({ id: `g${i}`, name: "组", sessionIds: [] })),
      [{ id: "work", name: "工作", sessionIds: Array.from({ length: 257 }, (_, i) => `app${i}`) }],
    ].map((invalid) => ({ invalid })),
  )("rejects invalid persistent groups $invalid", ({ invalid }) => {
    expect(isSceneGroups(invalid)).toBe(false);
    expect(isUiPreferences({ ...createDefaultUiPreferences(), groups: invalid })).toBe(false);
  });
});
