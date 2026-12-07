import type { IBuffer, IBufferRange, IDisposable, Terminal } from "@xterm/xterm";

/** Coordinates and length are terminal cells, not UTF-16 string offsets. */
export interface TerminalSearchMatch {
  row: number;
  column: number;
  length: number;
}

export interface TerminalSearchState {
  open: boolean;
  query: string;
  total: number;
  limited: boolean;
  /** -1 means no search-owned selection (a manual selection may still exist). */
  active: number;
}

export const EMPTY_TERMINAL_SEARCH: TerminalSearchState = {
  open: false,
  query: "",
  total: 0,
  limited: false,
  active: -1,
};

export const TERMINAL_SEARCH_LIMIT = 10_000;

interface SearchFragment {
  row: number;
  offset: number;
  endColumn: number;
  starts?: number[];
  ends?: number[];
}

type SearchBuffer = Pick<IBuffer, "length" | "getLine" | "getNullCell">;

/**
 * Search only parsed, retained cells. ANSI, UTF-8 chunk boundaries, erases and
 * carriage-return rewrites have already been handled by xterm. Soft-wrapped
 * rows form one logical line; a real newline is a search boundary.
 *
 * String offsets are mapped lazily, only for physical rows containing a hit.
 * This keeps the common no-match scan in xterm's fast translateToString path.
 */
export function searchTerminalBuffer(
  buffer: SearchBuffer,
  columns: number,
  query: string,
  // One extra result lets the caller distinguish an exact count from a cap.
  maxMatches = TERMINAL_SEARCH_LIMIT + 1,
): TerminalSearchMatch[] {
  if (!query || columns < 1 || maxMatches < 1) return [];
  // Literal, case-insensitive Unicode matching preserves the original offsets;
  // lowercasing the buffer first would change offsets for characters like İ.
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const matches: TerminalSearchMatch[] = [];
  const cell = buffer.getNullCell();
  let text = "";
  let fragments: SearchFragment[] = [];

  const coordinate = (offset: number, edge: "starts" | "ends"): number | undefined => {
    let low = 0;
    let high = fragments.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fragments[middle].offset <= offset) low = middle;
      else high = middle - 1;
    }
    const fragment = fragments[low];
    if (!fragment) return undefined;
    if (!fragment.starts) {
      const line = buffer.getLine(fragment.row);
      const starts: number[] = [];
      const ends: number[] = [];
      for (let column = 0; line && column < fragment.endColumn; column++) {
        const current = line.getCell(column, cell);
        if (!current || current.getWidth() === 0) continue;
        const width = current.getWidth();
        const chars = current.getChars() || " ";
        for (let unit = 0; unit < chars.length; unit++) {
          starts.push(fragment.row * columns + column);
          ends.push(fragment.row * columns + column + width);
        }
      }
      fragment.starts = starts;
      fragment.ends = ends;
    }
    return fragment[edge]?.[offset - fragment.offset];
  };

  const flush = () => {
    pattern.lastIndex = 0;
    let found: RegExpExecArray | null;
    while ((found = pattern.exec(text)) !== null) {
      const start = coordinate(found.index, "starts");
      const end = coordinate(found.index + found[0].length - 1, "ends");
      if (start === undefined || end === undefined) continue;
      matches.push({
        row: Math.floor(start / columns),
        column: start % columns,
        length: end - start,
      });
      if (matches.length >= maxMatches) break;
    }
    text = "";
    fragments = [];
  };

  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    if (!line.isWrapped) {
      flush();
      if (matches.length >= maxMatches) return matches;
    }
    const next = buffer.getLine(row + 1);
    const wraps = next?.isWrapped === true;
    let endColumn = Math.min(columns, line.length);
    // A wide glyph at the right margin wraps as a unit. The null cell left
    // behind is layout padding, not a space inside the word being searched.
    const last = line.getCell(endColumn - 1, cell);
    if (
      wraps &&
      last?.getWidth() === 1 &&
      last.getChars() === "" &&
      next?.getCell(0)?.getWidth() === 2
    ) {
      endColumn--;
    }
    fragments.push({ row, offset: text.length, endColumn });
    text += line.translateToString(!wraps, 0, endColumn);
  }
  flush();
  return matches;
}

export function adjacentSearchIndex(total: number, active: number, direction: 1 | -1): number {
  if (total === 0) return -1;
  if (active < 0) return direction === 1 ? 0 : total - 1;
  return (active + direction + total) % total;
}

/** Only these shortcuts belong to search; all other keys remain xterm's. */
export function terminalSearchShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing">,
  open: boolean,
): "open" | "close" | null {
  if (event.isComposing) return null;
  if (
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "f"
  ) {
    return "open";
  }
  if (
    open &&
    event.key === "Escape" &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey
  ) {
    return "close";
  }
  return null;
}

/** The public xterm surface used by search; no parser or PTY writes. */
export type SearchTerminal = Pick<
  Terminal,
  | "buffer"
  | "cols"
  | "rows"
  | "onWriteParsed"
  | "onResize"
  | "onSelectionChange"
  | "getSelectionPosition"
  | "select"
  | "clearSelection"
  | "scrollToLine"
>;

