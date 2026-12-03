import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IBuffer, IBufferCell, IBufferRange, Terminal } from "@xterm/xterm";
import {
  adjacentSearchIndex,
  searchTerminalBuffer,
  TerminalBufferSearch,
  terminalSearchShortcut,
  type SearchTerminal,
  type TerminalSearchState,
} from "./terminal-search";

let Xterm: typeof Terminal;
const terminals: Terminal[] = [];

beforeAll(async () => {
  // The browser bundle names self at module load, but parsing and buffer access
  // themselves need no DOM. Use the installed parser, not an ANSI test double.
  vi.stubGlobal("self", globalThis);
  Xterm = (await import("@xterm/xterm")).Terminal;
});

afterEach(() => {
  for (const terminal of terminals.splice(0)) terminal.dispose();
  vi.useRealTimers();
});

afterAll(() => vi.unstubAllGlobals());

function terminal(columns = 20, rows = 4, scrollback = 10): Terminal {
  const result = new Xterm({ cols: columns, rows, scrollback });
  terminals.push(result);
  return result;
}

async function write(term: Terminal, ...chunks: Array<string | Uint8Array>): Promise<void> {
  for (const chunk of chunks) {
    await new Promise<void>((resolve) => term.write(chunk, resolve));
  }
}

function find(term: Terminal, query: string) {
  return searchTerminalBuffer(term.buffer.active, term.cols, query);
}

describe("searching the actual parsed terminal buffer", () => {
  it("finds a literal phrase across UTF-8 and ANSI chunks without changing output", async () => {
    const term = terminal();
    const bytes = new TextEncoder().encode("前ERROR错误");
    await write(
      term,
      "\x1b[3",
      "1m",
      bytes.slice(0, 2),
      bytes.slice(2, 6),
      bytes.slice(6),
      "\x1b[0m [a.b]",
    );
    const before = term.buffer.active.getLine(0)!.translateToString(true);

    expect(find(term, "error错误")).toEqual([{ row: 0, column: 2, length: 9 }]);
    expect(find(term, "[a.b]")).toEqual([{ row: 0, column: 12, length: 5 }]);
    expect(find(term, "31m")).toEqual([]);
    expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe(before);
    expect(before).toBe("前ERROR错误 [a.b]");
  });

  it("joins soft wraps, but never joins independent output lines", async () => {
    const term = terminal(5);
    await write(term, "abERROR\r\nER\r\nROR");

    expect(find(term, "ERROR")).toEqual([{ row: 0, column: 2, length: 5 }]);
    expect(find(term, "RER")).toEqual([]);
  });

  it("maps wide glyphs, surrogate pairs and combining text to whole cells", async () => {
    const term = terminal();
    await write(term, "中𠮷e\u0301错误");

    expect(find(term, "𠮷e\u0301错")).toEqual([{ row: 0, column: 2, length: 5 }]);
    expect(find(term, "\u0301")).toEqual([{ row: 0, column: 4, length: 1 }]);
    expect(find(term, "错误")).toEqual([{ row: 0, column: 5, length: 4 }]);
  });

  it("ignores the margin padding before a wrapped wide glyph", async () => {
    const term = terminal(5);
    await write(term, "abcd错误");

    expect(find(term, "d错误")).toEqual([{ row: 0, column: 3, length: 6 }]);
    expect(find(term, "d 错")).toEqual([]);
  });

  it("preserves actual spaces at a wrap instead of joining trimmed row text", async () => {
    const term = terminal(5);
    await write(term, "abc  def");

    expect(find(term, "c  d")).toEqual([{ row: 0, column: 2, length: 4 }]);
    expect(find(term, "cd")).toEqual([]);
  });

  it("uses the rewritten screen, not the history of carriage-return bytes", async () => {
    const term = terminal();
    await write(term, "ERROR loading", "\rOK\x1b[K");

    expect(find(term, "ERROR")).toEqual([]);
    expect(find(term, "OK")).toEqual([{ row: 0, column: 0, length: 2 }]);
    await write(term, "\x1b[2J\x1b[Hdone");
    expect(find(term, "OK")).toEqual([]);
    expect(find(term, "done")).toEqual([{ row: 0, column: 0, length: 4 }]);
  });

  it("does not shift later matches when Unicode case folding would expand a character", async () => {
    const term = terminal();
    await write(term, "İ ERROR error");

    expect(find(term, "error")).toEqual([
      { row: 0, column: 2, length: 5 },
      { row: 0, column: 8, length: 5 },
    ]);
  });

  it("searches only retained scrollback and whichever screen is active", async () => {
    const term = terminal(20, 2, 1);
    await write(term, "old\r\nline\r\nline\r\ncurrent");
    expect(find(term, "old")).toEqual([]);
    expect(find(term, "current")).toHaveLength(1);

    await write(term, "\x1b[?1049hother");
    expect(find(term, "current")).toEqual([]);
    expect(find(term, "other")).toHaveLength(1);
    await write(term, "\x1b[?1049l");
    expect(find(term, "other")).toEqual([]);
    expect(find(term, "current")).toHaveLength(1);
  });

  it("rebuilds coordinates after a reflow", async () => {
    const term = terminal(8);
    await write(term, "123456ERROR");
    expect(find(term, "ERROR")).toEqual([{ row: 0, column: 6, length: 5 }]);

    // xterm 5.5 skips reflow for the wrapped group containing the cursor.
    // Move off that group so resizing exercises reflow, not truncation.
    await write(term, "\r\n");
    term.resize(5, 4);
    expect(find(term, "ERROR")).toEqual([{ row: 1, column: 1, length: 5 }]);
  });
});

