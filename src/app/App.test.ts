import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listen } from "@tauri-apps/api/event";
import { FIXTURE_SESSIONS } from "../state/fixtures";
import { SESSION_FOCUS_REQUESTED } from "../types/tray";
import App from "./App";
import { useSessionRegistry, type SessionRegistry } from "./useSessionRegistry";
import { useMediaQuery } from "./useMediaQuery";

const navigation = vi.hoisted(() => ({
  capture: false,
  railView: "ports",
  tab: "logs",
  selectedId: null as string | null,
  effects: [] as Array<{
    effect: () => void | (() => void);
    deps: readonly unknown[];
  }>,
}));

const retryHarness = vi.hoisted(() => ({
  observe: vi.fn(),
  cancelAll: vi.fn(),
  reconnect: vi.fn(),
  validate: vi.fn(),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const result = actual.useState(initial);
      if (!navigation.capture) return result;
      if (initial === "sessions") {
        return [
          navigation.railView,
          (next: string) => {
            navigation.railView = next;
          },
        ];
      }
      if (initial === "terminal") {
        return [
          navigation.tab,
          (next: string) => {
            navigation.tab = next;
          },
        ];
      }
      if (typeof initial === "function" && typeof result[0] === "string") {
        return [
          navigation.selectedId ?? result[0],
          (next: string) => {
            navigation.selectedId = next;
          },
        ];
      }
      return result;
    },
    useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
      if (navigation.capture) navigation.effects.push({ effect, deps });
      else actual.useEffect(effect, deps);
    },
  };
});
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("./useAppUpdate", () => ({ useAppUpdate: () => ({}) }));
vi.mock("../components/logs/LogsPanel", () => ({
  default: () => createElement("div", { "data-testid": "logs-panel" }),
}));
vi.mock("../components/ports/usePortList", () => ({
  usePortList: () => ({
    summary: "0 监听",
    query: "",
    setQuery: vi.fn(),
    groups: [],
    filtered: [],
    selected: null,
    select: vi.fn(),
    empty: null,
    caption: "尚未检查",
    inProgress: false,
    refresh: vi.fn(),
  }),
}));

vi.mock("./useBackendPing", () => ({
  useBackendPing: () => ({ state: "connected", version: "0.1.0" }),
}));
vi.mock("./useSessionRegistry", () => ({ useSessionRegistry: vi.fn() }));
vi.mock("./useSessionRetry", () => ({
  useSessionRetry: () => ({
    notices: new Map(),
    observe: retryHarness.observe,
    cancel: vi.fn(),
    cancelAll: retryHarness.cancelAll,
    reconnect: retryHarness.reconnect,
    validate: retryHarness.validate,
    clear: vi.fn(),
  }),
}));
vi.mock("./useMediaQuery", () => ({ useMediaQuery: vi.fn() }));
vi.mock("./tauriWindowHost", () => ({ tauriWindowHost: () => null }));
// xterm needs a browser; the empty workspace must never mount it.
vi.mock("../components/terminal/TerminalHost", () => ({
  default: () => createElement("div", { "data-testid": "terminal-host" }),
}));

let registry: SessionRegistry;
beforeEach(() => {
  navigation.capture = false;
  navigation.railView = "ports";
  navigation.tab = "logs";
  navigation.selectedId = null;
  navigation.effects = [];
  retryHarness.observe.mockReset();
  retryHarness.cancelAll.mockReset();
  retryHarness.reconnect.mockReset();
  retryHarness.validate.mockReset();
  vi.mocked(listen)
    .mockReset()
    .mockResolvedValue(() => {});
  registry = {
    sessions: [],
    source: "backend",
    live: true,
    observedRuntimeEvents: [],
    loading: false,
    error: null,
    errorAt: 0,
    initializationError: null,
    configReport: { fileStatus: "missing", configPath: "config.yaml", sessions: [], errors: [] },
    configReportError: null,
    adoptConfigReport: vi.fn(),
    activate: vi.fn(),
    activateWithResult: vi.fn(),
    resolveOpen: vi.fn(),
    resolveOpenWithResult: vi.fn(),
    stopWithResult: vi.fn(),
    stop: vi.fn(),
    restart: vi.fn(),
    forceStop: vi.fn(),
    openUrl: vi.fn(),
    openDirectory: vi.fn(),
    createTerminal: vi.fn(),
    addApplication: vi.fn(),
    updateApplication: vi.fn(),
    saveTerminal: vi.fn(),
    closeTerminal: vi.fn(),
    closingSessionIds: new Set(),
    pendingLifecycleActions: new Map(),
    removeApplication: vi.fn(),
  };
  vi.mocked(useSessionRegistry).mockReturnValue(registry);
  vi.mocked(useMediaQuery).mockReturnValue(false);
});

afterEach(() => {
  navigation.capture = false;
  vi.unstubAllGlobals();
});

function render() {
  return renderToStaticMarkup(createElement(App));
}

function runRetryEffect() {
  const entry = navigation.effects.find(
    ({ deps }) => deps.includes(registry.observedRuntimeEvents) && deps.includes(registry.sessions),
  );
  if (!entry) throw new Error("App did not register the session retry observer");
  entry.effect();
}

