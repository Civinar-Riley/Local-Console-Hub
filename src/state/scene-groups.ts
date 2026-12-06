import type { SceneGroup } from "../types/ui-preferences";
import { filterSessions, groupSessions, type SessionGroup } from "./derivations";
import { LIVE_GROUPS, type SessionView, type WorkloadGroup } from "./session-view";

export const MAX_SCENE_GROUPS = 32;
export const MAX_SCENE_MEMBERS = 256;
export const MAX_SCENE_NAME = 64;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value) &&
    !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(value)
  );
}

/** Checks persisted structure without requiring every referenced application to exist. */
export function isSceneGroups(value: unknown): value is SceneGroup[] {
  if (!Array.isArray(value) || value.length > MAX_SCENE_GROUPS) return false;
  const groupIds = new Set<string>();
  const members = new Set<string>();
  for (const group of value) {
    if (
      !record(group) ||
      typeof group.id !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(group.id) ||
      groupIds.has(group.id) ||
      typeof group.name !== "string" ||
      group.name.trim().length === 0 ||
      Array.from(group.name).length > MAX_SCENE_NAME ||
      !Array.isArray(group.sessionIds) ||
      group.sessionIds.length > MAX_SCENE_MEMBERS
    )
      return false;
    groupIds.add(group.id);
    for (const id of group.sessionIds) {
      if (!isValidSessionId(id) || members.has(id)) return false;
      members.add(id);
    }
  }
  return true;
}

export function copySceneGroups(groups: readonly SceneGroup[]): SceneGroup[] {
  return groups.map((group) => ({ ...group, sessionIds: [...group.sessionIds] }));
}

/** Assign once, appending to the new group's declared order. Empty id means ungrouped. */
export function assignSceneGroup(
  groups: readonly SceneGroup[],
  sessionId: string,
  groupId: string,
): SceneGroup[] {
  return groups.map((group) => {
    const sessionIds = group.sessionIds.filter((id) => id !== sessionId);
    if (group.id === groupId) sessionIds.push(sessionId);
    return { ...group, sessionIds };
  });
}

export function moveSceneGroupMember(
  groups: readonly SceneGroup[],
  groupId: string,
  sessionId: string,
  direction: -1 | 1,
): SceneGroup[] {
  return groups.map((group) => {
    if (group.id !== groupId) return { ...group, sessionIds: [...group.sessionIds] };
    const sessionIds = [...group.sessionIds];
    const index = sessionIds.indexOf(sessionId);
    const next = index + direction;
    if (index >= 0 && next >= 0 && next < sessionIds.length) {
      [sessionIds[index], sessionIds[next]] = [sessionIds[next], sessionIds[index]];
    }
    return { ...group, sessionIds };
  });
}

export function validateSceneGroupsDraft(groups: readonly SceneGroup[]): string | null {
  if (groups.length > MAX_SCENE_GROUPS) return "最多创建 32 个场景分组。";
  for (const [index, group] of groups.entries()) {
    if (!group.name.trim()) return `第 ${index + 1} 个分组的名称不能为空。`;
    if (Array.from(group.name.trim()).length > MAX_SCENE_NAME) return "分组名称最多 64 个字符。";
    if (group.sessionIds.length > MAX_SCENE_MEMBERS)
      return `「${group.name.trim()}」最多包含 256 个应用。`;
  }
  return isSceneGroups(groups.map((group) => ({ ...group, name: group.name.trim() })))
    ? null
    : "分组内容无法识别，请检查名称和成员后重试。";
}

/**
 * Resolve membership before searching. Custom groups keep their saved order and
 * claim an application once; temporary terminals always keep their original group.
 * sceneId is the operation target, never the filtered items array.
 */
export function sceneSessionGroups(
  sessions: SessionView[],
  groups: readonly SceneGroup[],
  workloadGroups: readonly WorkloadGroup[] = LIVE_GROUPS,
  query = "",
): SessionGroup[] {
  const byId = new Map(sessions.map((session) => [session.config.id, session]));
  const assigned = new Set<string>();
  const custom = groups
    .map((group): SessionGroup => {
      const items: SessionView[] = [];
      for (const id of group.sessionIds) {
        const session = byId.get(id);
        if (!session || session.config.temporary || assigned.has(id)) continue;
        assigned.add(id);
        items.push(session);
      }
      return {
        group: { id: `scene:${group.id}`, label: group.name, hint: "" },
        sceneId: group.id,
        items: filterSessions(items, query),
      };
    })
    .filter((group) => !query.trim() || group.items.length > 0);
  const remaining = sessions.filter((session) => !assigned.has(session.config.id));
  return [...custom, ...groupSessions(filterSessions(remaining, query), workloadGroups)];
}
