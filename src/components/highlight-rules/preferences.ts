import { isSceneGroups } from "../../state/scene-groups";
import { isSceneRunReadinessPreference } from "../../state/scene-readiness";
import { isWorkspaceLayout } from "../../state/workspace-layout";
import type {
  HighlightRule,
  HighlightSessionOverrides,
  UiPreferences,
  UiPreferencesError,
} from "../../types/ui-preferences";

export type HighlightRulesTarget =
  { scope: "global" } | { scope: "session"; sessionId: string; name: string; temporary: boolean };

export type HighlightRulesSaveOutcome =
  { ok: true; persistence: "disk" | "memory" } | { ok: false; message: string };

export const MAX_HIGHLIGHT_RULES = 64;
export const MAX_HIGHLIGHT_TEXT = 256;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Array.from(value).length <= 128;
}

function isHighlightRule(value: unknown): value is HighlightRule {
  return (
    record(value) &&
    validId(value.id) &&
    typeof value.text === "string" &&
    value.text.trim().length > 0 &&
    Array.from(value.text).length <= MAX_HIGHLIGHT_TEXT &&
    typeof value.enabled === "boolean" &&
    typeof value.caseSensitive === "boolean" &&
    (value.emphasis === "match" || value.emphasis === "line")
  );
}

export function isHighlightRules(value: unknown): value is HighlightRule[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_HIGHLIGHT_RULES &&
    value.every(isHighlightRule) &&
    new Set(value.map((rule) => rule.id)).size === value.length
  );
}

export function isHighlightSessionOverrides(value: unknown): value is HighlightSessionOverrides {
  return (
    record(value) &&
    isHighlightRules(value.rules) &&
    Array.isArray(value.disabledGlobalRuleIds) &&
    value.disabledGlobalRuleIds.every((id) => typeof id === "string") &&
    new Set(value.disabledGlobalRuleIds).size === value.disabledGlobalRuleIds.length
  );
}

/** Validate the entire IPC reply before any part becomes the app's preferences. */
export function isUiPreferences(value: unknown): value is UiPreferences {
  return (
    record(value) &&
    value.schemaVersion === 1 &&
    isHighlightRules(value.rules) &&
    record(value.sessions) &&
    Object.values(value.sessions).every(isHighlightSessionOverrides) &&
    (value.groups === undefined || isSceneGroups(value.groups)) &&
    (value.sceneRunReadiness === undefined ||
      isSceneRunReadinessPreference(value.sceneRunReadiness)) &&
    (value.layout === undefined || isWorkspaceLayout(value.layout))
  );
}

export function preferencesError(error: unknown, fallback: string): string {
  if (record(error) && typeof error.operation === "string" && typeof error.message === "string") {
    return (error as unknown as UiPreferencesError).message || fallback;
  }
  if (error instanceof Error) return error.message || fallback;
  return typeof error === "string" && error.length > 0 ? error : fallback;
}

export function copyOverrides(value?: HighlightSessionOverrides): HighlightSessionOverrides {
  return {
    disabledGlobalRuleIds: [...(value?.disabledGlobalRuleIds ?? [])],
    rules: (value?.rules ?? []).map((rule) => ({ ...rule })),
  };
}

export function validateRulesDraft(draft: HighlightSessionOverrides): string | null {
  if (draft.rules.length > MAX_HIGHLIGHT_RULES) return "每个范围最多 64 条规则。";
  const ids = new Set<string>();
  for (const [index, rule] of draft.rules.entries()) {
    if (!validId(rule.id) || ids.has(rule.id))
      return "规则标识必须非空、唯一，且不超过 128 个字符。";
    ids.add(rule.id);
    if (rule.text.trim().length === 0) return `第 ${index + 1} 条规则的关键词不能为空白。`;
    if (Array.from(rule.text).length > MAX_HIGHLIGHT_TEXT) {
      return `第 ${index + 1} 条规则的关键词最多 256 个字符。`;
    }
  }
  return isHighlightSessionOverrides(draft) ? null : "规则内容无法识别，请检查后重试。";
}
