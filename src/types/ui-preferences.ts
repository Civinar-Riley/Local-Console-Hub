export interface HighlightRule {
  id: string;
  text: string;
  enabled: boolean;
  caseSensitive: boolean;
  emphasis: "match" | "line";
}

export interface HighlightSessionOverrides {
  disabledGlobalRuleIds: string[];
  rules: HighlightRule[];
}

export interface SceneGroup {
  id: string;
  name: string;
  sessionIds: string[];
}

export interface WorkspaceLayout {
  sessionOrder: string[];
  collapsedGroupIds: string[];
  selectedSessionId: string | null;
  lastLaunchSessionIds: string[];
}

export interface UiPreferences {
  schemaVersion: 1;
  rules: HighlightRule[];
  sessions: Record<string, HighlightSessionOverrides>;
  /** Absence preserves legacy backup behavior; [] explicitly clears groups. */
  groups?: SceneGroup[];
  /** Missing on legacy files; workspace-specific and still schemaVersion 1. */
  layout?: WorkspaceLayout;
}

export interface UiPreferencesError {
  operation: string;
  message: string;
}