/** One controller per emulator; disposing it also cancels queued search work. */
export class TerminalBufferSearch {
  private state = { ...EMPTY_TERMINAL_SEARCH };
  private matches: TerminalSearchMatch[] = [];
  private selection: IBufferRange | undefined;
  private selecting = false;
  private ownsSelection = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly subscriptions: IDisposable[];

  constructor(
    private readonly terminal: SearchTerminal,
    private readonly report: (state: TerminalSearchState) => void,
  ) {
    this.subscriptions = [
      terminal.onWriteParsed(() => this.schedule()),
      terminal.onResize(() => this.invalidate()),
      terminal.buffer.onBufferChange(() => this.invalidate()),
      terminal.onSelectionChange(() => {
        if (
          this.ownsSelection &&
          !this.selecting &&
          !this.sameRange(terminal.getSelectionPosition(), this.selection)
        ) {
          this.releaseSelection();
        }
      }),
    ];
    this.publish();
  }

  open(): void {
    if (this.disposed) return;
    this.state.open = true;
    this.find(this.state.query);
  }

  close(): void {
    if (this.disposed) return;
    this.cancel();
    this.clearHighlight();
    this.matches = [];
    this.state = { ...this.state, open: false, total: 0, limited: false, active: -1 };
    this.publish();
  }

  find(query: string): void {
    if (this.disposed) return;
    this.cancel();
    this.clearHighlight();
    this.state.query = query;
    this.read();
    const visible = this.matches.findIndex(
      (match) => match.row >= this.terminal.buffer.active.viewportY,
    );
    this.state.active = this.matches.length ? Math.max(visible, 0) : -1;
    this.highlight(true);
    this.publish();
  }

  move(direction: 1 | -1): void {
    if (this.disposed || !this.state.open) return;
    // Navigation is against the current buffer even if its delayed refresh is
    // still pending. Output-triggered refresh itself never scrolls the view.
    this.refresh();
    this.state.active = adjacentSearchIndex(this.matches.length, this.state.active, direction);
    this.highlight(true);
    this.publish();
  }

  /** Called before a pointer selection begins, including during a live drag. */
  releaseSelection(): void {
    this.ownsSelection = false;
    this.selection = undefined;
    if (this.state.active !== -1) {
      this.state.active = -1;
      this.publish();
    }
  }

  /** Attach/reset, resize/reflow and alternate-buffer switches invalidate cells. */
  invalidate(): void {
    if (this.disposed) return;
    this.cancel();
    this.clearHighlight();
    this.matches = [];
    this.state.total = 0;
    this.state.limited = false;
    this.state.active = -1;
    this.publish();
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.matches = [];
    this.selection = undefined;
  }

  private read(): void {
    const found =
      this.state.open && this.state.query
        ? searchTerminalBuffer(this.terminal.buffer.active, this.terminal.cols, this.state.query)
        : [];
    this.state.limited = found.length > TERMINAL_SEARCH_LIMIT;
    this.matches = this.state.limited ? found.slice(0, TERMINAL_SEARCH_LIMIT) : found;
    this.state.total = this.matches.length;
  }

  private refresh(): void {
    this.cancel();
    const range = this.ownsSelection ? this.terminal.getSelectionPosition() : undefined;
    this.read();
    // xterm adjusts native selections when scrollback is trimmed. Read that
    // adjusted range rather than reusing a now-stale result index or row.
    this.state.active = range
      ? this.matches.findIndex((match) => {
          const start = match.row * this.terminal.cols + match.column;
          return (
            start === range.start.y * this.terminal.cols + range.start.x &&
            start + match.length === range.end.y * this.terminal.cols + range.end.x
          );
        })
      : -1;
    if (this.state.active === -1) this.clearHighlight();
    else this.selection = range;
    this.publish();
  }

  private highlight(scroll: boolean): void {
    const match = this.matches[this.state.active];
    if (!match) return;
    this.selecting = true;
    this.terminal.select(match.column, match.row, match.length);
    this.selection = this.terminal.getSelectionPosition();
    this.ownsSelection = true;
    this.selecting = false;
    const buffer = this.terminal.buffer.active;
    if (
      scroll &&
      (match.row < buffer.viewportY || match.row >= buffer.viewportY + this.terminal.rows)
    ) {
      this.terminal.scrollToLine(Math.max(0, match.row - Math.floor(this.terminal.rows / 2)));
    }
  }

  private clearHighlight(): void {
    const owned = this.ownsSelection;
    this.ownsSelection = false;
    this.selection = undefined;
    if (owned) this.terminal.clearSelection();
  }

  private schedule(): void {
    if (this.disposed || !this.state.open || !this.state.query || this.timer !== undefined) return;
    // A throttle, not a trailing debounce: sustained output cannot starve the
    // results, and no scan or React update is performed for each output chunk.
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.disposed) this.refresh();
    }, 120);
  }

  private cancel(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private sameRange(a: IBufferRange | undefined, b: IBufferRange | undefined): boolean {
    return (
      a?.start.x === b?.start.x &&
      a?.start.y === b?.start.y &&
      a?.end.x === b?.end.x &&
      a?.end.y === b?.end.y
    );
  }

  private publish(): void {
    this.report({ ...this.state });
  }
}
