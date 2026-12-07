import { describe, expect, it } from "vitest";
import { isLogContentDto, type LogContentDto } from "../types/log-content";
import {
  appendLogContent,
  findTextMatches,
  logDisplayText,
  LOG_VIEW_CHARACTERS,
  LOG_VIEW_LINES,
} from "./log-content";

function page(
  text: string,
  startOffset = 0,
  overrides: Partial<LogContentDto> = {},
): LogContentDto {
  const nextOffset = startOffset + new TextEncoder().encode(text).length;
  return {
    sessionId: "service",
    runId: "run-1",
    path: "output.log",
    text,
    startOffset,
    nextOffset,
    totalBytes: nextOffset,
    endOfFile: true,
    reset: false,
    ...overrides,
  };
}

describe("log content windows", () => {
  it("joins split words using byte cursors rather than JS character lengths", () => {
    const first = appendLogContent(null, page("中文 ER", 0, { totalBytes: 20, endOfFile: false }));
    const second = appendLogContent(first, page("ROR\n", first.page.nextOffset));
    expect(second.text).toBe("中文 ERROR\n");
    expect(findTextMatches(second.text, "ERROR")).toEqual([{ start: 3, end: 8 }]);
    expect(second.omitted).toBe(false);
  });

  it("never splices different files, runs or noncontiguous ranges", () => {
    const old = appendLogContent(null, page("old"));
    for (const next of [
      page("new", 3, { runId: "run-2" }),
      page("new", 3, { path: "other.log" }),
      page("new", 6),
      page("new", 0, { reset: true }),
    ]) {
      expect(appendLogContent(old, next).text).toBe("new");
    }
  });

  it("keeps partial UTF8 tails pollable and validates numeric cursor boundaries", () => {
    expect(isLogContentDto(page("", 0, { totalBytes: 2, endOfFile: true }))).toBe(true);
    expect(isLogContentDto(page("x", 0, { nextOffset: -1 }))).toBe(false);
    expect(isLogContentDto(page("x", 0, { nextOffset: 2, totalBytes: 1 }))).toBe(false);
    expect(isLogContentDto(page("x", 0, { nextOffset: 0.5 }))).toBe(false);
    expect(isLogContentDto({ ...page("x"), reset: undefined })).toBe(false);
  });

  it("bounds retained characters without cutting a surrogate pair", () => {
    const result = appendLogContent(null, page("a😀" + "x".repeat(LOG_VIEW_CHARACTERS - 1)));
    expect(result.text.length).toBeLessThanOrEqual(LOG_VIEW_CHARACTERS);
    expect(result.text.charCodeAt(0)).not.toBe(0xde00);
    expect(result.omitted).toBe(true);
  });

  it("retains normal leading newlines and trims old lines only at the limit", () => {
    expect(appendLogContent(null, page("\nhello\n")).text).toBe("\nhello\n");
    const result = appendLogContent(null, page("old\n" + "line\n".repeat(LOG_VIEW_LINES)));
    expect(result.text.startsWith("old")).toBe(false);
    expect(result.omitted).toBe(true);
  });
});

describe("log text search", () => {
  it("treats punctuation literally and preserves unicode offsets", () => {
    expect(findTextMatches("İ ERROR [x] error", "error")).toEqual([
      { start: 2, end: 7 },
      { start: 12, end: 17 },
    ]);
    expect(findTextMatches("[x] x", "[x]")).toEqual([{ start: 0, end: 3 }]);
    expect(findTextMatches("ERROR error", "error", true)).toEqual([{ start: 6, end: 11 }]);
    expect(findTextMatches("anything", "")).toEqual([]);
    expect(findTextMatches("x".repeat(3000), "x")).toHaveLength(2000);
  });

  it("removes display escapes after chunks join, while retaining raw captured bytes", () => {
    const source = "\u001b[31m错误\u001b[0m\r\nloading\rdone\n\u001b]0;title\u0007hello";
    expect(logDisplayText(source)).toBe("错误\ndone\nhello");
    expect(source).toContain("\u001b[31m");
  });
});
