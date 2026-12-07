import { describe, expect, it } from "vitest";
import { opensCommandPalette } from "./command-palette-shortcut";

const key = {
  key: "k",
  ctrlKey: true,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  defaultPrevented: false,
};

describe("command palette shortcut", () => {
  it("opens with Ctrl+K outside a terminal and reserves terminal Ctrl+K for shell input", () => {
    expect(opensCommandPalette(key, false, false)).toBe(true);
    expect(opensCommandPalette(key, true, false)).toBe(false);
    expect(opensCommandPalette({ ...key, key: "K", shiftKey: true }, true, false)).toBe(true);
  });

  it("does not steal keys from another dialog, handled event, or repeated keydown", () => {
    expect(opensCommandPalette(key, false, true)).toBe(false);
    expect(opensCommandPalette({ ...key, shiftKey: true }, true, true)).toBe(false);
    expect(opensCommandPalette({ ...key, defaultPrevented: true }, false, false)).toBe(false);
    expect(opensCommandPalette({ ...key, repeat: true }, false, false)).toBe(false);
    expect(opensCommandPalette({ ...key, altKey: true }, false, false)).toBe(false);
    expect(opensCommandPalette({ ...key, ctrlKey: false }, false, false)).toBe(false);
    expect(opensCommandPalette({ ...key, key: "f" }, false, false)).toBe(false);
  });
});
