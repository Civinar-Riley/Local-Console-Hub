import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { TerminalStreamHandlers } from "../../app/useTerminalStream";
import { FIXTURE_SESSIONS } from "../../state/fixtures";
import type { SessionView } from "../../state/session-view";
import { encodeBase64 } from "../../types/terminal";
import TerminalHost from "./TerminalHost";

// Drive the component's actual effect dependencies without a browser. Writes
// remain queued across reset, as they do in xterm, until the test drains them.
const harness = vi.hoisted(() => ({
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<{ deps: readonly unknown[]; cleanup?: () => void }>,
  pending: [] as Array<() => void>,
  states: [] as unknown[],
  refIndex: 0,
  stateIndex: 0,
  effectIndex: 0,
  handlers: null as TerminalStreamHandlers | null,
  terminals: [] as Array<{
    pending: string[];
    rendered: string;
    disposed: boolean;
    focus: ReturnType<typeof vi.fn>;
    flush(): void;
  }>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useRef: (initial: unknown) => {
      const index = harness.refIndex++;
      return (harness.refs[index] ??= {
        current: index === 0 ? { clientWidth: 640, clientHeight: 480 } : initial,
      });
    },
    useState: (initial: unknown) => {
      const index = harness.stateIndex++;
      if (!(index in harness.states)) harness.states[index] = initial;
      return [harness.states[index], (value: unknown) => (harness.states[index] = value)];
    },
    useEffect: (create: () => void | (() => void), deps: readonly unknown[]) => {
      const index = harness.effectIndex++;
      const previous = harness.effects[index];
      if (
        previous &&
        deps.length === previous.deps.length &&
        deps.every((item, i) => Object.is(item, previous.deps[i]))
      )
        return;
      harness.pending.push(() => {
        previous?.cleanup?.();
        harness.effects[index] = { deps, cleanup: create() || undefined };
      });
    },
  };
});
vi.mock("../../app/useTerminalStream", () => ({
  useTerminalStream: (
    _id: string,
    _runId: string,
    _live: boolean,
    handlers: TerminalStreamHandlers,
  ) => {
    harness.handlers = handlers;
    return { attached: true, gapped: false, error: null, send: vi.fn(), resize: vi.fn() };
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options: Record<string, unknown>;
    cols = 80;
    rows = 24;
    pending: string[] = [];
    rendered = "";
    disposed = false;
    constructor(options: Record<string, unknown>) {
      this.options = options;
      harness.terminals.push(this);
    }
    loadAddon() {}
    open() {}
    focus = vi.fn();
    buffer = { onBufferChange: () => ({ dispose() {} }) };
    onWriteParsed() {
      return { dispose() {} };
    }
    onResize() {
      return { dispose() {} };
    }
    onRender() {
      return { dispose() {} };
    }
    onSelectionChange() {
      return { dispose() {} };
    }
    onData() {
      return { dispose() {} };
    }
    reset() {
      this.rendered = "";
    }
    write(bytes: Uint8Array) {
      this.pending.push(new TextDecoder().decode(bytes));
    }
    dispose() {
      this.disposed = true;
    }
    flush() {
      if (!this.disposed) this.rendered += this.pending.splice(0).join("");
    }
  },
}));

beforeEach(() => {
  harness.refs = [];
  harness.effects = [];
  harness.pending = [];
  harness.states = [];
  harness.terminals = [];
  harness.handlers = null;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  for (const effect of harness.effects) effect.cleanup?.();
  vi.unstubAllGlobals();
});

function render(session: SessionView) {
  harness.refIndex = 0;
  harness.stateIndex = 0;
  harness.effectIndex = 0;
  const element = TerminalHost({ session, live: true, onStart: vi.fn() });
  for (const effect of harness.pending.splice(0)) effect();
  return element;
}

function replay(sessionId: string, text: string) {
  const bytes = new TextEncoder().encode(text);
  harness.handlers!.onAttach({
    sessionId,
    generation: 1,
    ptyAttached: true,
    emitted: bytes.length,
    chunks: [{ stream: "stdout", data: encodeBase64(bytes) }],
    buffer: { bytes: bytes.length, lines: 1, droppedBytes: 0 },
  });
}

describe("terminal surface isolation", () => {
  it.each(["starting", "stopping"] as const)("does not offer another start while %s", (status) => {
    const source = FIXTURE_SESSIONS[0];
    const markup = renderToStaticMarkup(
      render({
        ...source,
        runtime: { ...source.runtime, status },
      }),
    );
    expect(markup).not.toContain("会话未运行");
    expect(markup).not.toContain(`启动 ${source.config.name}`);
  });

  it("retains the start action after the run has ended", () => {
    const source = FIXTURE_SESSIONS[0];
    const markup = renderToStaticMarkup(
      render({
        ...source,
        runtime: { ...source.runtime, status: "exited", pid: null, health: null },
      }),
    );
    expect(markup).toContain("会话未运行");
    expect(markup).toContain(`启动 ${source.config.name}`);
  });
  it.each(["session", "run"] as const)(
    "discards the previous emulator's pending writes on a %s change",
    (change) => {
      const source = FIXTURE_SESSIONS[5];
      const first = { ...source, runtime: { ...source.runtime, runId: "run-1" } };
      render(first);
      replay(first.config.id, "old prompt");
      harness.handlers!.onData(new TextEncoder().encode("old queued output"));

      const next =
        change === "session"
          ? {
              ...first,
              config: { ...first.config, id: "other-terminal" },
              runtime: { ...first.runtime, sessionId: "other-terminal" },
            }
          : { ...first, runtime: { ...first.runtime, runId: "run-2" } };
      render(next);
      replay(next.config.id, "new prompt");
      for (const terminal of harness.terminals) terminal.flush();

      expect(harness.terminals).toHaveLength(2);
      expect(harness.terminals[0].disposed).toBe(true);
      expect(harness.terminals[1].rendered).toBe("new prompt");
    },
  );

  it("keeps the emulator when only the same run's runtime snapshot changes", () => {
    const source = FIXTURE_SESSIONS[5];
    render(source);
    replay(source.config.id, "prompt");
    render({
      ...source,
      runtime: { ...source.runtime, buffer: { bytes: 200, lines: 3, droppedBytes: 0 } },
    });
    harness.terminals[0].flush();

    expect(harness.terminals).toHaveLength(1);
    expect(harness.terminals[0].rendered).toBe("prompt");
  });
});
