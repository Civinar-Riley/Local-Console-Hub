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

export interface UiPreferences {
  schemaVersion: 1;
  rules: HighlightRule[];
  sessions: Record<string, HighlightSessionOverrides>;
}

export interface UiPreferencesError {
  operation: string;
  message: string;
}
