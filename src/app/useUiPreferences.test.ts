import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { createDefaultUiPreferences } from "../state/highlight-rules";
import type {
  HighlightRule,
  HighlightSessionOverrides,
  UiPreferences,
} from "../types/ui-preferences";
import {
  isUiPreferences,
  type HighlightRulesTarget,
} from "../components/highlight-rules/preferences";
import { createUiPreferencesStore } from "./useUiPreferences";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
beforeEach(() => {
  vi.mocked(invoke).mockReset();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function rule(id = "local", text = "ready"): HighlightRule {
  return { id, text, enabled: true, caseSensitive: false, emphasis: "match" };
}
function draft(id = "local", text = "ready"): HighlightSessionOverrides {
  return { disabledGlobalRuleIds: ["builtin-error"], rules: [rule(id, text)] };
}
function session(sessionId: string, temporary = false): HighlightRulesTarget {
  return { scope: "session", sessionId, name: sessionId, temporary };
}
function host() {
  return {
    read: vi.fn(async (): Promise<unknown> => createDefaultUiPreferences()),
    save: vi.fn(async (preferences: UiPreferences): Promise<unknown> => preferences),
  };
}
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe("UI preferences reply validation", () => {
  it("validates both levels, version, duplicate IDs, booleans and emphasis", () => {
    const defaults = createDefaultUiPreferences();
    expect(defaults.sceneRunReadiness).toEqual({ enabled: false, timeoutSeconds: 120 });
    expect(isUiPreferences(defaults)).toBe(true);
    expect(isUiPreferences({ ...defaults, sceneRunReadiness: undefined })).toBe(true);
    for (const bad of [
      null,
      [],
      {},
      { ...defaults, schemaVersion: 2 },
      { ...defaults, sessions: [] },
      { ...defaults, rules: [rule(), rule()] },
      { ...defaults, rules: [{ ...rule(), id: "" }] },
      { ...defaults, rules: [{ ...rule(), text: " \n\t" }] },
      { ...defaults, rules: [{ ...rule(), enabled: "true" }] },
      { ...defaults, rules: [{ ...rule(), caseSensitive: 0 }] },
      { ...defaults, rules: [{ ...rule(), emphasis: "error" }] },
      { ...defaults, sessions: { app: { rules: [] } } },
      { ...defaults, sessions: { app: { rules: [], disabledGlobalRuleIds: [1] } } },
      { ...defaults, sessions: { app: { rules: [], disabledGlobalRuleIds: ["a", "a"] } } },
      { ...defaults, sessions: { app: { ...draft(), rules: [rule(), rule()] } } },
      { ...defaults, sceneRunReadiness: { enabled: true, timeoutSeconds: 4 } },
      { ...defaults, sceneRunReadiness: { enabled: false, timeoutSeconds: 301 } },
      { ...defaults, sceneRunReadiness: { enabled: "yes", timeoutSeconds: 120 } },
    ])
      expect(isUiPreferences(bad)).toBe(false);
  });

  it("counts Unicode characters and enforces the 64-rule limit separately per scope", () => {
    const defaults = createDefaultUiPreferences();
    const unicode = rule("😀".repeat(128), "😀".repeat(256));
    expect(isUiPreferences({ ...defaults, rules: [unicode] })).toBe(true);
    expect(isUiPreferences({ ...defaults, rules: [{ ...unicode, id: unicode.id + "a" }] })).toBe(
      false,
    );
    expect(
      isUiPreferences({ ...defaults, rules: [{ ...unicode, text: unicode.text + "a" }] }),
    ).toBe(false);
    const rules = Array.from({ length: 64 }, (_, i) => rule(String(i)));
    expect(
      isUiPreferences({
        ...defaults,
        rules,
        sessions: { app: { rules, disabledGlobalRuleIds: [] } },
      }),
    ).toBe(true);
    expect(isUiPreferences({ ...defaults, rules: [...rules, rule("extra")] })).toBe(false);
    expect(
      isUiPreferences({
        ...defaults,
        sessions: { app: { rules: [...rules, rule("extra")], disabledGlobalRuleIds: [] } },
      }),
    ).toBe(false);
  });
});

describe("app-level UI preferences", () => {
  it("serializes group and rule saves without losing either edit", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    const firstReply = deferred<unknown>();
    ipc.save.mockReturnValueOnce(firstReply.promise);
    const groups = [{ id: "project", name: "项目", sessionIds: ["app"] }];
    const savingGroups = store.saveGroups(groups);
    const savingRules = store.save({ scope: "global" }, draft("new-rule"));
    groups[0].sessionIds.push("later-edit");
    await flush();
    firstReply.resolve(ipc.save.mock.calls[0][0]);
    expect(await savingGroups).toEqual({ ok: true });
    await savingRules;
    expect(store.getSnapshot().preferences.groups).toEqual([
      { id: "project", name: "项目", sessionIds: ["app"] },
    ]);
    expect(store.getSnapshot().preferences.rules).toEqual(draft("new-rule").rules);
    expect(ipc.save.mock.calls[1][0].groups).toEqual(store.getSnapshot().preferences.groups);
  });

  it("keeps group drafts unapplied on a failed save and preserves explicit empty groups", async () => {
    const ipc = host();
    const original = [{ id: "project", name: "项目", sessionIds: ["app"] }];
    ipc.read.mockResolvedValueOnce({ ...createDefaultUiPreferences(), groups: original });
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    ipc.save.mockRejectedValueOnce(new Error("disk unavailable"));
    expect((await store.saveGroups([])).ok).toBe(false);
    expect(store.getSnapshot().preferences.groups).toEqual(original);
    expect(await store.saveGroups([])).toEqual({ ok: true });
    expect(store.getSnapshot().preferences.groups).toEqual([]);
    expect(store.getSnapshot().saving).toBe(0);
  });

  it("persists readiness settings with the group document and rejects invalid timeouts", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    const groups = [{ id: "work", name: "工作", sessionIds: ["app"] }];
    const readiness = { enabled: true, timeoutSeconds: 45 };

    expect(await store.saveGroups(groups, readiness)).toEqual({ ok: true });
    expect(ipc.save).toHaveBeenCalledExactlyOnceWith({
      ...createDefaultUiPreferences(),
      groups,
      sceneRunReadiness: readiness,
    });
    expect(store.getSnapshot().preferences.sceneRunReadiness).toEqual(readiness);

    expect(await store.saveGroups(groups, { enabled: true, timeoutSeconds: 301 })).toMatchObject({
      ok: false,
    });
    expect(ipc.save).toHaveBeenCalledOnce();
  });

  it("refuses group writes before saved preferences have been read", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    expect((await store.saveGroups([])).ok).toBe(false);
    expect(ipc.save).not.toHaveBeenCalled();
  });

  it("serializes imports between saves and merges later edits onto imported preferences", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    const firstReply = deferred<unknown>();
    ipc.save.mockReturnValueOnce(firstReply.promise);
    const first = store.save({ scope: "global" }, draft("before"));
    const imported = { ...createDefaultUiPreferences(), rules: [rule("imported")] };
    const apply = vi.fn(async () => ({ preferences: imported }));
    const importing = store.importPreferences(apply);
    const later = store.save(session("app"), draft("later"));
    await flush();
    expect(apply).not.toHaveBeenCalled();
    firstReply.resolve(ipc.save.mock.calls[0][0]);
    await first;
    await importing;
    await later;
    expect(ipc.save.mock.calls[1][0]).toEqual({ ...imported, sessions: { app: draft("later") } });
    expect(store.getSnapshot().saving).toBe(0);
  });

  it("applies the backend's final imported preferences without a second full-document save", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    const imported = {
      ...createDefaultUiPreferences(),
      layout: {
        sessionOrder: ["selected", "local"],
        collapsedGroupIds: ["scene:work"],
        selectedSessionId: "selected",
        lastLaunchSessionIds: ["selected"],
      },
    };
    const result = await store.importPreferences(async () => ({ preferences: imported }));

    expect(result.preferences).toEqual(imported);
    expect(store.getSnapshot().preferences).toEqual(imported);
    expect(ipc.save).not.toHaveBeenCalled();
  });

  it("merges a queued layout edit with the latest successful rule and group snapshot", async () => {
    const firstReply = deferred<unknown>();
    const ipc = host();
    ipc.save.mockReturnValueOnce(firstReply.promise);
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    const groups = [{ id: "work", name: "工作", sessionIds: ["app"] }];
    const savingGroups = store.saveGroups(groups);
    const savingLayout = store.saveLayout({ sessionOrder: ["app"] });
    await flush();
    expect(ipc.save).toHaveBeenCalledTimes(1);
    firstReply.resolve({ ...ipc.save.mock.calls[0][0], groups });
    await savingGroups;
    expect(await savingLayout).toEqual({ ok: true });
    expect(ipc.save.mock.calls[1][0]).toMatchObject({
      groups,
      layout: {
        sessionOrder: ["app"],
        collapsedGroupIds: ["port:external"],
        selectedSessionId: null,
        lastLaunchSessionIds: [],
      },
    });
  });

  it("does not write layout when the saved preferences could not be read", async () => {
    const ipc = host();
    ipc.read.mockRejectedValueOnce(new Error("读取失败"));
    const store = createUiPreferencesStore(ipc);
    await store.reload();

    expect(await store.saveLayout({ selectedSessionId: "app" })).toEqual({
      ok: false,
      message: "读取失败",
    });
    expect(ipc.save).not.toHaveBeenCalled();
  });

  it("invalidates pending reads on import and continues saving after a failed import", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    const stale = deferred<unknown>();
    ipc.read.mockReturnValueOnce(stale.promise);
    const reading = store.reload();
    const imported = { ...createDefaultUiPreferences(), rules: [rule("imported")] };
    await store.importPreferences(async () => ({ preferences: imported }));
    stale.resolve(createDefaultUiPreferences());
    await reading;
    expect(store.getSnapshot().preferences).toEqual(imported);
    await expect(
      store.importPreferences(async () => {
        throw new Error("failed import");
      }),
    ).rejects.toThrow("failed import");
    expect((await store.save(session("app"), draft())).ok).toBe(true);
    expect(store.getSnapshot().preferences.rules).toEqual(imported.rules);
  });
  it("resumes an interrupted initial read when a preference import fails", async () => {
    const ipc = host();
    const initial = deferred<unknown>();
    ipc.read.mockReturnValueOnce(initial.promise);
    const store = createUiPreferencesStore(ipc);
    const reading = store.reload();
    await expect(
      store.importPreferences(async () => {
        throw new Error("import refused");
      }),
    ).rejects.toThrow("import refused");
    await flush();
    expect(ipc.read).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot()).toMatchObject({ loaded: true, loading: false, saving: 0 });
    initial.resolve({ ...createDefaultUiPreferences(), rules: [rule("stale")] });
    await reading;
    expect(store.getSnapshot().preferences.rules[0].id).toBe("builtin-error");
  });

  it("uses the specified IPC commands and the preferences argument", async () => {
    const preferences = createDefaultUiPreferences();
    vi.mocked(invoke)
      .mockResolvedValueOnce(preferences)
      .mockResolvedValueOnce({ ...preferences, rules: [rule()] });
    const store = createUiPreferencesStore();
    await store.reload();
    expect(invoke).toHaveBeenNthCalledWith(1, "get_ui_preferences");
    expect(
      await store.save({ scope: "global" }, { rules: [rule()], disabledGlobalRuleIds: [] }),
    ).toEqual({ ok: true, persistence: "disk" });
    expect(invoke).toHaveBeenNthCalledWith(2, "save_ui_preferences", {
      preferences: { ...preferences, rules: [rule()] },
    });
  });

  it("reports a read failure, refuses a disk save, and only clears the error after a valid read", async () => {
    const ipc = host();
    ipc.read.mockRejectedValueOnce({ operation: "get_ui_preferences", message: "偏好文件不可读" });
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    expect(store.getSnapshot().readError).toBe("偏好文件不可读");
    expect(store.getSnapshot().loaded).toBe(false);
    expect(await store.save({ scope: "global" }, draft())).toEqual({
      ok: false,
      message: "偏好文件不可读",
    });
    expect(ipc.save).not.toHaveBeenCalled();
    await store.reload();
    expect(store.getSnapshot().readError).toBeNull();
    expect(store.getSnapshot().loaded).toBe(true);
  });

  it("keeps the last rules and the read error when a later read fails", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    const previous = store.getSnapshot().preferences;
    ipc.read.mockResolvedValueOnce({ schemaVersion: 1, rules: [], sessions: { bad: null } });
    await store.reload();
    expect(store.getSnapshot().preferences).toBe(previous);
    expect(store.getSnapshot().readError).toContain("返回格式无效");
    expect((await store.save(session("saved"), draft())).ok).toBe(false);
    expect(ipc.save).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "ignores an obsolete read success or failure (newest fails: %s)",
    async (newestFails) => {
      const old = deferred<unknown>();
      const recent = deferred<unknown>();
      const ipc = host();
      ipc.read.mockReturnValueOnce(old.promise).mockReturnValueOnce(recent.promise);
      const store = createUiPreferencesStore(ipc);
      const first = store.reload();
      const second = store.reload();
      if (newestFails) recent.reject({ operation: "get_ui_preferences", message: "最新读取失败" });
      else recent.resolve({ ...createDefaultUiPreferences(), rules: [rule("new")] });
      await second;
      if (newestFails) old.resolve(createDefaultUiPreferences());
      else old.reject(new Error("过期失败"));
      await first;
      expect(store.getSnapshot().readError).toBe(newestFails ? "最新读取失败" : null);
      expect(store.getSnapshot().preferences.rules[0].id).toBe(
        newestFails ? "builtin-error" : "new",
      );
    },
  );

  it("leaves the applied rules unchanged on a save failure and allows the same draft to retry", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    const edited = store.draftFor({ scope: "global" });
    edited.rules[0].text = "changed";
    expect(store.getSnapshot().preferences.rules[0].text).toBe("ERROR");
    ipc.save.mockRejectedValueOnce({ operation: "save_ui_preferences", message: "磁盘不可写" });
    expect(await store.save({ scope: "global" }, edited)).toEqual({
      ok: false,
      message: "磁盘不可写",
    });
    expect(edited.rules[0].text).toBe("changed");
    expect(store.getSnapshot().preferences.rules[0].text).toBe("ERROR");
    expect(store.getSnapshot().saving).toBe(0);
    expect(await store.save({ scope: "global" }, edited)).toEqual({
      ok: true,
      persistence: "disk",
    });
    expect(store.getSnapshot().preferences.rules[0].text).toBe("changed");
  });

  it("does not announce a successful save for a malformed reply", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    ipc.save.mockResolvedValueOnce({
      ...createDefaultUiPreferences(),
      rules: [rule("a"), rule("a")],
    });
    expect(await store.save({ scope: "global" }, draft())).toEqual({
      ok: false,
      message: "保存回复格式无效，尚未确认规则已保存。",
    });
    expect(store.getSnapshot().preferences.rules[0].text).toBe("ERROR");
  });

  it("serializes saves, merges unrelated scopes, and freezes queued targets and drafts", async () => {
    const firstReply = deferred<unknown>();
    const ipc = host();
    ipc.save.mockReturnValueOnce(firstReply.promise);
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    const first = store.save(
      { scope: "global" },
      { rules: [rule("global", "FIRST")], disabledGlobalRuleIds: [] },
    );
    const target = session("app-a");
    const edited = draft("app-rule", "SECOND");
    const second = store.save(target, edited);
    if (target.scope === "session") target.sessionId = "app-b";
    edited.rules[0].text = "MUTATED";
    await flush();
    expect(ipc.save).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().saving).toBe(2);
    // A refresh cannot race the disk writer.
    await store.reload();
    expect(ipc.read).toHaveBeenCalledTimes(1);
    firstReply.resolve(ipc.save.mock.calls[0][0]);
    await first;
    await second;
    expect(ipc.save.mock.calls[1][0]).toEqual({
      schemaVersion: 1,
      rules: [rule("global", "FIRST")],
      sessions: { "app-a": draft("app-rule", "SECOND") },
      sceneRunReadiness: { enabled: false, timeoutSeconds: 120 },
    });
    expect(store.getSnapshot().preferences.sessions["app-b"]).toBeUndefined();
    expect(store.getSnapshot().saving).toBe(0);
  });

  it("continues the queue after a rejected save without applying its failed scope", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    ipc.save.mockRejectedValueOnce(new Error("failed"));
    const first = store.save(session("a"), draft("a"));
    const second = store.save(session("b"), draft("b"));
    expect((await first).ok).toBe(false);
    expect((await second).ok).toBe(true);
    expect(store.getSnapshot().preferences.sessions.a).toBeUndefined();
    expect(store.getSnapshot().preferences.sessions.b.rules[0].id).toBe("b");
  });

  it("applies temporary rules in memory, keeps read errors, and never includes them in global disk saves", async () => {
    const ipc = host();
    ipc.read.mockRejectedValueOnce(new Error("读取失败"));
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    const temporary = session("temp", true);
    const edited = draft();
    expect(await store.save(temporary, edited)).toEqual({ ok: true, persistence: "memory" });
    expect(store.getSnapshot().readError).toBe("读取失败");
    expect(store.rulesFor("temp").some((item) => item.id === "builtin-error")).toBe(false);
    expect(store.rulesFor("temp").at(-1)).toEqual(rule());
    expect(store.rulesFor("other").some((item) => item.id === "builtin-error")).toBe(true);
    expect(ipc.save).not.toHaveBeenCalled();
    edited.rules[0].text = "unapplied";
    expect(store.draftFor(temporary).rules[0].text).toBe("ready");
    await store.reload();
    await store.save({ scope: "global" }, { rules: [rule("global")], disabledGlobalRuleIds: [] });
    expect(ipc.save.mock.calls[0][0].sessions.temp).toBeUndefined();
    expect(store.rulesFor("temp").at(-1)?.id).toBe("local");
  });

  it("promotes temporary rules by stable ID only after successful disk persistence", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    await store.save(session("stable-id", true), draft());
    ipc.save.mockRejectedValueOnce(new Error("不可写"));
    expect((await store.save(session("stable-id"), store.draftFor(session("stable-id")))).ok).toBe(
      false,
    );
    expect(store.getSnapshot().temporarySessions["stable-id"]).toEqual(draft());
    await store.save(session("stable-id"), store.draftFor(session("stable-id")));
    expect(store.getSnapshot().temporarySessions["stable-id"]).toBeUndefined();
    expect(store.getSnapshot().preferences.sessions["stable-id"]).toEqual(draft());
  });

  it("keeps a newer temporary edit when an older promotion reply arrives", async () => {
    const ipc = host();
    const store = createUiPreferencesStore(ipc);
    await store.reload();
    await store.save(session("stable", true), draft("old"));
    const reply = deferred<unknown>();
    ipc.save.mockReturnValueOnce(reply.promise);
    const promoting = store.save(session("stable"), store.draftFor(session("stable")));
    await flush();
    await store.save(session("stable", true), draft("new"));
    reply.resolve(ipc.save.mock.calls[0][0]);
    await promoting;
    expect(store.draftFor(session("stable")).rules[0].id).toBe("new");
  });
});
