import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IDecoration, IDecorationOptions, Terminal } from "@xterm/xterm";
import * as matcher from "../../state/highlight-rules";
import type { HighlightRule } from "../../types/ui-preferences";
import {
  EMPTY_TERMINAL_RULES,
  readTerminalRuleLines,
  terminalRuleCells,
  TERMINAL_RULE_LIMITS,
  TerminalRuleMarks,
  type TerminalRuleState,
} from "./terminal-rule-marks";

let Xterm: typeof Terminal;
const terminals: Terminal[] = [];
const controllers: TerminalRuleMarks[] = [];
const rule = (text: string, emphasis: HighlightRule["emphasis"] = "match"): HighlightRule => ({
  id: text,
  text,
  enabled: true,
  caseSensitive: true,
  emphasis,
});

beforeAll(async () => {
  vi.stubGlobal("self", globalThis);
  Xterm = (await import("@xterm/xterm")).Terminal;
});
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  for (const term of terminals.splice(0)) term.dispose();
  vi.restoreAllMocks();
});
afterAll(() => vi.unstubAllGlobals());

function terminal(cols = 20, rows = 4, scrollback = 10, proposed = true): Terminal {
  const term = new Xterm({ cols, rows, scrollback, allowProposedApi: proposed });
  terminals.push(term);
  return term;
}
async function write(term: Terminal, ...chunks: Array<string | Uint8Array>): Promise<void> {
  for (const chunk of chunks) await new Promise<void>((resolve) => term.write(chunk, resolve));
}
function controller(term: Terminal, rules = [rule("ERROR")]) {
  let state: TerminalRuleState = { ...EMPTY_TERMINAL_RULES };
  const allocated: Array<{ options: IDecorationOptions; decoration: IDecoration }> = [];
  const register = term.registerDecoration.bind(term);
  vi.spyOn(term, "registerDecoration").mockImplementation((options) => {
    const decoration = register(options);
    if (decoration) allocated.push({ options, decoration });
    return decoration;
  });
  const marks = new TerminalRuleMarks(term, rules, (value) => {
    state = value;
  });
  controllers.push(marks);
  return {
    marks,
    get state() {
      return state;
    },
    allocated,
    get spans() {
      return allocated
        .filter(({ decoration }) => !decoration.isDisposed)
        .map(({ options }) => ({
          row: options.marker.line,
          column: options.x,
          width: options.width,
        }))
        .sort((a, b) => a.row - b.row || (a.column ?? 0) - (b.column ?? 0));
    },
  };
}

describe("literal rule coordinates in installed xterm cells", () => {
  it("maps UTF-16, wide glyphs, surrogate pairs, combining cells and ANSI/chunk boundaries", async () => {
    const term = terminal();
    const bytes = new TextEncoder().encode("中𠮷e\u0301错误");
    await write(
      term,
      "\x1b[3",
      "1m",
      bytes.slice(0, 2),
      bytes.slice(2, 5),
      bytes.slice(5),
      "\x1b[0m",
    );
    const before = term.buffer.active.getLine(0)!.translateToString(true);
    const rows = readTerminalRuleLines(term.buffer.active, term.cols).lines;
    const line = rows.find((value) => value.text === before)!;
    const matched = matcher.findRuleMatches(line.text, [rule("𠮷e\u0301错")]).matches[0];
    expect(matched).toMatchObject({ start: 1, end: 6 });
    expect(terminalRuleCells(term.buffer.active, line, matched.start, matched.end)).toEqual([
      { row: 0, column: 2, width: 5 },
    ]);
    expect(terminalRuleCells(term.buffer.active, line, 4, 5)).toEqual([
      { row: 0, column: 4, width: 1 },
    ]);
    const view = controller(term, [rule("𠮷e\u0301错")]);
    view.marks.refresh();
    expect(view.spans).toEqual([{ row: 0, column: 2, width: 5 }]);
    expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe(before);
    expect(term.buffer.active.getLine(0)!.getCell(0)!.getFgColor()).toBe(1);
    expect(view.allocated[0].options.layer).toBe("bottom");
    expect(view.allocated[0].options.foregroundColor).toBeUndefined();
  });

  it("joins soft wraps, excludes wide-character margin padding, and preserves printed spaces", async () => {
    const term = terminal(5, 6);
    await write(term, "abcd错误\r\nabc  def \r\nER\r\nROR");
    const view = controller(term, [rule("d错误"), rule("c  d"), rule("def "), rule("ERROR")]);
    view.marks.refresh();
    expect(view.state.total).toBe(3);
    expect(view.spans).toEqual([
      { row: 0, column: 3, width: 1 },
      { row: 1, column: 0, width: 4 },
      { row: 2, column: 2, width: 3 },
      { row: 3, column: 0, width: 4 },
    ]);
  });

  it("merges overlapping display ranges while counting and navigating literal rule hits", async () => {
    const term = terminal(8, 4);
    await write(term, "abERRORcd\r\n");
    const view = controller(term, [rule("ERROR", "line"), rule("RR")]);
    view.marks.refresh();
    expect(view.state.total).toBe(2);
    expect(view.spans).toEqual([
      { row: 0, column: 0, width: 8 },
      { row: 1, column: 0, width: 1 },
    ]);
    view.marks.move(1);
    expect(view.state.active).toBe(0);
    view.marks.move(1);
    expect(view.state.active).toBe(1);
    view.marks.move(1);
    expect(view.state.active).toBe(0);
  });
});

