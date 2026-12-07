import { isValidElement, type ReactElement, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_SESSIONS } from "../state/fixtures";
import { createDefaultUiPreferences } from "../state/highlight-rules";
import type { SessionView } from "../state/session-view";
import type { ActivationOutcomeDto } from "../types/runtime";
import Sidebar from "../components/sidebar/Sidebar";
import SessionHeader from "../components/session-header/SessionHeader";
import StatusBar from "../components/status-bar/StatusBar";
import OpenChoiceDialog from "../components/open-choice/OpenChoiceDialog";
import PortOccupancyDialog from "../components/port-occupancy/PortOccupancyDialog";
import SceneGroupsDialog from "../components/scene-groups/SceneGroupsDialog";
import SceneRunPanel from "../components/scene-run/SceneRunPanel";
import RestoreLaunchDialog from "../components/restore-launch/RestoreLaunchDialog";
import SaveTerminalDialog from "../components/save-terminal/SaveTerminalDialog";
import TitleBar from "../components/title-bar/TitleBar";
import CommandPalette from "../components/command-palette/CommandPalette";
import DetailsPanel from "../components/details/DetailsPanel";
import WorkspaceTabs from "../components/workspace/WorkspaceTabs";
import TerminalHost from "../components/terminal/TerminalHost";
import { useSessionRegistry } from "./useSessionRegistry";
import { useUiPreferences } from "./useUiPreferences";
import App from "./App";