function signal<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    listen: (listener: (value: T) => void) => {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
    fire: (value: T) => {
      for (const listener of listeners) listener(value);
    },
  };
}

/** A small ASCII cell fixture for controller events; parser cases use xterm above. */
function screen(lines: string[], viewportY = 0): IBuffer {
  return {
    type: "normal",
    cursorX: 0,
    cursorY: 0,
    viewportY,
    baseY: Math.max(0, lines.length - 2),
    length: lines.length,
    getNullCell: () => ({}) as IBufferCell,
    getLine: vi.fn((row: number) => {
      const text = lines[row];
      if (text === undefined) return undefined;
      return {
        isWrapped: false,
        length: 20,
        translateToString: () => text,
        getCell: (column: number) => ({
          getWidth: () => 1,
          getChars: () => text[column] ?? "",
        }),
      };
    }),
  } as unknown as IBuffer;
}

function controller(lines = ["first error", "other", "last ERROR"]) {
  const parsed = signal<void>();
  const resized = signal<{ cols: number; rows: number }>();
  const bufferChanged = signal<IBuffer>();
  const selectionChanged = signal<void>();
  let buffer = screen(lines);
  let selection: IBufferRange | undefined;
  const reports: TerminalSearchState[] = [];
  const surface: SearchTerminal = {
    cols: 20,
    rows: 2,
    buffer: {
      get active() {
        return buffer;
      },
      get normal() {
        return buffer;
      },
      get alternate() {
        return buffer;
      },
      onBufferChange: bufferChanged.listen,
    },
    onWriteParsed: parsed.listen,
    onResize: resized.listen,
    onSelectionChange: selectionChanged.listen,
    getSelectionPosition: () => selection,
    select: vi.fn((column, row, length) => {
      selection = {
        start: { x: column, y: row },
        end: { x: (column + length) % 20, y: row + Math.floor((column + length) / 20) },
      };
      selectionChanged.fire(undefined);
    }),
    clearSelection: vi.fn(() => {
      selection = undefined;
      selectionChanged.fire(undefined);
    }),
    scrollToLine: vi.fn(),
  };
  const search = new TerminalBufferSearch(surface, (state) => reports.push(state));
  return {
    search,
    surface,
    parsed,
    resized,
    bufferChanged,
    reports,
    state: () => reports[reports.length - 1],
    replace: (next: string[]) => (buffer = screen(next)),
    selectManually: (range: IBufferRange, fireEvent = true) => {
      selection = range;
      if (fireEvent) selectionChanged.fire(undefined);
    },
  };
}