describe("incremental matching and decoration lifecycle", () => {
  it("reuses unchanged text and decorations, matching only the rewritten logical line", async () => {
    const term = terminal();
    await write(term, "ERROR first\r\nquiet");
    const matching = vi.spyOn(matcher, "findRuleMatches");
    const view = controller(term);
    view.marks.refresh();
    expect(matching).toHaveBeenCalledTimes(2);
    const firstDecoration = view.allocated[0].decoration;
    matching.mockClear();
    await write(term, " tail");
    view.marks.refresh();
    expect(matching.mock.calls.map(([text]) => text)).toEqual(["quiet tail"]);
    expect(view.allocated).toHaveLength(1);
    expect(firstDecoration.isDisposed).toBe(false);
    matching.mockClear();
    await write(term, "\x1b[1;1HOK\x1b[K");
    view.marks.refresh();
    expect(matching.mock.calls.map(([text]) => text)).toEqual(["OK"]);
    expect(view.state.total).toBe(0);
    expect(firstDecoration.isDisposed).toBe(true);
  });

  it("coalesces parsed output without starving updates or moving the viewport", async () => {
    const term = terminal();
    const view = controller(term);
    const refresh = vi.spyOn(view.marks, "refresh");
    const scroll = vi.spyOn(term, "scrollToLine");
    await write(term, "ER", "RO", "R");
    expect(refresh).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(view.state.total).toBe(1), { timeout: 1000, interval: 20 });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(scroll).not.toHaveBeenCalled();
  });

  it("rebuilds physical spans on resize while reusing unchanged logical matches", async () => {
    const term = terminal(8, 4);
    await write(term, "123456ERROR\r\n");
    const matching = vi.spyOn(matcher, "findRuleMatches");
    const view = controller(term);
    view.marks.refresh();
    const old = view.allocated.slice();
    expect(view.spans).toEqual([
      { row: 0, column: 6, width: 2 },
      { row: 1, column: 0, width: 3 },
    ]);
    matching.mockClear();
    term.resize(5, 4);
    expect(old.every(({ decoration }) => decoration.isDisposed)).toBe(true);
    view.marks.refresh();
    expect(view.spans).toEqual([
      { row: 1, column: 1, width: 4 },
      { row: 2, column: 0, width: 1 },
    ]);
    expect(matching).not.toHaveBeenCalled();
  });

  it("drops overwritten, cleared, reset and replayed marks rather than matching old byte history", async () => {
    const term = terminal();
    const view = controller(term);
    await write(term, "ERROR loading");
    view.marks.refresh();
    const old = view.allocated[0].decoration;
    await write(term, "\rOK\x1b[K");
    view.marks.refresh();
    expect(view.state.total).toBe(0);
    expect(old.isDisposed).toBe(true);
    await write(term, "\rERROR\x1b[K");
    view.marks.refresh();
    const erased = view.allocated.at(-1)!.decoration;
    await write(term, "\x1b[2J\x1b[H");
    view.marks.refresh();
    expect(erased.isDisposed).toBe(true);
    expect(view.state.total).toBe(0);
    await write(term, "ERROR\r\nquiet");
    view.marks.refresh();
    const cleared = view.allocated.at(-1)!.decoration;
    term.clear();
    view.marks.refresh();
    expect(cleared.isDisposed).toBe(true);
    expect(view.state.total).toBe(0);
    term.reset();
    view.marks.invalidate();
    await write(term, "ERROR replay\r\n");
    view.marks.refresh();
    expect(view.state.total).toBe(1);
    expect(view.spans).toEqual([{ row: 0, column: 0, width: 5 }]);
  });

  it("follows trimmed rows, recomputing a retained partial soft line", async () => {
    const term = terminal(5, 2, 1);
    const view = controller(term);
    await write(term, "xERRORzzzz");
    view.marks.refresh();
    expect(view.state.total).toBe(1);
    const first = view.allocated.slice();
    await write(term, "\r\nnext\r\nlast");
    view.marks.refresh();
    expect(view.state.total).toBe(0);
    expect(first.every(({ decoration }) => decoration.isDisposed)).toBe(true);
    expect(term.markers.every((marker) => !marker.isDisposed)).toBe(true);
  });

  it("clears normal-screen marks on alternate entry, reports it, and rebuilds on return", async () => {
    const term = terminal();
    await write(term, "ERROR");
    const view = controller(term);
    view.marks.refresh();
    const old = view.allocated[0].decoration;
    await write(term, "\x1b[?1049hERROR");
    expect(old.isDisposed).toBe(true);
    expect(view.state.total).toBe(0);
    expect(view.state.notice).toContain("备用屏");
    expect(term.markers).toHaveLength(0);
    await write(term, "\x1b[?1049l");
    view.marks.refresh();
    expect(view.state.notice).toBeNull();
    expect(view.state.total).toBe(1);
  });

  it("scrolls to rule hits without touching F01/manual selections", async () => {
    const term = terminal(20, 2, 10);
    await write(term, "ERROR first\r\na\r\nb\r\nc\r\nERROR last");
    const view = controller(term);
    view.marks.refresh();
    const position = { start: { x: 2, y: 1 }, end: { x: 6, y: 1 } };
    // Headless xterm has no DOM selection service; reject any selection calls.
    const select = vi.spyOn(term, "select").mockImplementation(() => {
      throw new Error("selection changed");
    });
    const clear = vi.spyOn(term, "clearSelection").mockImplementation(() => {
      throw new Error("selection cleared");
    });
    const selection = vi.spyOn(term, "getSelectionPosition").mockReturnValue(position);
    const scroll = vi.spyOn(term, "scrollToLine");
    view.marks.move(-1);
    expect(view.state.active).toBe(1);
    view.marks.move(-1);
    expect(view.state.active).toBe(0);
    expect(scroll).toHaveBeenLastCalledWith(0);
    expect(select).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(selection).not.toHaveBeenCalled();
  });

  it("reports a refused decoration API and never substitutes a selection", async () => {
    const term = terminal(20, 4, 10, false);
    await write(term, "ERROR");
    const view = controller(term);
    view.marks.refresh();
    expect(view.state.notice).toContain("不支持文字装饰");
    expect(view.state.total).toBe(0);
    expect(view.allocated).toHaveLength(0);
  });

  it("updates rules and disposes all marks, including pending work, on session teardown", async () => {
    const term = terminal();
    await write(term, "ERROR OK");
    const view = controller(term);
    view.marks.refresh();
    const old = view.allocated[0].decoration;
    view.marks.setRules([rule("OK")]);
    expect(old.isDisposed).toBe(true);
    view.marks.refresh();
    expect(view.spans).toEqual([{ row: 0, column: 6, width: 2 }]);
    await write(term, " ERROR");
    view.marks.dispose();
    expect(term.markers).toHaveLength(0);
    expect(view.allocated.every(({ decoration }) => decoration.isDisposed)).toBe(true);
    view.marks.refresh();
    expect(term.markers).toHaveLength(0);
  });
});