// Exercise App handlers and the real useSceneRun controller together, without
// mounting the terminal or asking a browser to simulate backend commands.
const hooks = vi.hoisted(() => ({
  states: [] as unknown[],
  refs: [] as Array<{ current: unknown }>,
  effects: [] as Array<{ effect: () => void | (() => void); deps: readonly unknown[] }>,
  stateIndex: 0,
  refIndex: 0,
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
  useMemo: (create: () => unknown) => create(),
  useCallback: (callback: unknown) => callback,
  useLayoutEffect: (effect: () => void) => effect(),
  useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
    hooks.effects.push({ effect, deps });
  },
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("./useBackendPing", () => ({
  useBackendPing: () => ({ state: "connected", version: "0.4.1" }),
}));
vi.mock("./useAppUpdate", () => ({ useAppUpdate: () => ({}) }));
vi.mock("./useSessionRegistry", () => ({ useSessionRegistry: vi.fn() }));
vi.mock("./useUiPreferences", () => ({ useUiPreferences: vi.fn() }));
vi.mock("./useConfigMaintenance", () => ({
  useConfigMaintenance: () => ({ busy: false, controller: { reload: vi.fn() } }),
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

let registry: ReturnType<typeof useSessionRegistry>;
let preferences: ReturnType<typeof useUiPreferences>;
let tree: ReactNode;
function render() {
  hooks.stateIndex = hooks.refIndex = 0;
  hooks.effects = [];
  tree = App();
}
function nodes(node: ReactNode = tree): ReactElement<{ children?: ReactNode }>[] {
  if (Array.isArray(node)) return node.flatMap((child) => nodes(child ?? null));
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [node, ...nodes(node.props.children ?? null)];
}
function props<T extends (props: never) => ReactNode>(type: T): Parameters<T>[0] {
  const componentType: unknown = type;
  const node = nodes().find((item) => item.type === componentType);
  if (!node) throw new Error("Missing component");
  return node.props as Parameters<T>[0];
}
function has(type: unknown) {
  return nodes().some((node) => node.type === type);
}
function run() {
  render();
  return props(SceneRunPanel).run;
}
async function flush() {
  for (let i = 0; i < 16; i++) await Promise.resolve();
  render();
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((answer) => {
    resolve = answer;
  });
  return { promise, resolve };
}
function runEffect(predicate: (deps: readonly unknown[]) => boolean) {
  const entry = hooks.effects.find(({ deps }) => predicate(deps));
  if (!entry) throw new Error("Missing App effect");
  return entry.effect();
}
function session(id: string): SessionView {
  const base = FIXTURE_SESSIONS[0];
  return {
    ...base,
    busy: false,
    config: {
      ...base.config,
      id,
      name: id === "one" ? "应用一" : "应用二",
      port: 8000,
      temporary: false,
      lifecycle: "managed",
    },
    runtime: { ...base.runtime, sessionId: id, status: "stopped", external: false, launch: null },
  };
}
function outcome(id: string): ActivationOutcomeDto {
  return {
    started: true,
    runtime: {
      ...registry.sessions.find((item) => item.config.id === id)!.runtime,
      status: "running",
    },
  };
}
function start(action: "start" | "stop" = "start") {
  props(Sidebar).onGroupAction!("work", action);
}

beforeEach(() => {
  hooks.states = [];
  hooks.refs = [];
  vi.mocked(invoke)
    .mockReset()
    .mockResolvedValue({ prompt: false, port: 8000, failure: null, rows: [] });
  vi.mocked(listen).mockReset();
  registry = {
    sessions: [session("one"), session("two")],
    live: true,
    source: "backend",
    loading: false,
    error: null,
    errorAt: 0,
    initializationError: null,
    configReport: null,
    configReportError: null,
    closingSessionIds: new Set(),
    pendingLifecycleActions: new Map(),
    activate: vi.fn(async (id: string) => outcome(id)),
    resolveOpen: vi.fn(async (id: string) => outcome(id)),
    activateWithResult: vi.fn(async (id: string) => ({ ok: true as const, outcome: outcome(id) })),
    resolveOpenWithResult: vi.fn(async (id: string) => ({
      ok: true as const,
      outcome: outcome(id),
    })),
    stopWithResult: vi.fn(async () => ({ ok: true as const })),
    restart: vi.fn(),
    saveTerminal: vi.fn(async () => ({ ok: true as const })),
  } as unknown as ReturnType<typeof useSessionRegistry>;
  preferences = {
    preferences: {
      ...createDefaultUiPreferences(),
      layout: {
        sessionOrder: [],
        collapsedGroupIds: [],
        selectedSessionId: null,
        lastLaunchSessionIds: [],
      },
      groups: [{ id: "work", name: "工作组", sessionIds: ["one", "two"] }],
    },
    temporarySessions: {},
    loaded: true,
    loading: false,
    saving: 0,
    readError: null,
    importPreferences: (apply: () => Promise<unknown>) => apply(),
    saveGroups: vi.fn(async () => ({ ok: true })),
    saveLayout: vi.fn(async () => ({ ok: true })),
  } as unknown as ReturnType<typeof useUiPreferences>;
  vi.mocked(useSessionRegistry).mockImplementation(() => registry);
  vi.mocked(useUiPreferences).mockImplementation(() => preferences);
  render();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("App scene operations", () => {
  it("uses the complete saved group while the sidebar search hides another member", async () => {
    props(Sidebar).onQueryChange("应用一");
    render();
    expect(props(Sidebar).groups[0].items.map((item) => item.config.id)).toEqual(["one"]);
    start();
    await flush();
    expect(vi.mocked(registry.activateWithResult).mock.calls.map(([id]) => id)).toEqual([
      "one",
      "two",
    ]);
    expect(run().items.map((item) => item.status)).toEqual(["success", "success"]);
    expect(registry.activate).not.toHaveBeenCalled();
  });

  it("waits for occupancy, activate and open resolution before touching the next member", async () => {
    vi.mocked(invoke).mockResolvedValue({
      prompt: true,
      port: 8000,
      failure: "不可读取",
      rows: [],
    });
    vi.mocked(registry.activateWithResult).mockImplementation(async (id) => ({
      ok: true,
      outcome: { ...outcome(id), started: false, choice: { reason: "已有实例", candidates: [] } },
    }));
    const resolution = deferred<Awaited<ReturnType<typeof registry.resolveOpenWithResult>>>();
    vi.mocked(registry.resolveOpenWithResult).mockReturnValueOnce(resolution.promise);
    start();
    await flush();
    expect(props(PortOccupancyDialog).sessionName).toBe("应用一");
    expect(registry.activateWithResult).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);
    props(PortOccupancyDialog).onContinue();
    await flush();
    expect(props(OpenChoiceDialog).sessionName).toBe("应用一");
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(run().items.map((item) => item.status)).toEqual(["running", "pending"]);
    props(OpenChoiceDialog).onResolve({ kind: "new" });
    await flush();
    expect(registry.resolveOpenWithResult).toHaveBeenCalledWith("one", { kind: "new" });
    expect(invoke).toHaveBeenCalledTimes(1);
    resolution.resolve({ ok: true, outcome: outcome("one") });
    await flush();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(props(PortOccupancyDialog).sessionName).toBe("应用二");
    props(PortOccupancyDialog).onClose();
    await flush();
  });

  it.each(["occupancy", "open"])(
    "cancels the current %s question and all later members",
    async (question) => {
      if (question === "occupancy") {
        vi.mocked(invoke).mockResolvedValue({
          prompt: true,
          port: 8000,
          failure: "不可读取",
          rows: [],
        });
      } else {
        vi.mocked(registry.activateWithResult).mockResolvedValueOnce({
          ok: true,
          outcome: { ...outcome("one"), choice: { reason: "已有实例", candidates: [] } },
        });
      }
      start();
      await flush();
      if (question === "occupancy") props(PortOccupancyDialog).onClose();
      else props(OpenChoiceDialog).onClose();
      await flush();
      expect(run().running).toBe(false);
      expect(run().items.map((item) => item.status)).toEqual(["cancelled", "cancelled"]);
      expect(registry.resolveOpenWithResult).not.toHaveBeenCalled();
      expect(vi.mocked(registry.activateWithResult).mock.calls.some(([id]) => id === "two")).toBe(
        false,
      );
      expect(has(PortOccupancyDialog)).toBe(false);
      expect(has(OpenChoiceDialog)).toBe(false);
    },
  );

  it("cancels a pending question from the nonmodal progress panel", async () => {
    vi.mocked(invoke).mockResolvedValue({
      prompt: true,
      port: 8000,
      failure: "不可读取",
      rows: [],
    });
    start();
    await flush();
    props(SceneRunPanel).onCancel();
    await flush();
    expect(run().items.map((item) => item.status)).toEqual(["cancelled", "cancelled"]);
    expect(has(PortOccupancyDialog)).toBe(false);
    expect(registry.activateWithResult).not.toHaveBeenCalled();
  });

  it("keeps the real result of a submitted command when cancelling later members", async () => {
    const command = deferred<Awaited<ReturnType<typeof registry.activateWithResult>>>();
    vi.mocked(registry.activateWithResult).mockReturnValueOnce(command.promise);
    start();
    await flush();
    props(SceneRunPanel).onCancel();
    render();
    expect(run().running).toBe(true);
    expect(run().items[0].status).toBe("running");
    command.resolve({ ok: true, outcome: outcome("one") });
    await flush();
    expect(run().items.map((item) => item.status)).toEqual(["success", "cancelled"]);
    expect(registry.activateWithResult).toHaveBeenCalledTimes(1);
  });

  it("does not show a late occupancy question after cancelling its backend read", async () => {
    const read = deferred<unknown>();
    vi.mocked(invoke).mockReturnValueOnce(read.promise);
    start();
    render();
    props(SceneRunPanel).onCancel();
    read.resolve({ prompt: true, port: 8000, failure: "不可读取", rows: [] });
    await flush();
    expect(has(PortOccupancyDialog)).toBe(false);
    expect(registry.activateWithResult).not.toHaveBeenCalled();
    expect(run().items.map((item) => item.status)).toEqual(["cancelled", "cancelled"]);
  });

  it("continues ordinary failures using each command's own result", async () => {
    registry.error = "另一个操作的旧错误";
    vi.mocked(registry.activateWithResult).mockResolvedValueOnce({
      ok: false,
      message: "启动被拒绝",
    });
    start();
    await flush();
    expect(run().items.map((item) => [item.status, item.message])).toEqual([
      ["failed", "启动被拒绝"],
      ["success", "已启动"],
    ]);
  });

  it("reads a later member's current runtime and pending request before executing it", async () => {
    const command = deferred<Awaited<ReturnType<typeof registry.activateWithResult>>>();
    vi.mocked(registry.activateWithResult).mockReturnValueOnce(command.promise);
    start();
    await flush();
    registry = { ...registry, pendingLifecycleActions: new Map([["two", "stop"]]) };
    render();
    command.resolve({ ok: true, outcome: outcome("one") });
    await flush();
    expect(run().items[1]).toMatchObject({ status: "skipped", message: "已有会话操作正在进行" });
    expect(registry.activateWithResult).toHaveBeenCalledTimes(1);
  });

  it("rechecks state after confirmation instead of starting a session now stopping", async () => {
    vi.mocked(invoke).mockResolvedValue({
      prompt: true,
      port: 8000,
      failure: "不可读取",
      rows: [],
    });
    start();
    await flush();
    registry.sessions = registry.sessions.map((item) => ({
      ...item,
      runtime: { ...item.runtime, status: "stopping" },
    }));
    render();
    props(PortOccupancyDialog).onContinue();
    await flush();
    expect(registry.activateWithResult).not.toHaveBeenCalled();
    expect(run().items.map((item) => item.status)).toEqual(["skipped", "skipped"]);
  });

  it("skips running and starting members without checking their ports or activating", async () => {
    registry.sessions[0].runtime.status = "running";
    registry.sessions[1].runtime.status = "starting";
    render();
    start();
    await flush();
    expect(invoke).not.toHaveBeenCalled();
    expect(registry.activateWithResult).not.toHaveBeenCalled();
    expect(run().items.map((item) => item.status)).toEqual(["skipped", "skipped"]);
  });

  it("stops in reverse order, continues failures and skips independent or external runs", async () => {
    registry.sessions = [
      session("one"),
      session("two"),
      session("external"),
      session("independent"),
    ];
    registry.sessions.forEach((item) => {
      item.runtime.status = "running";
    });
    registry.sessions[2].runtime.external = true;
    registry.sessions[3].config.lifecycle = "independent";
    preferences.preferences.groups![0].sessionIds = ["one", "two", "external", "independent"];
    vi.mocked(registry.stopWithResult).mockResolvedValueOnce({ ok: false, message: "停止失败" });
    render();
    start("stop");
    await flush();
    expect(vi.mocked(registry.stopWithResult).mock.calls.map(([id]) => id)).toEqual(["two", "one"]);
    expect(run().items.map((item) => [item.sessionId, item.status])).toEqual([
      ["independent", "skipped"],
      ["external", "skipped"],
      ["two", "failed"],
      ["one", "success"],
    ]);
  });

  it("refuses a second group and a manual start while a group owns the confirmation chain", async () => {
    const read = deferred<unknown>();
    vi.mocked(invoke).mockReturnValueOnce(read.promise);
    start();
    render();
    start("stop");
    props(SessionHeader).onAction("start");
    expect(registry.stopWithResult).not.toHaveBeenCalled();
    expect(registry.activate).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);
    props(SceneRunPanel).onCancel();
    read.resolve({ prompt: false, port: 8000, failure: null, rows: [] });
    await flush();
  });

  it("refuses groups during a manual occupancy read and retains the manual continue path", async () => {
    const read = deferred<unknown>();
    vi.mocked(invoke).mockReturnValueOnce(read.promise);
    props(SessionHeader).onAction("start");
    start();
    render();
    expect(has(SceneRunPanel)).toBe(false);
    expect(props(StatusBar).notice).toContain("请先完成或取消当前确认");
    read.resolve({ prompt: true, port: 8000, failure: "不可读取", rows: [] });
    await flush();
    start();
    render();
    expect(has(SceneRunPanel)).toBe(false);
    props(PortOccupancyDialog).onContinue();
    await flush();
    expect(registry.activate).toHaveBeenCalledWith("one");
    expect(registry.activateWithResult).not.toHaveBeenCalled();
    start();
    await flush();
    expect(run().items.map((item) => item.status)).toEqual(["success", "success"]);
  });

  it("keeps the manual open-choice resolution tied to its original session", async () => {
    registry.sessions[0].config.port = undefined;
    vi.mocked(registry.activate).mockResolvedValueOnce({
      ...outcome("one"),
      choice: { reason: "已有实例", candidates: [] },
    });
    render();
    props(SessionHeader).onAction("start");
    await flush();
    start();
    render();
    expect(has(SceneRunPanel)).toBe(false);
    props(Sidebar).onSelect("two");
    render();
    props(OpenChoiceDialog).onResolve({ kind: "new" });
    await flush();
    expect(registry.resolveOpen).toHaveBeenCalledWith("one", { kind: "new" });
    expect(registry.resolveOpenWithResult).not.toHaveBeenCalled();
    start();
    await flush();
    expect(run().items.map((item) => item.status)).toEqual(["success", "success"]);
  });

  it("closes finished results and leaves no modal progress surface", async () => {
    start();
    await flush();
    expect(run().running).toBe(false);
    props(SceneRunPanel).onClose();
    render();
    expect(has(SceneRunPanel)).toBe(false);
  });
});

describe("App scene group editing", () => {
  it("passes saved applications and keeps a failed save open with its error", async () => {
    registry.sessions.push({
      ...session("temp"),
      config: { ...session("temp").config, temporary: true },
    });
    vi.mocked(preferences.saveGroups).mockResolvedValueOnce({ ok: false, message: "文件只读" });
    render();
    props(Sidebar).onManageGroups!();
    render();
    expect(props(SceneGroupsDialog).sessions.map((item) => item.config.id)).toEqual(["one", "two"]);
    const groups = [{ id: "empty", name: "空组", sessionIds: [] }];
    const readiness = { enabled: true, timeoutSeconds: 35 };
    expect(props(SceneGroupsDialog).readiness).toEqual({ enabled: false, timeoutSeconds: 120 });
    expect(await props(SceneGroupsDialog).onSave(groups, readiness)).toEqual({
      ok: false,
      message: "文件只读",
    });
    render();
    expect(preferences.saveGroups).toHaveBeenCalledWith(groups, readiness);
    expect(props(SceneGroupsDialog).error).toBe("文件只读");
  });
});

describe("App command palette", () => {
  it("opens from the title bar and operates the requested application independently of selection", () => {
    registry.sessions[1].runtime.status = "running";
    registry.stop = vi.fn();
    registry.openDirectory = vi.fn();
    render();
    expect(props(CommandPalette).open).toBe(false);
    props(TitleBar).onOpenCommandPalette!();
    render();
    expect(props(CommandPalette).open).toBe(true);
    expect(props(Sidebar).selectedId).toBe("one");
    props(CommandPalette).actions.stop("two");
    props(CommandPalette).actions.openDirectory("two");
    expect(registry.stop).toHaveBeenCalledExactlyOnceWith("two");
    expect(registry.openDirectory).toHaveBeenCalledExactlyOnceWith("two");
    expect(props(Sidebar).selectedId).toBe("one");
    props(CommandPalette).onSelectSession("two");
    render();
    expect(props(Sidebar).selectedId).toBe("two");
  });

  it("rechecks pending and removed targets before dispatching stale menu actions", () => {
    registry.sessions[1].runtime.status = "running";
    registry.stop = vi.fn();
    registry.restart = vi.fn();
    render();
    const actions = props(CommandPalette).actions;
    registry.pendingLifecycleActions = new Map([["two", "restart"]]);
    actions.stop("two");
    actions.restart("two");
    expect(registry.stop).not.toHaveBeenCalled();
    expect(registry.restart).not.toHaveBeenCalled();
    registry.pendingLifecycleActions = new Map();
    registry.sessions = [registry.sessions[0]];
    actions.stop("two");
    expect(registry.stop).not.toHaveBeenCalled();
  });

  it("uses the existing occupancy confirmation when starting a different target", async () => {
    props(CommandPalette).actions.start("two");
    await flush();
    expect(invoke).toHaveBeenCalledWith("port_occupancy", { sessionId: "two" });
    expect(registry.activate).toHaveBeenCalledWith("two");
    expect(registry.activateWithResult).not.toHaveBeenCalled();
  });

  it("supplies the backend version and notice handler to the diagnostic summary", () => {
    props(WorkspaceTabs).onChange("details");
    render();
    expect(props(DetailsPanel).appVersion).toBe("0.4.1");
    props(DetailsPanel).onNotice!("摘要已复制");
    render();
    expect(props(StatusBar).notice).toBe("摘要已复制");
  });
});

describe("App F06 workspace selection", () => {
  beforeEach(() => {
    hooks.states = [];
    hooks.refs = [];
  });

  it("selects a real backend session from a non-fixture hash", () => {
    vi.stubGlobal("window", {
      location: { hash: "#session=real-backend" },
    });
    registry.sessions = [session("real-backend")];
    preferences.preferences.groups = [{ id: "work", name: "工作组", sessionIds: ["real-backend"] }];
    render();

    expect(props(Sidebar).selectedId).toBe("real-backend");
  });

  it("restores the saved selection only after preferences are loaded and the backend is ready", async () => {
    preferences.preferences.layout!.selectedSessionId = "two";
    preferences.loaded = false;
    registry.source = "loading";
    render();
    runEffect(
      (deps) =>
        deps.length === 5 && deps.includes(registry.source) && deps.includes(preferences.loaded),
    );
    render();
    expect(props(Sidebar).selectedId).toBe("one");

    preferences.loaded = true;
    render();
    runEffect(
      (deps) =>
        deps.length === 5 && deps.includes(registry.source) && deps.includes(preferences.loaded),
    );
    render();
    expect(props(Sidebar).selectedId).toBe("one");

    registry.source = "backend";
    preferences.readError = "无法读取偏好";
    render();
    runEffect(
      (deps) =>
        deps.length === 5 && deps.includes(registry.source) && deps.includes(preferences.readError),
    );
    render();
    expect(props(Sidebar).selectedId).toBe("one");

    preferences.readError = null;
    render();
    runEffect(
      (deps) =>
        deps.length === 5 && deps.includes(registry.source) && deps.includes(preferences.loaded),
    );
    await Promise.resolve();
    render();
    expect(props(Sidebar).selectedId).toBe("two");
  });

  it("does not save the derived first session when there is no saved selection", () => {
    preferences.preferences.layout!.selectedSessionId = null;
    render();

    expect(props(Sidebar).selectedId).toBe("one");
    expect(preferences.saveLayout).not.toHaveBeenCalled();
  });

  it("lets a later user selection beat both delayed preferences and launch focus", async () => {
    vi.stubGlobal("window", { location: { hash: "" } });
    preferences.loaded = false;
    preferences.preferences.layout!.selectedSessionId = "one";
    const focus = deferred<unknown>();
    vi.mocked(invoke).mockReturnValueOnce(focus.promise);
    vi.mocked(listen).mockImplementation(async () => () => {});
    render();
    runEffect((deps) => deps.length === 3 && deps[0] === "connected");
    await Promise.resolve();
    await Promise.resolve();

    props(Sidebar).onSelect("two");
    render();
    preferences.loaded = true;
    render();
    runEffect(
      (deps) =>
        deps.length === 5 && deps.includes(registry.source) && deps.includes(preferences.loaded),
    );
    render();
    focus.resolve("one");
    await Promise.resolve();
    await Promise.resolve();
    render();

    expect(props(Sidebar).selectedId).toBe("two");
  });

  it("selects and requests terminal focus when creation completes without a newer intent", async () => {
    const creation = deferred<string | null>();
    registry.createTerminal = vi.fn(() => creation.promise);
    render();
    props(WorkspaceTabs).onChange("details");
    render();

    props(Sidebar).onAdd();
    registry.sessions.push(session("created"));
    creation.resolve("created");
    await flush();

    expect(props(Sidebar).selectedId).toBe("created");
    expect(props(WorkspaceTabs).active).toBe("terminal");
    expect(props(TerminalHost).focusRequest).toBe(1);
    expect(preferences.saveLayout).toHaveBeenLastCalledWith({ selectedSessionId: "created" });
  });

  it("preserves a later user selection and tab when an earlier creation completes", async () => {
    const creation = deferred<string | null>();
    registry.createTerminal = vi.fn(() => creation.promise);
    render();
    props(Sidebar).onAdd();
    props(Sidebar).onSelect("two");
    render();
    props(WorkspaceTabs).onChange("details");
    render();

    registry.sessions.push(session("created"));
    creation.resolve("created");
    await flush();

    expect(props(Sidebar).selectedId).toBe("two");
    expect(props(WorkspaceTabs).active).toBe("details");
    expect(preferences.saveLayout).toHaveBeenCalledExactlyOnceWith({ selectedSessionId: "two" });
  });

  it.each(["older-first", "newer-first"])(
    "gives only the latest creation selection and focus when replies arrive %s",
    async (order) => {
      const older = deferred<string | null>();
      const newer = deferred<string | null>();
      registry.createTerminal = vi
        .fn()
        .mockReturnValueOnce(older.promise)
        .mockReturnValueOnce(newer.promise);
      render();
      props(Sidebar).onSelect("two");
      render();
      props(Sidebar).onAdd();
      props(Sidebar).onAdd();

      if (order === "older-first") {
        registry.sessions.push(session("older"));
        older.resolve("older");
        await flush();
        expect(props(Sidebar).selectedId).toBe("two");
        expect(props(TerminalHost).focusRequest).toBe(0);
      }
      registry.sessions.push(session("newer"));
      newer.resolve("newer");
      await flush();
      expect(props(Sidebar).selectedId).toBe("newer");
      expect(props(TerminalHost).focusRequest).toBe(1);

      if (order === "newer-first") {
        registry.sessions.push(session("older"));
        older.resolve("older");
        await flush();
      }
      expect(props(Sidebar).selectedId).toBe("newer");
      expect(props(TerminalHost).focusRequest).toBe(1);
      expect(preferences.saveLayout).toHaveBeenCalledTimes(2);
      expect(preferences.saveLayout).toHaveBeenLastCalledWith({ selectedSessionId: "newer" });
    },
  );

  it("lets a user click replace an explicit hash selection", () => {
    vi.stubGlobal("window", { location: { hash: "#session=one" } });
    render();
    expect(props(Sidebar).selectedId).toBe("one");

    props(Sidebar).onSelect("two");
    render();
    expect(props(Sidebar).selectedId).toBe("two");
  });
});

describe("App F06 launch history", () => {
  beforeEach(() => {
    hooks.states = [];
    hooks.refs = [];
  });

  it("does not clear previous launch history when the first snapshot is all stopped", () => {
    preferences.preferences.layout!.lastLaunchSessionIds = ["one"];
    registry.sessions.forEach((item) => {
      item.runtime.status = "stopped";
    });
    render();

    expect(preferences.saveLayout).not.toHaveBeenCalled();
    expect(preferences.preferences.layout!.lastLaunchSessionIds).toEqual(["one"]);
  });

  it("starts a new visit set with running stable members and does not retain old history", async () => {
    registry.sessions = [session("one"), session("two"), session("three")];
    registry.sessions[0].runtime.status = "running";
    preferences.preferences.groups = [
      { id: "work", name: "工作组", sessionIds: ["one", "two", "three"] },
    ];
    preferences.preferences.layout!.lastLaunchSessionIds = ["old"];
    render();

    start();
    await flush();

    expect(
      vi.mocked(preferences.saveLayout).mock.calls.map(([patch]) => patch.lastLaunchSessionIds),
    ).toEqual([
      ["one", "two"],
      ["one", "two", "three"],
    ]);
    expect(run().items.map((item) => [item.sessionId, item.status])).toEqual([
      ["one", "skipped"],
      ["two", "success"],
      ["three", "success"],
    ]);
  });

  it("keeps B in the visit set when A's delayed save resolves before the next success", async () => {
    registry.sessions = [session("one"), session("two"), session("three")];
    preferences.preferences.groups = [
      { id: "work", name: "工作组", sessionIds: ["one", "two", "three"] },
    ];
    preferences.preferences.layout!.lastLaunchSessionIds = ["old"];
    const saveReplies = [
      deferred<{ ok: boolean }>(),
      deferred<{ ok: boolean }>(),
      deferred<{ ok: boolean }>(),
    ];
    let saveIndex = 0;
    vi.mocked(preferences.saveLayout).mockImplementation((patch) => {
      preferences.saving += 1;
      const reply = saveReplies[saveIndex++]!;
      return reply.promise.then((result) => {
        preferences.preferences.layout = { ...preferences.preferences.layout!, ...patch };
        preferences.saving -= 1;
        return result;
      });
    });
    vi.mocked(registry.activateWithResult).mockImplementation(async (id) => {
      if (id === "three") {
        saveReplies[0]!.resolve({ ok: true });
        await Promise.resolve();
        await Promise.resolve();
        render();
        runEffect((deps) => deps.length === 2 && deps[1] === preferences.saving);
      }
      return { ok: true, outcome: outcome(id) };
    });
    render();

    start();
    await flush();

    expect(
      vi
        .mocked(preferences.saveLayout)
        .mock.calls.map(([patch]) => patch.lastLaunchSessionIds)
        .filter((ids): ids is string[] => ids !== undefined),
    ).toEqual([["one"], ["one", "two"], ["one", "two", "three"]]);
    expect(run().items.map(({ sessionId, status }) => [sessionId, status])).toEqual([
      ["one", "success"],
      ["two", "success"],
      ["three", "success"],
    ]);
  });

  it("freezes restore candidates after a later successful launch updates history", async () => {
    registry.sessions = [session("one"), session("two")];
    registry.sessions[0].runtime.status = "running";
    preferences.preferences.groups = [{ id: "work", name: "工作组", sessionIds: ["two"] }];
    preferences.preferences.layout!.lastLaunchSessionIds = ["one", "missing"];
    render();

    start();
    await flush();
    expect(preferences.saveLayout).toHaveBeenCalledWith({ lastLaunchSessionIds: ["one", "two"] });
    preferences.preferences.layout!.lastLaunchSessionIds = ["one", "two"];
    vi.mocked(registry.activateWithResult).mockClear();
    render();
    props(TitleBar).onOpenRestoreLaunch!();
    render();
    expect(props(RestoreLaunchDialog).candidates.map(({ id }) => id)).toEqual(["one", "missing"]);
    expect(props(RestoreLaunchDialog).candidates).toEqual([
      expect.objectContaining({ id: "one", available: true, running: true }),
      expect.objectContaining({ id: "missing", available: false }),
    ]);
    expect(Object.keys(props(RestoreLaunchDialog).candidates[0]!).sort()).toEqual([
      "available",
      "id",
      "name",
      "running",
    ]);

    props(RestoreLaunchDialog).onConfirm(["one", "missing"]);
    await flush();

    expect(
      run().items.map(({ sessionId, status, message }) => [sessionId, status, message]),
    ).toEqual([
      ["one", "success", "已运行，将复用"],
      ["missing", "skipped", "会话已不存在"],
    ]);
    expect(registry.activateWithResult).not.toHaveBeenCalled();
    expect(registry.activate).not.toHaveBeenCalled();
    expect(registry.restart).not.toHaveBeenCalled();
  });

  it("records a restore made entirely of running sessions without starting them again", async () => {
    registry.sessions = [session("one"), session("two")];
    registry.sessions.forEach((item) => {
      item.runtime.status = "running";
    });
    preferences.preferences.layout!.lastLaunchSessionIds = ["one", "two"];
    render();

    props(TitleBar).onOpenRestoreLaunch!();
    render();
    props(RestoreLaunchDialog).onConfirm(["one", "two"]);
    await flush();

    expect(run().items.map(({ status, message }) => [status, message])).toEqual([
      ["success", "已运行，将复用"],
      ["success", "已运行，将复用"],
    ]);
    expect(registry.activateWithResult).not.toHaveBeenCalled();
    expect(registry.activate).not.toHaveBeenCalled();
    expect(registry.restart).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(preferences.saveLayout)
        .mock.calls.map(([patch]) => patch.lastLaunchSessionIds)
        .filter((ids): ids is string[] => ids !== undefined),
    ).toEqual([
      ["one", "two"],
      ["one", "two"],
    ]);
  });

  it("does not count a stopped temporary terminal when its launch config is saved", async () => {
    const temporary = session("temporary");
    temporary.config.temporary = true;
    registry.sessions = [temporary];
    render();

    props(SessionHeader).onAction("save-config");
    render();
    await props(SaveTerminalDialog).onSubmit({ name: "已保存终端" });

    expect(registry.saveTerminal).toHaveBeenCalledWith("temporary", { name: "已保存终端" });
    expect(preferences.saveLayout).not.toHaveBeenCalled();
  });

  it("counts a running temporary terminal after its launch config is saved", async () => {
    const temporary = session("temporary");
    temporary.config.temporary = true;
    temporary.runtime.status = "running";
    registry.sessions = [temporary];
    render();

    props(SessionHeader).onAction("save-config");
    render();
    await props(SaveTerminalDialog).onSubmit({ name: "已保存终端" });

    expect(preferences.saveLayout).toHaveBeenCalledWith({ lastLaunchSessionIds: ["temporary"] });
  });
});