describe("search ownership, navigation and live refresh", () => {
  it("caps dense matches at 10,000 and reports when additional matches exist", () => {
    const h = controller(["x"]);
    h.search.open();
    h.replace(Array.from({ length: 10_000 }, () => "x"));
    h.search.find("x");
    expect(h.state()).toMatchObject({ total: 10_000, limited: false });

    h.replace(Array.from({ length: 10_001 }, () => "x"));
    h.search.find("x");
    expect(h.state()).toMatchObject({ total: 10_000, limited: true });
    h.search.dispose();
  });

  it("wraps next/previous and scrolls only during explicit navigation", () => {
    const h = controller();
    h.search.open();
    h.search.find("error");
    expect(h.state()).toMatchObject({ total: 2, active: 0 });
    h.search.move(-1);
    expect(h.surface.select).toHaveBeenLastCalledWith(5, 2, 5);
    expect(h.surface.scrollToLine).toHaveBeenCalledTimes(1);
    h.search.move(1);
    expect(h.state().active).toBe(0);
    h.search.dispose();
  });

  it("refreshes counts without replacing a manual selection, even during a drag", () => {
    vi.useFakeTimers();
    const h = controller();
    h.search.open();
    h.search.find("error");
    h.search.releaseSelection();
    const manual = { start: { x: 0, y: 1 }, end: { x: 5, y: 1 } };
    h.selectManually(manual, false);
    h.replace(["first error", "other", "last ERROR", "new error"]);
    h.parsed.fire(undefined);
    vi.advanceTimersByTime(120);

    expect(h.state()).toMatchObject({ total: 3, active: -1 });
    expect(h.surface.getSelectionPosition()).toEqual(manual);
    expect(h.surface.select).toHaveBeenCalledTimes(1);
    expect(h.surface.scrollToLine).not.toHaveBeenCalled();
    h.search.close();
    expect(h.surface.getSelectionPosition()).toEqual(manual);
    h.search.dispose();
  });

  it("uses xterm's adjusted selection when retained rows are evicted", () => {
    vi.useFakeTimers();
    const h = controller();
    h.search.open();
    h.search.find("error");
    h.search.move(1);
    h.replace(["other", "last ERROR"]);
    // xterm moves the selection on trim without a user selection event.
    h.selectManually({ start: { x: 5, y: 1 }, end: { x: 10, y: 1 } }, false);
    vi.mocked(h.surface.scrollToLine).mockClear();
    h.parsed.fire(undefined);
    vi.advanceTimersByTime(120);

    expect(h.state()).toMatchObject({ total: 1, active: 0 });
    expect(h.surface.scrollToLine).not.toHaveBeenCalled();
    h.search.dispose();
  });

  it("drops invalid highlights after rewriting and clears results immediately on reset", () => {
    vi.useFakeTimers();
    const h = controller(["ERROR"]);
    h.search.open();
    h.search.find("error");
    h.replace(["OK"]);
    h.parsed.fire(undefined);
    vi.advanceTimersByTime(120);
    expect(h.state()).toMatchObject({ total: 0, active: -1 });
    expect(h.surface.getSelectionPosition()).toBeUndefined();

    h.replace(["error"]);
    h.search.move(1);
    expect(h.state().total).toBe(1);
    h.search.invalidate();
    expect(h.state()).toMatchObject({ open: true, query: "error", total: 0, active: -1 });
    h.replace(["new error", "error"]);
    h.parsed.fire(undefined);
    vi.advanceTimersByTime(120);
    expect(h.state().total).toBe(2);
    h.search.dispose();
  });

  it("does no hidden scans and coalesces repeated parsed-write notifications", () => {
    vi.useFakeTimers();
    const h = controller();
    const getLine = h.surface.buffer.active.getLine;
    h.parsed.fire(undefined);
    h.search.open();
    vi.advanceTimersByTime(500);
    expect(getLine).not.toHaveBeenCalled();

    h.search.find("error");
    vi.mocked(getLine).mockClear();
    for (let i = 0; i < 100; i++) h.parsed.fire(undefined);
    expect(getLine).not.toHaveBeenCalled();
    vi.advanceTimersByTime(120);
    const reads = vi.mocked(getLine).mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    vi.advanceTimersByTime(120);
    expect(getLine).toHaveBeenCalledTimes(reads);
    h.search.close();
    h.parsed.fire(undefined);
    vi.advanceTimersByTime(120);
    expect(getLine).toHaveBeenCalledTimes(reads);
    h.search.dispose();
  });

  it.each(["resize", "buffer"] as const)("invalidates cell positions on %s changes", (change) => {
    vi.useFakeTimers();
    const h = controller();
    h.search.open();
    h.search.find("error");
    h.replace(["unrelated"]);
    if (change === "resize") h.resized.fire({ cols: 20, rows: 2 });
    else h.bufferChanged.fire(h.surface.buffer.active);

    expect(h.state()).toMatchObject({ total: 0, active: -1 });
    expect(h.surface.getSelectionPosition()).toBeUndefined();
    vi.advanceTimersByTime(120);
    expect(h.state().total).toBe(0);
    h.search.dispose();
  });

  it("cancels old work on disposal and starts the next emulator with no search state", () => {
    vi.useFakeTimers();
    const h = controller();
    h.search.open();
    h.search.find("error");
    h.parsed.fire(undefined);
    h.search.dispose();
    const count = h.reports.length;
    h.parsed.fire(undefined);
    vi.advanceTimersByTime(500);
    expect(h.reports).toHaveLength(count);
    const next = controller(["new run"]);
    expect(next.state()).toEqual({ open: false, query: "", total: 0, limited: false, active: -1 });
    next.search.dispose();
  });
});

