import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_SESSIONS } from "../state/fixtures";
import { createDefaultUiPreferences } from "../state/highlight-rules";
import type { HighlightSessionOverrides } from "../types/ui-preferences";
import TitleBar from "../components/title-bar/TitleBar";
import SessionHeader from "../components/session-header/SessionHeader";
import Sidebar from "../components/sidebar/Sidebar";
import TerminalHost from "../components/terminal/TerminalHost";
import LogsPanel from "../components/logs/LogsPanel";
import WorkspaceTabs from "../components/workspace/WorkspaceTabs";
import HighlightRulesDialog from "../components/highlight-rules/HighlightRulesDialog";
import SaveTerminalDialog from "../components/save-terminal/SaveTerminalDialog";
import type { HighlightRulesTarget } from "../components/highlight-rules/preferences";
import { useUiPreferences } from "./useUiPreferences";
import { useSessionRegistry } from "./useSessionRegistry";
import App from "./App";

const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  memos: [] as Array<{ deps: readonly unknown[]; value: unknown }>,
  stateIndex: 0,
  refIndex: 0,
  memoIndex: 0,
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = hooks.stateIndex++;
    if (index >= hooks.states.length)
      hooks.states[index] = typeof initial === "function" ? initial() : initial;
    return [
      hooks.states[index],
      (next: unknown) => {
        hooks.states[index] = typeof next === "function" ? next(hooks.states[index]) : next;
      },
    ];
  },
  useRef: (initial: unknown) => (hooks.refs[hooks.refIndex++] ??= { current: initial }),
  useMemo: (create: () => unknown, deps: readonly unknown[]) => {
    const index = hooks.memoIndex++;
    const previous = hooks.memos[index];
    if (
      previous &&
      previous.deps.length === deps.length &&
      deps.every((value, i) => Object.is(value, previous.deps[i]))
    )
      return previous.value;
    const value = create();
    hooks.memos[index] = { deps: [...deps], value };
    return value;
  },
  useCallback: (callback: unknown) => callback,
  useLayoutEffect: (effect: () => void) => effect(),
  useEffect: () => {},
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./useBackendPing", () => ({
  useBackendPing: () => ({ state: "connected", version: "0.4.1" }),
}));
vi.mock("./useAppUpdate", () => ({ useAppUpdate: () => ({}) }));
vi.mock("./useUiPreferences", () => ({ useUiPreferences: vi.fn() }));
vi.mock("./useSceneRun", () => ({
  useSceneRun: () => ({ run: null, start: vi.fn(), cancel: vi.fn(), clear: vi.fn() }),
}));
vi.mock("./useConfigMaintenance", () => ({
  useConfigMaintenance: () => ({ busy: false, controller: { reload: vi.fn() } }),
}));
vi.mock("./useSessionRegistry", () => ({ useSessionRegistry: vi.fn() }));
vi.mock("./useSessionRetry", () => ({
  useSessionRetry: () => ({
    notices: new Map(),
    observe: vi.fn(),
    cancel: vi.fn(),
    cancelAll: vi.fn(),
    reconnect: vi.fn(),
    validate: vi.fn(),
    clear: vi.fn(),
  }),
}));
vi.mock("./useDisplayAdvice", () => ({ useDisplayAdvice: () => vi.fn() }));
vi.mock("./useApplicationDiscovery", () => ({
  useApplicationDiscovery: () => ({ pick: vi.fn(), scan: vi.fn() }),
}));
vi.mock("./useMediaQuery", () => ({ useMediaQuery: () => false }));
vi.mock("../components/ports/usePortList", () => ({
  usePortList: () => ({ summary: "", query: "", groups: [], filtered: [], selected: null }),
}));
vi.mock("../components/terminal/TerminalHost", () => ({ default: () => null }));
vi.mock("../components/logs/LogsPanel", () => ({ default: () => null }));

let tree: ReactNode;
let preferences: ReturnType<typeof useUiPreferences>;
let registry: ReturnType<typeof useSessionRegistry>;
function render() {
  hooks.stateIndex = hooks.refIndex = hooks.memoIndex = 0;
  tree = App();
}
function nodes(node: ReactNode = tree): ReactElement<{ children?: ReactNode }>[] {
  if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null));
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node, ...nodes(node.props.children ?? null)];
}
function component<P>(type: unknown): ReactElement<P> {
  const node = nodes().find((item) => item.type === type);
  if (!node) throw new Error("Missing component");
  return node as unknown as ReactElement<P>;
}
function titlebar() {
  return component<Parameters<typeof TitleBar>[0]>(TitleBar).props;
}
function header() {
  return component<Parameters<typeof SessionHeader>[0]>(SessionHeader).props;
}
function sidebar() {
  return component<Parameters<typeof Sidebar>[0]>(Sidebar).props;
}
function dialog() {
  return component<Parameters<typeof HighlightRulesDialog>[0]>(HighlightRulesDialog).props;
}
const edited: HighlightSessionOverrides = { disabledGlobalRuleIds: ["builtin-error"], rules: [] };

