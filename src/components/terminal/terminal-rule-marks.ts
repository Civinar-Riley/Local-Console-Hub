import type { IBuffer, IDecoration, IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { findRuleMatches, ruleHighlightRanges, type RuleMatch } from "../../state/highlight-rules";
import type { HighlightRule } from "../../types/ui-preferences";

/** Separate bounds for retained text, literal hits and physical painted spans. */
export const TERMINAL_RULE_LIMITS = {
  lines: 2_000,
  rows: 5_000,
  text: 1_000_000,
  lineText: 65_536,
  hits: 2_000,
  decorations: 4_000,
} as const;

export interface TerminalRuleState {
  enabled: boolean;
  total: number;
  active: number;
  limited: boolean;
  notice: string | null;
}

export const EMPTY_TERMINAL_RULES: TerminalRuleState = {
  enabled: false,
  total: 0,
  active: -1,
  limited: false,
  notice: null,
};

interface Fragment {
  row: number;
  offset: number;
  length: number;
  endColumn: number;
}

interface LogicalLine {
  row: number;
  text: string;
  fragments: Fragment[];
}

export interface RuleCellSpan {
  row: number;
  column: number;
  width: number;
}

/** Read only xterm's parsed cells; never decode, rewrite or retain PTY chunks. */
export function readTerminalRuleLines(
  buffer: IBuffer,
  columns: number,
  startRow = 0,
  endRow = buffer.length - 1,
): { lines: LogicalLine[]; limited: boolean } {
  const lines: LogicalLine[] = [];
  const cell = buffer.getNullCell();
  const floor = Math.max(startRow, buffer.length - TERMINAL_RULE_LIMITS.rows);
  let remaining = TERMINAL_RULE_LIMITS.text;
  let limited = floor > startRow;
  let end = Math.min(endRow, buffer.length - 1);
  // Newest first, so a long-running process does not freeze its marks at the
  // oldest retained hits. A single overlong logical line is skipped as a unit.
  while (end >= floor && lines.length < TERMINAL_RULE_LIMITS.lines) {
    let start = end;
    while (start > floor && buffer.getLine(start)?.isWrapped) start--;
    if (start === floor && floor > 0 && buffer.getLine(start)?.isWrapped) {
      limited = true;
      break;
    }
    let text = "";
    let overflow = false;
    const fragments: Fragment[] = [];
    for (let row = start; row <= end; row++) {
      const line = buffer.getLine(row);
      if (!line) continue;
      const next = buffer.getLine(row + 1);
      const wraps = next?.isWrapped === true;
      let endColumn = Math.min(columns, line.length);
      const last = line.getCell(endColumn - 1, cell);
      // The unused cell before a wide glyph wraps is layout, not literal text.
      if (
        wraps &&
        last?.getWidth() === 1 &&
        last.getChars() === "" &&
        next?.getCell(0)?.getWidth() === 2
      ) {
        endColumn--;
      }
      if (!wraps) {
        // Preserve printed trailing spaces; only uninitialised cells are padding.
        while (endColumn > 0) {
          const tail = line.getCell(endColumn - 1, cell);
          if (tail?.getWidth() === 0 || tail?.getChars()) break;
          endColumn--;
        }
      }
      const part = line.translateToString(false, 0, endColumn);
      if (text.length + part.length > Math.min(remaining, TERMINAL_RULE_LIMITS.lineText)) {
        overflow = true;
        break;
      }
      fragments.push({ row: row - start, offset: text.length, length: part.length, endColumn });
      text += part;
    }
    if (overflow) limited = true;
    else {
      lines.push({ row: start, text, fragments });
      remaining -= text.length;
    }
    end = start - 1;
    if (remaining === 0) break;
  }
  return { lines, limited: limited || end >= floor };
}

/** Original UTF-16 offsets -> full terminal cells (including combining text). */
export function terminalRuleCells(
  buffer: IBuffer,
  line: LogicalLine,
  start: number,
  end: number,
): RuleCellSpan[] {
  const result: RuleCellSpan[] = [];
  const cell = buffer.getNullCell();
  for (const fragment of line.fragments) {
    if (end <= fragment.offset || start >= fragment.offset + fragment.length) continue;
    const physical = buffer.getLine(line.row + fragment.row);
    let offset = fragment.offset;
    let first = -1;
    let last = 0;
    for (let column = 0; physical && column < fragment.endColumn; column++) {
      const current = physical.getCell(column, cell);
      if (!current || current.getWidth() === 0) continue;
      const next = offset + (current.getChars() || " ").length;
      if (offset < end && next > start) {
        if (first < 0) first = column;
        last = column + current.getWidth();
      }
      offset = next;
      if (offset >= end) break;
    }
    if (first >= 0)
      result.push({ row: line.row + fragment.row, column: first, width: last - first });
  }
  return result;
}

interface PaintedSpan {
  row: number;
  column: number;
  width: number;
  marker: IMarker;
  decoration: IDecoration;
  listener: IDisposable;
  active: boolean;
}

interface CachedLine {
  marker: IMarker;
  line: LogicalLine;
  matches: RuleMatch[];
  limited: boolean;
  paint: PaintedSpan[];
  paintComplete: boolean;
}

interface Hit {
  entry: CachedLine;
  match: RuleMatch;
}

/** No selection or stream-writing methods belong to the rule controller. */
export type RuleTerminal = Pick<
  Terminal,
  | "buffer"
  | "cols"
  | "rows"
  | "registerMarker"
  | "registerDecoration"
  | "onWriteParsed"
  | "onResize"
  | "onRender"
  | "scrollToLine"
>;

export class TerminalRuleMarks {
  private rules: HighlightRule[] = [];
  private cache: CachedLine[] = [];
  private hits: Hit[] = [];
  private current: Hit | undefined;
  private state = { ...EMPTY_TERMINAL_RULES };
  private published: TerminalRuleState | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private unavailable = false;
  private fullRefresh = true;
  private screenAnchor: IMarker | undefined;
  private historyAnchor: IMarker | undefined;
  private readonly subscriptions: IDisposable[];

  constructor(
    private readonly terminal: RuleTerminal,
    rules: readonly HighlightRule[],
    private readonly report: (state: TerminalRuleState) => void,
  ) {
    this.subscriptions = [
      terminal.onWriteParsed(() => this.schedule()),
      terminal.onResize(() => {
        // Markers follow rows, but decoration x/width do not follow reflow.
        // Remove stale geometry immediately; keep text and literal hit caches.
        for (const entry of this.cache) this.clearPaint(entry);
        this.fullRefresh = true;
        this.schedule();
      }),
      terminal.buffer.onBufferChange(() => this.invalidate()),
      terminal.onRender(() => {
        // clear()/reset() can dispose markers without a parsed write event.
        if (
          this.screenAnchor?.isDisposed ||
          this.historyAnchor?.isDisposed ||
          this.cache.some((entry) => entry.marker.isDisposed)
        )
          this.schedule();
      }),
    ];
    this.setRules(rules);
  }

  setRules(rules: readonly HighlightRule[]): void {
    if (this.disposed) return;
    const enabled = rules.filter((rule) => rule.enabled && rule.text.length > 0);
    if (
      enabled.length === this.rules.length &&
      enabled.every((rule, i) => {
        const old = this.rules[i];
        return (
          old.id === rule.id &&
          old.text === rule.text &&
          old.caseSensitive === rule.caseSensitive &&
          old.emphasis === rule.emphasis
        );
      })
    ) {
      this.publish();
      return;
    }
    this.rules = enabled.map((rule) => ({ ...rule }));
    this.invalidate();
  }

  /** Attach/replay and buffer switches must not retain an earlier screen. */
  invalidate(): void {
    if (this.disposed) return;
    this.cancel();
    this.clearCache();
    this.state = { ...EMPTY_TERMINAL_RULES, enabled: this.rules.length > 0 };
    this.updateNotice();
    this.publish();
    this.schedule();
  }

  /** Coalesced output refresh; explicit navigation calls this before scrolling. */
  refresh(): void {
    if (this.disposed) return;
    this.cancel();
    if (!this.rules.length || this.unavailable || this.terminal.buffer.active.type !== "normal") {
      this.clearCache();
      this.updateNotice();
      this.publish();
      return;
    }
    const buffer = this.terminal.buffer.active;
    const full = this.fullRefresh || !this.screenAnchor || this.screenAnchor.isDisposed;
    const floor = Math.max(0, buffer.length - TERMINAL_RULE_LIMITS.rows);
    let dirtyStart = full
      ? floor
      : Math.max(floor, Math.min(buffer.baseY, this.screenAnchor!.line));
    // Only the visible screen is mutable through terminal cursor addressing.
    // Also revisit rows that scrolled off since the last batch, and a wrapped
    // prefix crossing that boundary. Immutable older history is not re-read.
    while (dirtyStart > floor && buffer.getLine(dirtyStart)?.isWrapped) dirtyStart--;
    const scanned = readTerminalRuleLines(buffer, this.terminal.cols, dirtyStart);
    let prefixEnd = -1;
    if (!full && floor === 0 && this.historyAnchor?.isDisposed && dirtyStart > 0) {
      // Trimming can leave only the suffix of the first logical line retained.
      prefixEnd = 0;
      while (prefixEnd + 1 < dirtyStart && buffer.getLine(prefixEnd + 1)?.isWrapped) prefixEnd++;
      const prefix = readTerminalRuleLines(buffer, this.terminal.cols, floor, prefixEnd);
      scanned.lines.push(...prefix.lines);
      scanned.limited ||= prefix.limited;
    }
    const previous = new Map<number, CachedLine>();
    for (const entry of this.cache) {
      if (entry.marker.isDisposed) continue;
      entry.line.row = entry.marker.line;
      previous.set(entry.marker.line, entry);
      if (
        !full &&
        entry.marker.line >= floor &&
        entry.marker.line > prefixEnd &&
        entry.marker.line < dirtyStart
      ) {
        scanned.lines.push(entry.line);
      }
    }
    scanned.lines.sort((a, b) => b.row - a.row);
    const retained = new Set<CachedLine>();
    const next: CachedLine[] = [];
    let remaining = TERMINAL_RULE_LIMITS.hits as number;
    let remainingText = TERMINAL_RULE_LIMITS.text as number;
    // A skipped historical region remains outside coverage until reset/reflow;
    // retain its explicit notice instead of implying a complete zero result.
    let limited = scanned.limited || floor > 0 || (!full && this.state.limited);
    try {
      const candidates: LogicalLine[] = [];
      for (const line of scanned.lines) {
        if (!line.text) continue;
        if (candidates.length >= TERMINAL_RULE_LIMITS.lines || line.text.length > remainingText) {
          limited = true;
          break;
        }
        remainingText -= line.text.length;
        candidates.push(line);
      }
      const candidateRows = new Set(candidates.map((line) => line.row));
      this.cache = this.cache.filter((entry) => {
        if (!entry.marker.isDisposed && candidateRows.has(entry.marker.line)) return true;
        this.disposeEntry(entry);
        return false;
      });
      for (const line of candidates) {
        if (!remaining) {
          limited = true;
          break;
        }
        let entry = previous.get(line.row);
        if (
          entry &&
          entry.line.text === line.text &&
          (!entry.limited || entry.matches.length >= remaining)
        ) {
          // Exact text comparison, no fingerprints. Unchanged logical text is
          // not passed through the matcher again, even when its cells move.
          if (entry.matches.length > remaining) {
            entry.matches = entry.matches.slice(0, remaining);
            entry.limited = true;
            this.clearPaint(entry);
          }
          if (
            entry.line.fragments.length !== line.fragments.length ||
            entry.line.fragments.some((fragment, i) => {
              const other = line.fragments[i];
              return (
                fragment.offset !== other.offset ||
                fragment.length !== other.length ||
                fragment.endColumn !== other.endColumn
              );
            })
          )
            this.clearPaint(entry);
          entry.line = line;
        } else {
          const found = findRuleMatches(line.text, this.rules, remaining);
          if (entry) {
            this.clearPaint(entry);
            entry.line = line;
            entry.matches = found.matches;
            entry.limited = found.limited;
          } else {
            const marker = this.terminal.registerMarker(line.row - buffer.baseY - buffer.cursorY);
            if (!marker || marker.isDisposed) throw new Error("marker unavailable");
            entry = {
              marker,
              line,
              matches: found.matches,
              limited: found.limited,
              paint: [],
              paintComplete: false,
            };
          }
        }
        retained.add(entry);
        next.push(entry);
        remaining -= entry.matches.length;
        limited ||= entry.limited;
      }
      // Dispose old anchors before allocating painted spans for the next view.
      for (const entry of this.cache) if (!retained.has(entry)) this.disposeEntry(entry);
      this.cache = next;
      let budget = TERMINAL_RULE_LIMITS.decorations as number;
      const plans: Array<{ entry: CachedLine; spans: RuleCellSpan[]; complete: boolean }> = [];
      for (const entry of next) {
        if (
          entry.paintComplete &&
          entry.paint.length <= budget &&
          entry.paint.every((span) => !span.marker.isDisposed && !span.decoration.isDisposed)
        ) {
          budget -= entry.paint.length;
          continue;
        }
        const spans: RuleCellSpan[] = [];
        let truncated = false;
        ranges: for (const range of ruleHighlightRanges(entry.line.text, entry.matches)) {
          for (const span of terminalRuleCells(buffer, entry.line, range.start, range.end)) {
            if (spans.length >= budget) {
              truncated = true;
              break ranges;
            }
            spans.push(span);
          }
        }
        limited ||= truncated;
        plans.push({ entry, spans, complete: !truncated });
        budget -= spans.length;
      }
      // Release replaced rectangles before allocating new ones, keeping even
      // an in-flight refresh within the physical decoration/marker budget.
      for (const { entry, spans } of plans)
        if (!this.samePaint(entry, spans)) this.clearPaint(entry);
      for (const { entry, spans, complete } of plans) {
        this.paint(entry, spans);
        entry.paintComplete = complete;
      }
      this.hits = next
        .slice()
        .reverse()
        .flatMap((entry) => entry.matches.map((match) => ({ entry, match })));
      this.state.total = this.hits.length;
      this.state.active = this.hits.findIndex(
        (hit) => hit.entry === this.current?.entry && hit.match === this.current.match,
      );
      if (this.state.active < 0) this.current = undefined;
      this.state.limited = limited;
      this.screenAnchor?.dispose();
      this.historyAnchor?.dispose();
      this.screenAnchor = this.terminal.registerMarker(-buffer.cursorY);
      this.historyAnchor = this.terminal.registerMarker(-buffer.baseY - buffer.cursorY);
      if (!this.screenAnchor || !this.historyAnchor) throw new Error("marker unavailable");
      this.fullRefresh = false;
      this.updateActivePaint();
    } catch {
      // Proposed APIs may be absent or refused by another xterm build. Never
      // substitute selections for persistent marks or change the output stream.
      for (const entry of next) if (!this.cache.includes(entry)) this.disposeEntry(entry);
      this.unavailable = true;
      this.clearCache();
    }
    this.updateNotice();
    this.publish();
  }

  move(direction: 1 | -1): void {
    this.refresh();
    if (this.disposed || !this.hits.length) return;
    let index = this.state.active;
    if (index < 0) {
      const viewport = this.terminal.buffer.active.viewportY;
      if (direction === 1) {
        index = this.hits.findIndex((hit) => this.hitRow(hit) >= viewport);
        if (index < 0) index = 0;
      } else {
        index = this.hits.length - 1;
        for (let i = this.hits.length - 1; i >= 0; i--) {
          if (this.hitRow(this.hits[i]) < viewport + this.terminal.rows) {
            index = i;
            break;
          }
        }
      }
    } else index = (index + direction + this.hits.length) % this.hits.length;
    this.current = this.hits[index];
    this.state.active = index;
    const row = this.hitRow(this.current);
    const viewport = this.terminal.buffer.active.viewportY;
    if (row < viewport || row >= viewport + this.terminal.rows) {
      this.terminal.scrollToLine(Math.max(0, row - Math.floor(this.terminal.rows / 2)));
    }
    this.updateActivePaint();
    this.publish();
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.clearCache();
  }

  private hitRow(hit: Hit): number {
    return (
      terminalRuleCells(
        this.terminal.buffer.active,
        hit.entry.line,
        hit.match.start,
        hit.match.end,
      )[0]?.row ?? hit.entry.marker.line
    );
  }

  private samePaint(entry: CachedLine, spans: RuleCellSpan[]): boolean {
    return (
      entry.paint.length === spans.length &&
      spans.every((span, index) => {
        const old = entry.paint[index];
        return (
          !old.decoration.isDisposed &&
          !old.marker.isDisposed &&
          old.marker.line === span.row &&
          old.column === span.column &&
          old.width === span.width
        );
      })
    );
  }

  private paint(entry: CachedLine, spans: RuleCellSpan[]): void {
    if (
      entry.paint.length === spans.length &&
      spans.every((span, i) => {
        const old = entry.paint[i];
        return (
          !old.decoration.isDisposed &&
          !old.marker.isDisposed &&
          old.marker.line === span.row &&
          old.column === span.column &&
          old.width === span.width
        );
      })
    )
      return;
    this.clearPaint(entry);
    for (const span of spans) {
      const buffer = this.terminal.buffer.active;
      const marker = this.terminal.registerMarker(span.row - buffer.baseY - buffer.cursorY);
      if (!marker || marker.isDisposed) throw new Error("marker unavailable");
      let decoration: IDecoration | undefined;
      try {
        decoration = this.terminal.registerDecoration({
          marker,
          x: span.column,
          width: span.width,
          backgroundColor: "#252a31",
          layer: "bottom",
        });
      } catch (error) {
        marker.dispose();
        throw error;
      }
      if (!decoration) {
        marker.dispose();
        throw new Error("decoration unavailable");
      }
      const painted: PaintedSpan = {
        ...span,
        marker,
        decoration,
        active: false,
        listener: decoration.onRender((element) => {
          element.classList.add("terminal-host__rule-mark");
          element.classList.toggle("terminal-host__rule-mark--active", painted.active);
        }),
      };
      entry.paint.push(painted);
    }
  }

  private updateActivePaint(): void {
    const hit = this.current;
    const active = hit
      ? terminalRuleCells(
          this.terminal.buffer.active,
          hit.entry.line,
          hit.match.start,
          hit.match.end,
        )
      : [];
    for (const entry of this.cache)
      for (const span of entry.paint) {
        span.active =
          hit?.entry === entry &&
          active.some(
            (cell) =>
              cell.row === span.marker.line &&
              cell.column < span.column + span.width &&
              cell.column + cell.width > span.column,
          );
        span.decoration.element?.classList.toggle("terminal-host__rule-mark--active", span.active);
      }
  }

  private clearPaint(entry: CachedLine): void {
    for (const span of entry.paint) {
      span.listener.dispose();
      span.decoration.dispose();
      span.marker.dispose();
    }
    entry.paint = [];
    entry.paintComplete = false;
  }

  private disposeEntry(entry: CachedLine): void {
    this.clearPaint(entry);
    entry.marker.dispose();
  }

  private clearCache(): void {
    this.screenAnchor?.dispose();
    this.historyAnchor?.dispose();
    this.screenAnchor = undefined;
    this.historyAnchor = undefined;
    this.fullRefresh = true;
    for (const entry of this.cache) this.disposeEntry(entry);
    this.cache = [];
    this.hits = [];
    this.current = undefined;
    this.state.total = 0;
    this.state.active = -1;
    this.state.limited = false;
  }

  private updateNotice(): void {
    this.state.notice = !this.rules.length
      ? null
      : this.unavailable
        ? "当前终端不支持文字装饰，文字标记未启用"
        : this.terminal.buffer.active.type !== "normal"
          ? "备用屏暂不支持文字标记，已清除旧标记"
          : this.state.limited
            ? "文字标记已达保留上限，部分内容未标记；可缩小规则范围"
            : null;
  }

  private schedule(): void {
    if (
      this.disposed ||
      !this.rules.length ||
      this.unavailable ||
      this.terminal.buffer.active.type !== "normal" ||
      this.timer !== undefined
    )
      return;
    // A throttle (not a trailing debounce) keeps continuous output progressing.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.refresh();
    }, 120);
  }

  private cancel(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private publish(): void {
    const old = this.published;
    if (
      old &&
      old.enabled === this.state.enabled &&
      old.total === this.state.total &&
      old.active === this.state.active &&
      old.limited === this.state.limited &&
      old.notice === this.state.notice
    )
      return;
    this.published = { ...this.state };
    this.report({ ...this.state });
  }
}