describe("search keys", () => {
  const key = (key: string, overrides: Partial<KeyboardEvent> = {}) => ({
    key,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    ...overrides,
  });

  it("reserves Ctrl+F and reserves Escape only while search is open", () => {
    expect(terminalSearchShortcut(key("f", { ctrlKey: true }), false)).toBe("open");
    expect(terminalSearchShortcut(key("F", { ctrlKey: true }), true)).toBe("open");
    expect(terminalSearchShortcut(key("Escape"), true)).toBe("close");
    expect(terminalSearchShortcut(key("Escape"), false)).toBeNull();
  });

  it("leaves copy/interrupt, normal typing, AltGr and IME keys to their owner", () => {
    for (const event of [
      key("c", { ctrlKey: true }),
      key("C", { ctrlKey: true, shiftKey: true }),
      key("v", { ctrlKey: true }),
      key("f"),
      key("ArrowUp"),
      key("Enter"),
      key("f", { ctrlKey: true, altKey: true }),
      key("f", { ctrlKey: true, isComposing: true }),
      key("Escape", { isComposing: true }),
    ]) {
      expect(terminalSearchShortcut(event, true)).toBeNull();
    }
  });

  it("handles empty results and starts either navigation direction predictably", () => {
    expect(adjacentSearchIndex(0, -1, 1)).toBe(-1);
    expect(adjacentSearchIndex(3, -1, 1)).toBe(0);
    expect(adjacentSearchIndex(3, -1, -1)).toBe(2);
    expect(adjacentSearchIndex(3, 0, -1)).toBe(2);
    expect(adjacentSearchIndex(3, 2, 1)).toBe(0);
  });
});
