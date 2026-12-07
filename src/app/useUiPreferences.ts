import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { createDefaultUiPreferences, effectiveHighlightRules } from "../state/highlight-rules";
import type {
  HighlightSessionOverrides,
  SceneGroup,
  SceneRunReadinessPreference,
  UiPreferences,
  WorkspaceLayout,
} from "../types/ui-preferences";
import { createDefaultWorkspaceLayout, isWorkspaceLayout } from "../state/workspace-layout";
import {
  copyOverrides,
  isUiPreferences,
  preferencesError,
  validateRulesDraft,
  type HighlightRulesSaveOutcome,
  type HighlightRulesTarget,
} from "../components/highlight-rules/preferences";

interface UiPreferencesHost {
  read: () => Promise<unknown>;
  save: (preferences: UiPreferences) => Promise<unknown>;
}

interface PreferencesSnapshot {
  preferences: UiPreferences;
  temporarySessions: Record<string, HighlightSessionOverrides>;
  loaded: boolean;
  loading: boolean;
  readError: string | null;
  saving: number;
}

const preferencesHost: UiPreferencesHost = {
  read: () => invoke<unknown>("get_ui_preferences"),
  save: (preferences) => invoke<unknown>("save_ui_preferences", { preferences }),
};

/** One store per App. Full-document IPC saves are serialized and merged at execution time. */
export function createUiPreferencesStore(host: UiPreferencesHost = preferencesHost) {
  let snapshot: PreferencesSnapshot = {
    preferences: createDefaultUiPreferences(),
    temporarySessions: {},
    loaded: false,
    loading: false,
    readError: null,
    saving: 0,
  };
  let readRequest = 0;
  let writes: Promise<unknown> = Promise.resolve();
  const listeners = new Set<() => void>();
  const update = (patch: Partial<PreferencesSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };

  const reload = async () => {
    if (snapshot.saving > 0) return;
    const request = ++readRequest;
    update({ loading: true });
    try {
      const raw = await host.read();
      if (request !== readRequest) return;
      if (!isUiPreferences(raw)) throw new Error("高亮偏好返回格式无效，尚未读取已保存规则。");
      update({ preferences: raw, loaded: true, loading: false, readError: null });
    } catch (error) {
      if (request !== readRequest) return;
      update({ loading: false, readError: preferencesError(error, "无法读取高亮偏好。") });
    }
  };

  const save = (
    openedTarget: HighlightRulesTarget,
    editedDraft: HighlightSessionOverrides,
  ): Promise<HighlightRulesSaveOutcome> => {
    const validation = validateRulesDraft(editedDraft);
    if (validation !== null) return Promise.resolve({ ok: false, message: validation });
    // Neither subsequent typing nor a changed selection can alter a queued request.
    const target = { ...openedTarget };
    const draft = copyOverrides(editedDraft);
    if (target.scope === "session" && target.temporary) {
      update({ temporarySessions: { ...snapshot.temporarySessions, [target.sessionId]: draft } });
      return Promise.resolve({ ok: true, persistence: "memory" });
    }
    if (!snapshot.loaded || snapshot.loading || snapshot.readError !== null) {
      return Promise.resolve({
        ok: false,
        message: snapshot.readError ?? "尚未读取已保存规则，请先重试读取。",
      });
    }
    ++readRequest;
    update({ saving: snapshot.saving + 1 });
    const operation = writes.then(async (): Promise<HighlightRulesSaveOutcome> => {
      const preferences: UiPreferences =
        target.scope === "global"
          ? { ...snapshot.preferences, rules: draft.rules }
          : {
              ...snapshot.preferences,
              sessions: { ...snapshot.preferences.sessions, [target.sessionId]: draft },
            };
      try {
        const raw = await host.save(preferences);
        if (!isUiPreferences(raw)) throw new Error("保存回复格式无效，尚未确认规则已保存。");
        const temporarySessions = { ...snapshot.temporarySessions };
        // A newer in-memory edit must not be cleared by an older disk reply.
        if (
          target.scope === "session" &&
          JSON.stringify(temporarySessions[target.sessionId]) === JSON.stringify(draft)
        ) {
          delete temporarySessions[target.sessionId];
        }
        update({ preferences: raw, temporarySessions });
        return { ok: true, persistence: "disk" };
      } catch (error) {
        return { ok: false, message: preferencesError(error, "无法保存高亮偏好；草稿仍在。") };
      } finally {
        update({ saving: snapshot.saving - 1 });
      }
    });
    writes = operation;
    return operation;
  };

  const importPreferences = <T extends { preferences?: UiPreferences }>(
    apply: () => Promise<T>,
  ): Promise<T> => {
    const interruptedRead = snapshot.loading;
    let imported = false;
    ++readRequest;
    update({ saving: snapshot.saving + 1, loading: false });
    const operation = writes.then(async () => {
      try {
        const result = await apply();
        if (result.preferences !== undefined) {
          if (!isUiPreferences(result.preferences)) throw new Error("导入的高亮规则回复格式无效。");
          update({ preferences: result.preferences, loaded: true, readError: null });
          imported = true;
        }
        return result;
      } finally {
        update({ saving: snapshot.saving - 1 });
        if (interruptedRead && !imported && snapshot.saving === 0) void reload();
      }
    });
    writes = operation.catch(() => undefined);
    return operation;
  };

  const saveGroups = (
    groups: SceneGroup[],
    readiness?: SceneRunReadinessPreference,
  ): Promise<{ ok: boolean; message?: string }> => {
    const draft = groups.map((group) => ({ ...group, sessionIds: [...group.sessionIds] }));
    const readinessDraft = readiness === undefined ? undefined : { ...readiness };
    const candidate = {
      ...snapshot.preferences,
      groups: draft,
      ...(readinessDraft === undefined ? {} : { sceneRunReadiness: readinessDraft }),
    };
    if (!isUiPreferences(candidate)) {
      return Promise.resolve({
        ok: false,
        message: "场景分组或就绪等待设置格式无效，请检查后重试。",
      });
    }
    if (!snapshot.loaded || snapshot.loading || snapshot.readError !== null) {
      return Promise.resolve({
        ok: false,
        message: snapshot.readError ?? "尚未读取已保存偏好，请先重试读取。",
      });
    }
    ++readRequest;
    update({ saving: snapshot.saving + 1 });
    const operation = writes.then(async () => {
      try {
        const raw = await host.save({
          ...snapshot.preferences,
          groups: draft,
          ...(readinessDraft === undefined ? {} : { sceneRunReadiness: readinessDraft }),
        });
        if (!isUiPreferences(raw)) throw new Error("保存回复格式无效，尚未确认分组已保存。");
        update({ preferences: raw });
        return { ok: true };
      } catch (error) {
        return { ok: false, message: preferencesError(error, "无法保存场景分组；草稿仍在。") };
      } finally {
        update({ saving: snapshot.saving - 1 });
      }
    });
    writes = operation;
    return operation;
  };

  const saveLayout = (
    patch: Partial<WorkspaceLayout>,
  ): Promise<{ ok: boolean; message?: string }> => {
    // Freeze only the changed fields. Unchanged fields must come from the snapshot
    // when the queued write runs, including any intervening import or layout edit.
    const draft: Partial<WorkspaceLayout> = {
      ...(patch.sessionOrder === undefined ? {} : { sessionOrder: [...patch.sessionOrder] }),
      ...(patch.collapsedGroupIds === undefined
        ? {}
        : { collapsedGroupIds: [...patch.collapsedGroupIds] }),
      ...(patch.selectedSessionId === undefined
        ? {}
        : { selectedSessionId: patch.selectedSessionId }),
      ...(patch.lastLaunchSessionIds === undefined
        ? {}
        : { lastLaunchSessionIds: [...patch.lastLaunchSessionIds] }),
    };
    if (!isWorkspaceLayout({ ...createDefaultWorkspaceLayout(), ...draft })) {
      return Promise.resolve({ ok: false, message: "布局格式无效，请检查会话标识和重复项。" });
    }
    if (!snapshot.loaded || snapshot.loading || snapshot.readError !== null) {
      return Promise.resolve({
        ok: false,
        message: snapshot.readError ?? "尚未读取已保存偏好，请先重试读取。",
      });
    }
    ++readRequest;
    update({ saving: snapshot.saving + 1 });
    const operation = writes.then(async () => {
      try {
        const layout = {
          ...(snapshot.preferences.layout ?? createDefaultWorkspaceLayout()),
          ...draft,
        };
        const raw = await host.save({ ...snapshot.preferences, layout });
        if (!isUiPreferences(raw)) throw new Error("保存回复格式无效，尚未确认布局已保存。");
        update({ preferences: raw });
        return { ok: true };
      } catch (error) {
        return { ok: false, message: preferencesError(error, "无法保存布局。") };
      } finally {
        update({ saving: snapshot.saving - 1 });
      }
    });
    writes = operation;
    return operation;
  };

  const overridesFor = (sessionId: string) =>
    snapshot.temporarySessions[sessionId] ?? snapshot.preferences.sessions[sessionId];

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    reload,
    cancelRead: () => {
      ++readRequest;
    },
    save,
    saveGroups,
    saveLayout,
    importPreferences,
    draftFor(target: HighlightRulesTarget): HighlightSessionOverrides {
      return target.scope === "global"
        ? copyOverrides({ disabledGlobalRuleIds: [], rules: snapshot.preferences.rules })
        : copyOverrides(overridesFor(target.sessionId));
    },
    rulesFor: (sessionId: string) =>
      effectiveHighlightRules(snapshot.preferences, sessionId, overridesFor(sessionId)),
  };
}

export function useUiPreferences() {
  const [store] = useState(() => createUiPreferencesStore());
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => {
    void store.reload();
    return store.cancelRead;
  }, [store]);
  return {
    ...snapshot,
    reload: store.reload,
    save: store.save,
    saveGroups: store.saveGroups,
    saveLayout: store.saveLayout,
    importPreferences: store.importPreferences,
    draftFor: store.draftFor,
    rulesFor: store.rulesFor,
  };
}