describe("tray session navigation", () => {
  it("returns from ports to the requested session while preserving its content tab", async () => {
    navigation.capture = true;
    registry.sessions = FIXTURE_SESSIONS;
    const requests = new Map<string, (sessionId: string) => void>();
    vi.mocked(listen).mockImplementation(async (name, receive) => {
      requests.set(name, (sessionId) => receive({ event: name, id: 0, payload: { sessionId } }));
      return () => {};
    });
    vi.stubGlobal("window", {
      location: { hash: "" },
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
    });

    expect(render()).toContain('class="ports-workspace"');
    const cleanups = navigation.effects.splice(0).map(({ effect }) => effect());
    const target = FIXTURE_SESSIONS[5];
    requests.get(SESSION_FOCUS_REQUESTED)!(target.config.id);
    const markup = render();

    expect(navigation.selectedId).toBe(target.config.id);
    expect(navigation.tab).toBe("logs");
    expect(markup).not.toContain('class="ports-workspace"');
    expect(markup).toContain('data-testid="logs-panel"');
    expect(registry.activate).not.toHaveBeenCalled();
    expect(registry.stop).not.toHaveBeenCalled();
    expect(registry.restart).not.toHaveBeenCalled();
    await Promise.resolve();
    for (const cleanup of cleanups) {
      if (typeof cleanup === "function") cleanup();
    }
  });
});

describe("backend workspace deep links", () => {
  it("selects a real backend session whose id is not in the preview fixtures", () => {
    const source = FIXTURE_SESSIONS[0]!;
    const id = "backend-only-session";
    registry.sessions = [
      {
        ...source,
        group: "configured",
        config: { ...source.config, id: "fallback-session" },
        runtime: { ...source.runtime, sessionId: "fallback-session" },
      },
      {
        ...source,
        group: "configured",
        config: { ...source.config, id, name: "Backend target" },
        runtime: { ...source.runtime, sessionId: id },
      },
    ];
    vi.stubGlobal("window", {
      location: { hash: `#session=${id}` },
      setInterval: vi.fn(),
      clearInterval: vi.fn(),
    });
    navigation.capture = true;
    navigation.railView = "sessions";

    const markup = render();
    expect(markup).toContain('aria-current="true"');
    expect(markup).toContain('<h1 class="session-header__name">Backend target</h1>');
  });
});

describe("empty workspace shell", () => {
  it.each(["missing", "loaded"] as const)(
    "keeps navigation and both creation entries with a %s config",
    (fileStatus) => {
      registry.configReport!.fileStatus = fileStatus;
      const markup = render();
      expect(markup).toContain('class="app-main__rail"');
      expect(markup).toContain('aria-label="搜索会话"');
      expect(markup).toContain("新建 PowerShell");
      expect(markup).toContain("添加应用");
      expect(markup).toContain("左下方");
      expect(markup).not.toContain('aria-label="配置诊断"');
      expect(markup).not.toContain('class="session-row');
      expect(markup).not.toContain('role="tab"');
      expect(markup).not.toContain("terminal-host");
      expect(markup).not.toContain("重启应用");
    },
  );

  it("retains the shell during synchronization without announcing an empty registry", () => {
    registry.loading = true;
    const markup = render();
    expect(markup).toContain('class="app-main__rail"');
    expect(markup).toContain('aria-label="会话同步状态"');
    expect(markup).not.toContain('class="workspace__empty-hint"');
  });

  it("still reports real configuration failures beside the usable sidebar", () => {
    registry.configReportError = "Cannot read configuration";
    const markup = render();
    expect(markup).toContain('class="app-main__rail"');
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Cannot read configuration");
  });

  it("points narrow windows to the existing sidebar drawer", () => {
    vi.mocked(useMediaQuery).mockReturnValue(true);
    const markup = render();
    expect(markup).toContain('aria-label="打开会话列表"');
    expect(markup).toContain("请打开左上角会话列表");
    expect(markup).not.toContain("左下方");
  });
});

describe("session retry App wiring", () => {
  it("ignores snapshot failures after reconnect and forwards each new failure event once", () => {
    const source = FIXTURE_SESSIONS[0]!;
    const config = {
      ...source.config,
      sessionType: "service" as const,
      lifecycle: "managed" as const,
      temporary: false,
      retry: { maxAttempts: 2, intervalSeconds: 1 },
    };
    const oldFailure = {
      ...source.runtime,
      sessionId: config.id,
      status: "error" as const,
      runId: "old-run",
      exitCode: 23,
      termination: {
        kind: "unexpected" as const,
        reason: "退出码 23",
        recentOutput: "old output",
      },
      external: false,
    };
    registry.sessions = [{ ...source, config, runtime: oldFailure }];
    registry.live = false;
    registry.observedRuntimeEvents = [];
    navigation.capture = true;

    render();
    runRetryEffect();
    expect(retryHarness.cancelAll).toHaveBeenCalledOnce();
    expect(retryHarness.observe).not.toHaveBeenCalled();

    registry.live = true;
    navigation.effects = [];
    render();
    runRetryEffect();
    expect(retryHarness.reconnect).toHaveBeenCalledOnce();
    expect(retryHarness.observe).not.toHaveBeenCalled();

    const newFailure = { ...oldFailure, runId: "new-run" };
    registry.observedRuntimeEvents = [newFailure, newFailure];
    navigation.effects = [];
    render();
    runRetryEffect();

    expect(retryHarness.observe).toHaveBeenCalledOnce();
    expect(retryHarness.observe).toHaveBeenCalledWith(
      config.id,
      newFailure,
      expect.objectContaining({ maxAttempts: 2, intervalSeconds: 1 }),
    );
  });
});
