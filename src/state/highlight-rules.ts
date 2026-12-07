import type {
  HighlightRule,
  HighlightSessionOverrides,
  UiPreferences,
} from "../types/ui-preferences";

export const RULE_MATCH_LIMIT = 2000;

export function createDefaultUiPreferences(): UiPreferences {
  const defaults = [
    ["builtin-error", "ERROR"],
    ["builtin-fatal", "FATAL"],
    ["builtin-traceback", "Traceback"],
    ["builtin-exception", "Exception"],
    ["builtin-error-cn", "错误"],
    ["builtin-failure-cn", "失败"],
  ];
  return {
    schemaVersion: 1,
    rules: defaults.map(([id, text]) => ({
      id,
      text,
      enabled: true,
      caseSensitive: false,
      emphasis: "match",
    })),
    sessions: {},
    sceneRunReadiness: { enabled: false, timeoutSeconds: 120 },
  };
}

export function effectiveHighlightRules(
  preferences: UiPreferences,
  sessionId: string,
  overrides: HighlightSessionOverrides | undefined = preferences.sessions[sessionId],
): HighlightRule[] {
  const disabled = new Set(overrides?.disabledGlobalRuleIds ?? []);
  return [
    ...preferences.rules.filter((rule) => rule.enabled && !disabled.has(rule.id)),
    ...(overrides?.rules ?? []).filter((rule) => rule.enabled),
  ];
}

/** Offsets refer to the original text, never a lowercased or decorated copy. */
export interface RuleMatch {
  start: number;
  end: number;
  ruleId: string;
  emphasis: HighlightRule["emphasis"];
}

export interface RuleMatchResult {
  matches: RuleMatch[];
  limited: boolean;
}

/** Merge literal matches in text order without collecting unbounded results. */
export function findRuleMatches(
  text: string,
  rules: readonly HighlightRule[],
  maxMatches = RULE_MATCH_LIMIT,
): RuleMatchResult {
  if (!text || maxMatches < 1) return { matches: [], limited: false };
  const cursors = rules
    .filter((rule) => rule.enabled && rule.text.length > 0)
    .map((rule) => {
      const escaped = rule.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = new RegExp(escaped, rule.caseSensitive ? "gu" : "giu");
      return { rule, pattern, next: pattern.exec(text) };
    });
  const matches: RuleMatch[] = [];
  while (matches.length <= maxMatches) {
    let earliest: (typeof cursors)[number] | undefined;
    for (const cursor of cursors) {
      if (cursor.next && (!earliest?.next || cursor.next.index < earliest.next.index)) {
        earliest = cursor;
      }
    }
    if (!earliest?.next) break;
    matches.push({
      start: earliest.next.index,
      end: earliest.next.index + earliest.next[0].length,
      ruleId: earliest.rule.id,
      emphasis: earliest.rule.emphasis,
    });
    earliest.next = earliest.pattern.exec(text);
  }
  return { matches: matches.slice(0, maxMatches), limited: matches.length > maxMatches };
}

export interface RuleHighlightRange {
  start: number;
  end: number;
}

/** A line rule changes only its display range; its navigation hit stays literal. */
export function ruleHighlightRanges(
  text: string,
  matches: readonly RuleMatch[],
): RuleHighlightRange[] {
  const ranges = matches
    .map((match) => {
      if (match.emphasis === "match") return { start: match.start, end: match.end };
      const start = match.start === 0 ? 0 : text.lastIndexOf("\n", match.start - 1) + 1;
      const nextLine = text.indexOf("\n", Math.max(match.start, match.end - 1));
      return { start, end: nextLine < 0 ? text.length : Math.max(nextLine, match.end) };
    })
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: RuleHighlightRange[] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}
