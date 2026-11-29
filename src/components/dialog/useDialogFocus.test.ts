import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containDialogFocus } from "./useDialogFocus";

// A small DOM seam for the node test environment. Focus obeys disabled/inert
// just as the WebView does; the browser acceptance still checks real Tab order.
class Element {
  parentElement: Element | null = null;
  children: Element[] = [];
  inert = false;
  hidden = false;
  disabled = false;
  tabIndex: number;
  constructor(
    readonly tag: string,
    readonly modal = false,
  ) {
    this.tabIndex = ["button", "input"].includes(tag) ? 0 : -1;
  }
  get isConnected(): boolean {
    return this === page.body || (this.parentElement?.isConnected ?? false);
  }
  append(child: Element) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (this.parentElement)
      this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }
  contains(element: unknown): boolean {
    return this === element || this.children.some((child) => child.contains(element));
  }
  matches(selector: string): boolean {
    if (selector === ":disabled") return this.disabled;
    if (selector.includes('role="dialog"')) return this.modal;
    return selector === this.tag;
  }
  closest(selector: string): Element | null {
    if (
      (selector.includes("[inert]") && this.inert) ||
      (selector.includes("[hidden]") && this.hidden)
    )
      return this;
    return this.parentElement?.closest(selector) ?? null;
  }
  querySelectorAll(selector: string): Element[] {
    return this.children.flatMap((child) => [
      ...(selector.includes('role="dialog"')
        ? child.modal
          ? [child]
          : []
        : ["button", "input"].includes(child.tag)
          ? [child]
          : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector: string): Element | undefined {
    return this.querySelectorAll(selector)[0];
  }
  getClientRects() {
    return this.closest("[hidden]") ? [] : [{}];
  }
  focus() {
    if (!this.isConnected || this.disabled || this.closest("[hidden], [inert]")) return;
    page.activeElement = this;
    dispatch("focusin", { target: this });
  }
}

const listeners = new Map<string, Set<(event: never) => void>>();
let page: {
  body: Element;
  activeElement: Element;
  querySelectorAll(selector: string): Element[];
  addEventListener(name: string, listener: (event: never) => void): void;
  removeEventListener(name: string, listener: (event: never) => void): void;
};
const cleanups: Array<() => void> = [];

function dispatch(name: string, event: object) {
  for (const receive of [...(listeners.get(name) ?? [])]) {
    receive(event as never);
    if ("stopped" in event && event.stopped) break;
  }
}

function key(key: string, shiftKey = false) {
  const event = {
    key,
    shiftKey,
    defaultPrevented: false,
    stopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopImmediatePropagation() {
      this.stopped = true;
    },
  };
  dispatch("keydown", event);
  return event;
}

function modal(onEscape: () => void = vi.fn()) {
  const backdrop = page.body.append(new Element("div"));
  const dialog = backdrop.append(new Element("div", true));
  const close = dialog.append(new Element("button"));
  const input = dialog.append(new Element("input"));
  const submit = dialog.append(new Element("button"));
  const stop = containDialogFocus(dialog as unknown as HTMLElement, "input", onEscape);
  cleanups.push(stop);
  return { backdrop, dialog, close, input, submit, stop };
}

beforeEach(() => {
  listeners.clear();
  cleanups.length = 0;
  const body = new Element("body");
  page = {
    body,
    activeElement: body,
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    addEventListener: (name, listener) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(listener);
    },
    removeEventListener: (name, listener) => {
      listeners.get(name)?.delete(listener);
    },
  };
  vi.stubGlobal("HTMLElement", Element);
  vi.stubGlobal("document", page);
});

afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) stop();
  await Promise.resolve();
  vi.unstubAllGlobals();
});

function closeModal(view: ReturnType<typeof modal>) {
  view.stop();
  cleanups.splice(cleanups.indexOf(view.stop), 1);
  view.backdrop.remove();
}

describe("dialog focus scope", () => {
  it("focuses the initial field, contains both Tab boundaries, and restores the opener", async () => {
    const workspace = page.body.append(new Element("main"));
    const opener = workspace.append(new Element("button"));
    opener.focus();
    const view = modal();
    expect(page.activeElement).toBe(view.input);
    expect(workspace.inert).toBe(true);
    view.submit.focus();
    expect(key("Tab").defaultPrevented).toBe(true);
    expect(page.activeElement).toBe(view.close);
    key("Tab", true);
    expect(page.activeElement).toBe(view.submit);

    closeModal(view);
    await Promise.resolve();
    expect(workspace.inert).toBe(false);
    expect(page.activeElement).toBe(opener);
  });

  it("handles Escape from the background after all controls become disabled", () => {
    let busy = true;
    const onClose = vi.fn();
    const view = modal(() => {
      if (!busy) onClose();
    });
    view.close.disabled = view.input.disabled = view.submit.disabled = true;
    // Disabled focused controls can drop focus to body without focusin.
    page.activeElement = page.body;
    expect(key("Escape").defaultPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    key("Tab");
    expect(page.activeElement).toBe(view.dialog);
    busy = false;
    key("Escape");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("only closes the nested dialog and restores a parent control re-enabled in the same commit", async () => {
    const onParentClose = vi.fn();
    const parent = modal(onParentClose);
    parent.submit.focus();
    const onChildClose = vi.fn(() => closeModal(child));
    const child = modal(onChildClose);
    parent.submit.disabled = true;
    key("Escape");
    expect(onChildClose).toHaveBeenCalledOnce();
    expect(onParentClose).not.toHaveBeenCalled();
    parent.submit.disabled = false;
    await Promise.resolve();
    expect(page.activeElement).toBe(parent.submit);
    key("Escape");
    expect(onParentClose).toHaveBeenCalledOnce();
  });

  it("redirects programmatic background focus and preserves an existing inert state", () => {
    const background = page.body.append(new Element("main"));
    background.inert = true;
    const view = modal();
    page.activeElement = page.body;
    dispatch("focusin", { target: page.body });
    expect(page.activeElement).toBe(view.input);
    closeModal(view);
    expect(background.inert).toBe(true);
  });
});
