import type { LogContentDto } from "../types/log-content";

export const LOG_READ_BYTES = 128 * 1024;
export const LOG_VIEW_CHARACTERS = 1024 * 1024;
export const LOG_VIEW_LINES = 10_000;

export interface LogContentWindow {
  page: LogContentDto;
  text: string;
  omitted: boolean;
}

/** Byte cursors belong to the backend; JS string lengths only bound the view. */
export function appendLogContent(
  previous: LogContentWindow | null,
  page: LogContentDto,
): LogContentWindow {
  const continues =
    previous !== null &&
    !page.reset &&
    previous.page.path === page.path &&
    previous.page.runId === page.runId &&
    previous.page.nextOffset === page.startOffset;
  let text = continues ? previous.text + page.text : page.text;
  let omitted = continues ? previous.omitted : page.startOffset > 0;
  if (text.length > LOG_VIEW_CHARACTERS) {
    let start = text.length - LOG_VIEW_CHARACTERS;
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    text = text.slice(start);
    omitted = true;
  }
  let cursor = text.length;
  for (let count = 0; count < LOG_VIEW_LINES; count += 1) {
    if (cursor <= 0) {
      cursor = -1;
      break;
    }
    cursor = text.lastIndexOf("\n", cursor - 1);
    if (cursor < 0) break;
  }
  if (cursor >= 0) {
    text = text.slice(cursor + 1);
    omitted = true;
  }
  return { page, text, omitted };
}

/** Escape sequences affect the terminal, not the file reader's text or disk log. */
export function logDisplayText(text: string): string {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => line.slice(line.lastIndexOf("\r") + 1))
      .join("\n")
  );
}

export interface TextMatch {
  start: number;
  end: number;
}

export function findTextMatches(text: string, query: string, matchCase = false): TextMatch[] {
  if (!query) return [];
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(escaped, matchCase ? "g" : "gi");
  const matches: TextMatch[] = [];
  for (const match of text.matchAll(pattern)) {
    matches.push({ start: match.index, end: match.index + match[0].length });
    if (matches.length === 2000) break;
  }
  return matches;
}
