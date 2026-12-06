import type { WorkspaceLayout } from "../types/ui-preferences";
import { isValidSessionId } from "./scene-groups";
import type { SessionView } from "./session-view";

export function createDefaultWorkspaceLayout(): WorkspaceLayout {
  return {
    sessionOrder: [],
    collapsedGroupIds: ["port:external"],
    selectedSessionId: null,
    lastLaunchSessionIds: [],
  };
}

function uniqueIds(value: unknown, valid: (id: unknown) => boolean): value is string[] {
  return Array.isArray(value) && value.every(valid) && new Set(value).size === value.length;
}

/** Group IDs are UI identities, not filenames; scene: and port: are valid. */
export function isWorkspaceLayout(value: unknown): value is WorkspaceLayout {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const layout = value as Record<string, unknown>;
  return (
    uniqueIds(layout.sessionOrder, isValidSessionId) &&
    uniqueIds(layout.collapsedGroupIds, (id) => typeof id === "string" && id.trim().length > 0) &&
    (layout.selectedSessionId === null || isValidSessionId(layout.selectedSessionId)) &&
    uniqueIds(layout.lastLaunchSessionIds, isValidSessionId)
  );
}

export function requestedSessionId(hash: string | null): string | null {
  const id = /^#session=([A-Za-z0-9_-]+)$/.exec(hash ?? "")?.[1];
  return isValidSessionId(id) ? id : null;
}

/** A successful command can identify a stable entry before React has rendered its saved config. */
export function isRunningLaunch(session: SessionView): boolean {
  return (
    !session.config.temporary &&
    session.runtime.status === "running" &&
    (!session.runtime.launch || session.runtime.launch.serviceState === "confirmed")
  );
}

/** The first success starts this visit's set. A stopped startup snapshot never clears history. */
export function usedLaunchSessionIds(
  current: readonly string[] | null,
  sessionId: string,
  sessions: readonly SessionView[],
): string[] {
  return [
    ...new Set([
      ...(current ?? sessions.filter(isRunningLaunch).map((session) => session.config.id)),
      sessionId,
    ]),
  ];
}
