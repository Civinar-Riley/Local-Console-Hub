import { isValidElement, type ReactElement, type ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { findRuleMatches } from "../../state/highlight-rules";
import { findTextMatches } from "../../state/log-content";
import type { HighlightRule } from "../../types/ui-preferences";
import HighlightedLogText from "./HighlightedLogText";

type Props = { children?: ReactNode; [key: string]: unknown };
function nodes(value: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!isValidElement<Props>(value)) return [];
  return [value, ...nodes(value.props.children)];
}
function textOf(value: ReactNode): string {
  if (Array.isArray(value)) return value.map(textOf).join("");
  if (typeof value === "string" || typeof value === "number") return String(value);
  return isValidElement<Props>(value) ? textOf(value.props.children) : "";
}
function rule(text: string, emphasis: "line" | "match" = "match"): HighlightRule {
  return { id: text, text, enabled: true, caseSensitive: false, emphasis };
}

describe("combined log text highlights", () => {
  it("preserves every character when search overlaps word and line rules", () => {
    const text = "中文 ERROR [bad]\nnot an error\n😀 end";
    const rules = [rule("ERROR"), rule("ERR"), rule("bad", "line")];
    const ruleMatches = findRuleMatches(text, rules).matches;
    const tree = HighlightedLogText({
      text,
      matches: findTextMatches(text, "R ["),
      selected: 0,
      ruleMatches,
      selectedRule: 1,
    });
    expect(textOf(tree)).toBe(text);
    expect(nodes(tree).filter((node) => node.props["data-rule-match"] !== undefined)).toHaveLength(
      ruleMatches.length,
    );
    expect(nodes(tree).filter((node) => node.props["data-match"] === 0)).toHaveLength(1);
    expect(nodes(tree).some((node) => node.type === "mark")).toBe(true);
    expect(
      nodes(tree).some((node) =>
        String(node.props.className).includes("log-content__rule--current"),
      ),
    ).toBe(true);
  });

  it("keeps separate anchors for multiple rules starting at the same character", () => {
    const text = "error";
    const tree = HighlightedLogText({
      text,
      matches: [],
      selected: 0,
      ruleMatches: findRuleMatches(text, [rule("error"), rule("err")]).matches,
      selectedRule: 0,
    });
    expect(textOf(tree)).toBe(text);
    expect(
      nodes(tree)
        .filter((node) => node.props["data-rule-match"] !== undefined)
        .map((node) => node.props["data-rule-match"]),
    ).toEqual([0, 1]);
  });

  it("removes permanent decoration immediately while retaining search and raw text", () => {
    const text = "ERROR <tag> & failure\n";
    const tree = HighlightedLogText({
      text,
      matches: findTextMatches(text, "ERROR"),
      selected: 0,
      ruleMatches: [],
      selectedRule: 0,
    });
    expect(textOf(tree)).toBe(text);
    expect(nodes(tree).some((node) => node.props["data-match"] === 0)).toBe(true);
    expect(
      nodes(tree).some((node) => String(node.props.className).includes("log-content__rule")),
    ).toBe(false);
  });
});