beforeEach(() => {
  hooks.states = [];
  hooks.refs = [];
  hooks.memos = [];
  preferences = {
    preferences: createDefaultUiPreferences(),
    temporarySessions: {},
    loaded: true,
    loading: false,
    readError: null,
    saving: 0,
    reload: vi.fn(async () => {}),
    importPreferences: (apply) => apply(),
    save: vi.fn(async () => ({ ok: true as const, persistence: "disk" as const })),
    saveGroups: vi.fn(async () => ({ ok: true as const })),
    saveLayout: vi.fn(async () => ({ ok: true as const })),
    draftFor: vi.fn(() => ({ rules: [], disabledGlobalRuleIds: [] })),
    rulesFor: vi.fn(() => createDefaultUiPreferences().rules),
  };
  registry = {
    sessions: FIXTURE_SESSIONS.slice(0, 2),
    source: "backend",
    live: true,
    loading: false,
    error: null,
    errorAt: 0,
    initializationError: null,
    configReport: null,
    configReportError: null,
    closingSessionIds: new Set(),
    pendingLifecycleActions: new Map(),
    saveTerminal: vi.fn(async () => ({
      ok: true as const,
      sessionId: FIXTURE_SESSIONS[0].config.id,
    })),
  } as unknown as ReturnType<typeof useSessionRegistry>;
  vi.mocked(useUiPreferences).mockImplementation(() => preferences);
  vi.mocked(useSessionRegistry).mockImplementation(() => registry);
  render();
});

describe("App highlight rule integration", () => {
  it("opens global rules from the title bar independently of selection", async () => {
    titlebar().onOpenHighlightRules!();
    render();
    expect(dialog().target).toEqual({ scope: "global" });
    await dialog().onSave(dialog().target, edited);
    expect(preferences.save).toHaveBeenCalledWith({ scope: "global" }, edited);
  });

  it("keeps the opening session ID, name and scope while the sidebar changes selection", async () => {
    const original = registry.sessions[0].config;
    const next = registry.sessions[1].config;
    header().onOpenHighlightRules!();
    render();
    const captured = dialog().target;
    sidebar().onSelect(next.id);
    render();
    expect(header().config.id).toBe(next.id);
    expect(dialog().target).toEqual(captured);
    await dialog().onSave(dialog().target, edited);
    expect(preferences.save).toHaveBeenCalledWith(
      {
        scope: "session",
        sessionId: original.id,
        name: original.name,
        temporary: original.temporary === true,
      },
      edited,
    );
  });

  it("does not initialize a global editor from fallback rules while reading failed", () => {
    preferences.loaded = false;
    preferences.readError = "文件不可读";
    titlebar().onOpenHighlightRules!();
    render();
    expect(dialog().initial).toBeNull();
    expect(dialog().readError).toBe("文件不可读");
  });

  it("opens a temporary memory-only editor even when disk preferences could not be read", () => {
    const temporary = {
      ...registry.sessions[0],
      config: { ...registry.sessions[0].config, temporary: true },
    };
    registry.sessions = [temporary];
    preferences.loaded = false;
    preferences.readError = "文件不可读";
    render();
    header().onOpenHighlightRules!();
    render();
    expect(dialog().initial).not.toBeNull();
    expect(dialog().target).toMatchObject({ sessionId: temporary.config.id, temporary: true });
    expect(dialog().readError).toBe("文件不可读");
  });

  it("passes the selected session's effective rules to both output surfaces", () => {
    const rules = createDefaultUiPreferences().rules.slice(0, 1);
    preferences.preferences = { ...preferences.preferences, rules };
    render();
    expect(component<{ highlightRules: unknown }>(TerminalHost).props.highlightRules).toEqual(
      rules,
    );
    component<Parameters<typeof WorkspaceTabs>[0]>(WorkspaceTabs).props.onChange("logs");
    render();
    expect(component<{ highlightRules: unknown }>(LogsPanel).props.highlightRules).toEqual(rules);
  });

  it("keeps the rules array reference when only the selected session runtime changes", () => {
    const original = registry.sessions[0];
    const rules = component<{ highlightRules: unknown }>(TerminalHost).props.highlightRules;
    registry.sessions = [
      { ...original, runtime: { ...original.runtime, pid: (original.runtime.pid ?? 0) + 1 } },
      ...registry.sessions.slice(1),
    ];
    render();
    expect(component<{ highlightRules: unknown }>(TerminalHost).props.highlightRules).toBe(rules);

    // An actual preferences change still invalidates the cached effective rules.
    preferences.preferences = { ...preferences.preferences, rules: [] };
    render();
    expect(component<{ highlightRules: unknown }>(TerminalHost).props.highlightRules).not.toBe(
      rules,
    );
    expect(component<{ highlightRules: unknown }>(TerminalHost).props.highlightRules).toEqual([]);
  });

  it("persists previously applied temporary rules to the same stable ID when saving launch configuration", async () => {
    const original = registry.sessions[0].config;
    registry.sessions = [{ ...registry.sessions[0], config: { ...original, temporary: true } }];
    preferences.temporarySessions = { [original.id]: edited };
    vi.mocked(preferences.draftFor).mockReturnValue(edited);
    render();
    header().onAction("save-config");
    render();
    await component<Parameters<typeof SaveTerminalDialog>[0]>(SaveTerminalDialog).props.onSubmit({
      name: "保存的终端",
    });
    expect(preferences.save).toHaveBeenCalledWith(
      {
        scope: "session",
        sessionId: original.id,
        name: "保存的终端",
        temporary: false,
      } satisfies HighlightRulesTarget,
      edited,
    );
  });
});
