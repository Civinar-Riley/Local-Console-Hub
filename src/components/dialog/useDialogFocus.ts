import { useLayoutEffect, useRef } from "react";

const MODAL = '[role="dialog"][aria-modal="true"]';
const BACKGROUND = new WeakMap<HTMLElement, { count: number; inert: boolean }>();

/** Keep the workspace inert without disabling an ancestor or another dialog. */
function disableBackground(dialog: HTMLElement): () => void {
  const disabled: HTMLElement[] = [];
  for (let branch = dialog; branch.parentElement; branch = branch.parentElement) {
    for (const sibling of branch.parentElement.children) {
      if (
        !(sibling instanceof HTMLElement) ||
        sibling === branch ||
        sibling.matches(MODAL) ||
        sibling.querySelector(MODAL)
      ) {
        continue;
      }
      const state = BACKGROUND.get(sibling) ?? { count: 0, inert: sibling.inert };
      state.count += 1;
      BACKGROUND.set(sibling, state);
      sibling.inert = true;
      disabled.push(sibling);
    }
    if (branch.parentElement === document.body) break;
  }
  return () => {
    for (const element of disabled) {
      const state = BACKGROUND.get(element)!;
      state.count -= 1;
      if (state.count === 0) {
        element.inert = state.inert;
        BACKGROUND.delete(element);
      }
    }
  };
}

function focusable(dialog: HTMLElement): HTMLElement[] {
  return Array.from(
    dialog.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]"),
  ).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(":disabled") &&
      !element.closest("[hidden], [inert]") &&
      element.getClientRects().length > 0,
  );
}

/** Only the uppermost modal owns document-level focus and Tab handling. */
function topDialog(): HTMLElement | undefined {
  return Array.from(document.querySelectorAll<HTMLElement>(MODAL))
    .filter((element) => !element.closest("[hidden], [inert]"))
    .at(-1);
}

function isTopDialog(dialog: HTMLElement): boolean {
  return topDialog() === dialog;
}

type FocusTarget = Pick<HTMLElement, "focus">;
type TabEvent = Pick<KeyboardEvent, "key" | "shiftKey" | "defaultPrevented" | "preventDefault">;

/** Leave ordinary field navigation and Enter to the browser. */
export function wrapDialogTab(
  event: TabEvent,
  available: readonly FocusTarget[],
  active: unknown,
  dialog: FocusTarget,
): void {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const first = available[0];
  const last = available.at(-1);
  if (!first || !available.some((element) => element === active)) {
    event.preventDefault();
    ((event.shiftKey ? last : first) ?? dialog).focus();
  } else if (event.shiftKey && active === first) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}

/** Restore the opener after releasing the workspace and the focus listeners. */
export function containDialogFocus(
  dialog: HTMLElement,
  initialSelector: string,
  onEscape: () => void,
): () => void {
  const previous = document.activeElement;
  const enableBackground = disableBackground(dialog);
  let lastFocused: HTMLElement | null = null;
  const focusInside = () => {
    const available = focusable(dialog);
    const target =
      (lastFocused && available.includes(lastFocused) ? lastFocused : null) ??
      available.find((element) => element.matches(initialSelector)) ??
      available[0] ??
      dialog;
    target.focus();
  };
  const onFocus = (event: FocusEvent) => {
    if (!isTopDialog(dialog)) return;
    if (event.target instanceof HTMLElement && dialog.contains(event.target)) {
      lastFocused = event.target;
    } else {
      focusInside();
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !isTopDialog(dialog)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      onEscape();
    } else if (event.key === "Tab") {
      wrapDialogTab(event, focusable(dialog), document.activeElement, dialog);
    }
  };
  document.addEventListener("focusin", onFocus);
  document.addEventListener("keydown", onKeyDown);
  if (isTopDialog(dialog)) focusInside();
  return () => {
    const restore = isTopDialog(dialog);
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("keydown", onKeyDown);
    enableBackground();
    if (restore) {
      // A nested dialog can close in the same commit that re-enables its
      // opener. Wait for those DOM updates before attempting to focus it.
      queueMicrotask(() => {
        const top = topDialog();
        if (
          previous instanceof HTMLElement &&
          previous.isConnected &&
          !previous.matches(":disabled") &&
          !previous.closest("[hidden], [inert]") &&
          (!top || top.contains(previous))
        ) {
          previous.focus();
        } else if (top) {
          (focusable(top)[0] ?? top).focus();
        }
      });
    }
  };
}

export function useDialogFocus<T extends HTMLElement>(
  initialSelector: string,
  onEscape: () => void,
) {
  const dialog = useRef<T>(null);
  const escape = useRef(onEscape);
  useLayoutEffect(() => {
    escape.current = onEscape;
  });
  useLayoutEffect(() => {
    if (dialog.current) {
      return containDialogFocus(dialog.current, initialSelector, () => escape.current());
    }
  }, [initialSelector]);
  return dialog;
}
