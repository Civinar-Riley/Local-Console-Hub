import { ruleHighlightRanges, type RuleMatch } from "../../state/highlight-rules";
import type { TextMatch } from "../../state/log-content";

interface HighlightedLogTextProps {
  text: string;
  matches: readonly TextMatch[];
  selected: number;
  ruleMatches: readonly RuleMatch[];
  selectedRule: number;
}

/** Split at shared boundaries so search and permanent rules never duplicate text. */
export default function HighlightedLogText({
  text,
  matches,
  selected,
  ruleMatches,
  selectedRule,
}: HighlightedLogTextProps) {
  const ranges = ruleHighlightRanges(text, ruleMatches);
  const points = new Set([0, text.length]);
  const anchors = new Map<number, number[]>();
  for (const match of matches) {
    points.add(match.start);
    points.add(match.end);
  }
  for (const range of ranges) {
    points.add(range.start);
    points.add(range.end);
  }
  for (const [index, match] of ruleMatches.entries()) {
    points.add(match.start);
    const at = anchors.get(match.start) ?? [];
    at.push(index);
    anchors.set(match.start, at);
  }
  const currentRule = ruleMatches[selectedRule];
  if (currentRule) {
    points.add(currentRule.start);
    points.add(currentRule.end);
  }
  const boundaries = [...points].sort((a, b) => a - b);
  const parts = [];
  let searchIndex = 0;
  let ruleIndex = 0;
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    for (const index of anchors.get(start) ?? []) {
      parts.push(<span key={`anchor-${index}`} data-rule-match={index} />);
    }
    while (matches[searchIndex] && matches[searchIndex].end <= start) searchIndex++;
    while (ranges[ruleIndex] && ranges[ruleIndex].end <= start) ruleIndex++;
    const search = matches[searchIndex];
    const rule = ranges[ruleIndex];
    const isRule = rule && rule.start <= start && start < rule.end;
    const isCurrentRule = currentRule && currentRule.start <= start && start < currentRule.end;
    let part = (
      <span
        key={`text-${start}`}
        className={
          isRule
            ? `log-content__rule${isCurrentRule ? " log-content__rule--current" : ""}`
            : undefined
        }
      >
        {text.slice(start, end)}
      </span>
    );
    if (search && search.start <= start && start < search.end) {
      part = (
        <mark
          key={`search-${start}`}
          data-match={start === search.start ? searchIndex : undefined}
          className={searchIndex === selected ? "log-content__match--current" : undefined}
        >
          {part}
        </mark>
      );
    }
    parts.push(part);
  }
  return <>{parts}</>;
}
