type PaletteKeyEvent = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "repeat" | "defaultPrevented"
>;

export function opensCommandPalette(
  event: PaletteKeyEvent,
  terminalFocused: boolean,
  modalOpen: boolean,
): boolean {
  return (
    !event.defaultPrevented &&
    !event.repeat &&
    !event.altKey &&
    (event.ctrlKey || event.metaKey) &&
    event.key.toLowerCase() === "k" &&
    !modalOpen &&
    (!terminalFocused || event.shiftKey)
  );
}
