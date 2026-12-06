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

export interface UiPreferences {
  schemaVersion: 1;
  rules: HighlightRule[];
  sessions: Record<string, HighlightSessionOverrides>;
  /** Absence preserves legacy backup behavior; [] explicitly clears groups. */
  groups?: SceneGroup[];
}

export interface UiPreferencesError {
  operation: string;
  message: string;
}
