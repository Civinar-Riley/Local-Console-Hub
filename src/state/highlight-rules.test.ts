import { describe, expect, it } from "vitest";
import type { HighlightRule } from "../types/ui-preferences";
import {
  createDefaultUiPreferences,
  effectiveHighlightRules,
  findRuleMatches,
  ruleHighlightRanges,
} from "./highlight-rules";

function rule(text: string, extra: Partial<HighlightRule> = {}): HighlightRule {
  return { id: text, text, enabled: true, caseSensitive: false, emphasis: "match", ...extra };
}

describe("highlight rule matching", () => {
  it("creates independent defaults without resurrecting deleted builtins", () => {
    const first = createDefaultUiPreferences();
    const second = createDefaultUiPreferences();
    expect(first.rules.map((item) => item.text)).toEqual([
      "ERROR",
      "FATAL",
      "Traceback",
      "Exception",
      "错误",
      "失败",
    ]);
    first.rules.splice(0, 1);
    expect(
      effectiveHighlightRules(first, "service").some((item) => item.id === "builtin-error"),
    ).toBe(false);
    expect(second.rules).toHaveLength(6);
  });

  it("applies only the target application's overrides and permits the same id across scopes", () => {
    const preferences = createDefaultUiPreferences();
    preferences.rules[1].enabled = false;
    preferences.sessions.a = {
      disabledGlobalRuleIds: ["builtin-error", "removed-rule"],
      rules: [rule("local", { id: "builtin-error" }), rule("hidden", { enabled: false })],
    };
    expect(effectiveHighlightRules(preferences, "a").map((item) => item.text)).toEqual([
      "Traceback",
      "Exception",
      "错误",
      "失败",
      "local",
    ]);
    expect(effectiveHighlightRules(preferences, "b").map((item) => item.text)).toContain("ERROR");
    expect(
      effectiveHighlightRules(preferences, "a", { disabledGlobalRuleIds: [], rules: [] }).map(
        (item) => item.text,
      ),
    ).toContain("ERROR");
  });

  it("escapes regex punctuation and preserves original UTF16 offsets with unicode case folding", () => {
    const text = "İ😀 中文 [x].* ERROR error K";
    const result = findRuleMatches(text, [rule("[x].*"), rule("ERROR"), rule("K")]);
    expect(result.matches.map((match) => text.slice(match.start, match.end))).toEqual([
      "[x].*",
      "ERROR",
      "error",
      "K",
    ]);
    expect(result.matches[0].start).toBe(text.indexOf("[x]"));
    expect(findRuleMatches(text, [rule("ERROR", { caseSensitive: true })]).matches).toHaveLength(1);
    expect(findRuleMatches(text, [rule("中文", { enabled: false }), rule("")]).matches).toEqual([]);
  });

  it("takes the earliest matches across rules and distinguishes the exact cap", () => {
    const rules = [rule("late"), rule("early")];
    expect(findRuleMatches("early late early late", rules, 2)).toEqual({
      matches: [
        { start: 0, end: 5, ruleId: "early", emphasis: "match" },
        { start: 6, end: 10, ruleId: "late", emphasis: "match" },
      ],
      limited: true,
    });
    expect(findRuleMatches("early late", rules, 2).limited).toBe(false);
    expect(findRuleMatches("x".repeat(2000), [rule("x")]).limited).toBe(false);
    expect(findRuleMatches("x".repeat(2001), [rule("x")]).limited).toBe(true);
  });

  it("keeps overlaps navigable while merging display ranges", () => {
    const text = "ERROR: error\nnext failure\nlast";
    const matches = findRuleMatches(text, [
      rule("ERROR"),
      rule("ERR", { id: "short" }),
      rule("failure", { emphasis: "line" }),
    ]).matches;
    expect(matches.slice(0, 2).map((match) => match.start)).toEqual([0, 0]);
    expect(ruleHighlightRanges(text, matches)).toEqual([
      { start: 0, end: 5 },
      { start: 7, end: 12 },
      { start: 13, end: 25 },
    ]);
  });

  it("expands full lines without absorbing a neighbor at newline boundaries", () => {
    expect(
      ruleHighlightRanges(
        "one\nerror\ntail",
        findRuleMatches("one\nerror\ntail", [rule("error", { emphasis: "line" })]).matches,
      ),
    ).toEqual([{ start: 4, end: 9 }]);
    expect(
      ruleHighlightRanges(
        "error\ntail",
        findRuleMatches("error\ntail", [rule("error", { emphasis: "line" })]).matches,
      ),
    ).toEqual([{ start: 0, end: 5 }]);
    expect(
      ruleHighlightRanges(
        "a\nword\nlast",
        findRuleMatches("a\nword\nlast", [rule("word\nlast", { emphasis: "line" })]).matches,
      ),
    ).toEqual([{ start: 2, end: 11 }]);
  });
});
