export type SceneAction = "start" | "stop";
export type SceneItemStatus =
  "pending" | "running" | "success" | "skipped" | "failed" | "cancelled";

/** The executor answers only after the command and any user confirmation settle. */
export interface SceneItemOutcome {
  status: Exclude<SceneItemStatus, "pending" | "running">;
  message?: string;
}

export interface SceneRunTarget {
  groupId: string;
  groupName: string;
  sessionIds: readonly string[];
}

export interface SceneRunItem {
  sessionId: string;
  name: string;
  status: SceneItemStatus;
  message?: string;
}

/** A UI record of command outcomes; session runtime remains registry/event truth. */
export interface SceneRun {
  groupId: string;
  groupName: string;
  action: SceneAction;
  items: readonly SceneRunItem[];
  running: boolean;
  cancelRequested: boolean;
}