describe("bounded retained work", () => {
  it("caps literal hits with an explicit notice", async () => {
    const term = terminal(80, 4, 100);
    await write(term, "E".repeat(TERMINAL_RULE_LIMITS.hits + 1));
    const view = controller(term, [rule("E")]);
    view.marks.refresh();
    expect(view.state.total).toBe(TERMINAL_RULE_LIMITS.hits);
    expect(view.state.limited).toBe(true);
    expect(view.state.notice).toContain("上限");
  });

  it("bounds logical-line anchors and skips overlong logical text as a whole", async () => {
    const term = terminal(80, 4, 6000);
    await write(term, "quiet\r\n".repeat(TERMINAL_RULE_LIMITS.lines + 20));
    const view = controller(term);
    view.marks.refresh();
    expect(term.markers.length).toBeLessThanOrEqual(TERMINAL_RULE_LIMITS.lines + 2);
    expect(view.state.limited).toBe(true);
    term.reset();
    view.marks.invalidate();
    await write(term, "ERROR" + "x".repeat(TERMINAL_RULE_LIMITS.lineText));
    view.marks.refresh();
    expect(view.state.total).toBe(0);
    expect(view.state.limited).toBe(true);
    expect(view.allocated).toHaveLength(0);
    expect(term.markers.length).toBeLessThanOrEqual(2);
  });

  it("caps painted physical spans separately from the literal hit count", async () => {
    const term = terminal(2, 2, 6000);
    await write(term, "E" + "x".repeat((TERMINAL_RULE_LIMITS.decorations + 10) * 2));
    const view = controller(term, [rule("E", "line")]);
    view.marks.refresh();
    expect(view.state.total).toBe(1);
    expect(view.spans).toHaveLength(TERMINAL_RULE_LIMITS.decorations);
    expect(term.markers.length).toBeLessThanOrEqual(
      TERMINAL_RULE_LIMITS.lines + TERMINAL_RULE_LIMITS.decorations + 2,
    );
    expect(view.state.limited).toBe(true);
    view.marks.dispose();
    expect(view.allocated.every(({ decoration }) => decoration.isDisposed)).toBe(true);
    expect(term.markers).toHaveLength(0);
  });
});
