import { afterEach, describe, expect, it, vi } from "vitest";
import { FIXTURE_SESSIONS } from "./fixtures";
import {
  MAX_BUFFERED_SESSION_EVENTS,
  watchSessionRegistry,
  type SessionRegistryBackend,
  type SessionRegistrySnapshot,
} from "./session-registry";
import { retryDelayMs } from "./retry-schedule";
import type { SessionRuntimeDto } from "../types/runtime";

const CONFIG_REPORT = {
  fileStatus: "loaded" as const,
  sessions: FIXTURE_SESSIONS.map((session) => session.config),
  errors: [],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

function event(sessionId: string, status: SessionRuntimeDto["status"]) {
  const source = FIXTURE_SESSIONS[0];
  return {
    sessionId,
    runtime: { ...source.runtime, sessionId, status },
  };
}

describe("the live session registry", () => {
  it("adopts reload diagnostics without replacing live sessions or accepting a stale startup report", async () => {
    const oldReport = deferred<unknown>();
    const source = FIXTURE_SESSIONS[0];
    const backend: SessionRegistryBackend = {
      subscribe: async () => () => {},
      listConfigs: vi.fn(async () => [source.config]),
      listSessions: vi.fn(async () => [source.runtime]),
      getConfigReport: () => oldReport.promise,
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();
    await flushPromises();
    const sessions = reports.at(-1)?.sessions;
    const current = { ...CONFIG_REPORT, errors: [{ index: 2, message: "invalid path" }] };
    watching.adoptConfigReport(current);
    oldReport.resolve(CONFIG_REPORT);
    await flushPromises();
    expect(reports.at(-1)?.configReport).toBe(current);
    expect(reports.at(-1)?.sessions).toBe(sessions);
    expect(backend.listConfigs).toHaveBeenCalledOnce();
    expect(backend.listSessions).toHaveBeenCalledOnce();
    watching.stop();
  });
  it("subscribes before reading and lets events during loading win over the older snapshot", async () => {
    const subscription = deferred<() => void>();
    const configs = deferred<unknown>();
    const runtimes = deferred<unknown>();
    let receive: (payload: unknown) => void = () => {};
    const unlisten = vi.fn();
    const backend: SessionRegistryBackend = {
      subscribe: vi.fn((handler) => {
        receive = handler;
        return subscription.promise;
      }),
      listConfigs: vi.fn(() => configs.promise),
      listSessions: vi.fn(() => runtimes.promise),
      getConfigReport: vi.fn(() => Promise.resolve(CONFIG_REPORT)),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    const configured = FIXTURE_SESSIONS[0];

    expect(reports[0]).toMatchObject({ phase: "loading", sessions: [] });
    expect(backend.listConfigs).not.toHaveBeenCalled();
    receive(event(configured.config.id, "running"));
    subscription.resolve(unlisten);
    await flushPromises();

    expect(backend.listConfigs).toHaveBeenCalledOnce();
    expect(backend.listSessions).toHaveBeenCalledOnce();

    receive(event(configured.config.id, "running"));
    configs.resolve([configured.config]);
    await flushPromises();
    receive(event(configured.config.id, "stopping"));
    receive(event("not-configured", "running"));
    runtimes.resolve([{ ...configured.runtime, status: "stopped" }]);
    await flushPromises();

    const ready = reports.at(-1);
    expect(ready?.phase).toBe("ready");
    expect(ready?.sessions).toHaveLength(1);
    expect(ready?.sessions[0]?.config.id).toBe(configured.config.id);
    expect(ready?.sessions[0]?.runtime.status).toBe("stopping");
    expect(ready?.sessions.some((session) => session.config.id === "not-configured")).toBe(false);
    receive(event(configured.config.id, "running"));
    expect(reports.at(-1)?.sessions[0]?.runtime.status).toBe("running");
    expect(reports.at(-1)?.sessionRevision).toBe(1);
    const reportCount = reports.length;
    receive(event("not-configured", "error"));
    expect(reports).toHaveLength(reportCount);

    watching.stop();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("reports observed failure events but never treats an initial snapshot as a new failure", async () => {
    const configured = FIXTURE_SESSIONS[0];
    const oldFailure: SessionRuntimeDto = {
      ...configured.runtime,
      sessionId: configured.config.id,
      status: "error",
      exitCode: 23,
      termination: {
        kind: "unexpected",
        reason: "退出码 23",
        recentOutput: "old output",
      },
    };
    let receive: (payload: unknown) => void = () => {};
    const backend: SessionRegistryBackend = {
      subscribe: vi.fn((handler) => {
        receive = handler;
        return Promise.resolve(() => {});
      }),
      listConfigs: () => Promise.resolve([configured.config]),
      listSessions: () => Promise.resolve([oldFailure]),
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const observed: SessionRuntimeDto[] = [];
    const watching = watchSessionRegistry(
      backend,
      () => {},
      (runtime) => observed.push(runtime),
    );
    await flushPromises();
    expect(observed).toEqual([]);

    const newFailure = {
      ...oldFailure,
      runId: "new-run",
      termination: { ...oldFailure.termination! },
    };
    receive({ sessionId: configured.config.id, runtime: newFailure });
    expect(observed).toEqual([newFailure]);
    watching.stop();
  });

  it("forwards a real unexpected event observed during initial synchronization after it settles", async () => {
    const configured = FIXTURE_SESSIONS[0];
    const configs = deferred<unknown>();
    const runtimes = deferred<unknown>();
    let receive: (payload: unknown) => void = () => {};
    const backend: SessionRegistryBackend = {
      subscribe: vi.fn((handler) => {
        receive = handler;
        return Promise.resolve(() => {});
      }),
      listConfigs: () => configs.promise,
      listSessions: () => runtimes.promise,
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const observed: SessionRuntimeDto[] = [];
    const watching = watchSessionRegistry(
      backend,
      () => {},
      (runtime) => observed.push(runtime),
    );
    await flushPromises();
    const crashed: SessionRuntimeDto = {
      ...configured.runtime,
      sessionId: configured.config.id,
      runId: "fresh-crash",
      status: "error",
      exitCode: 23,
      termination: { kind: "unexpected", reason: "退出码 23", recentOutput: "new output" },
    };
    receive({ sessionId: configured.config.id, runtime: crashed });
    expect(observed).toEqual([]);
    configs.resolve([configured.config]);
    runtimes.resolve([configured.runtime]);
    await flushPromises();
    expect(observed).toEqual([crashed]);
    watching.stop();
  });

  it("applies an event when the runtime list resolves before the config list", async () => {
    const configured = FIXTURE_SESSIONS[0];
    const configs = deferred<unknown>();
    const runtimes = deferred<unknown>();
    let receive: (payload: unknown) => void = () => {};
    const backend: SessionRegistryBackend = {
      subscribe: vi.fn((handler) => {
        receive = handler;
        return Promise.resolve(() => {});
      }),
      listConfigs: () => configs.promise,
      listSessions: () => runtimes.promise,
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();

    runtimes.resolve([{ ...configured.runtime, status: "stopped" }]);
    await flushPromises();
    receive(event(configured.config.id, "running"));
    configs.resolve([configured.config]);
    await flushPromises();

    expect(reports.at(-1)).toMatchObject({
      phase: "ready",
      sessions: [{ runtime: { status: "running" } }],
    });
    watching.stop();
  });

  it("ignores snapshot results that settle after the registry has stopped", async () => {
    const subscription = deferred<() => void>();
    const configs = deferred<unknown>();
    const runtimes = deferred<unknown>();
    const configReport = deferred<unknown>();
    const unlisten = vi.fn();
    const backend: SessionRegistryBackend = {
      subscribe: () => subscription.promise,
      listConfigs: () => configs.promise,
      listSessions: () => runtimes.promise,
      getConfigReport: () => configReport.promise,
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));

    subscription.resolve(unlisten);
    await flushPromises();
    watching.stop();
    configs.resolve(FIXTURE_SESSIONS.map((session) => session.config));
    runtimes.resolve(FIXTURE_SESSIONS.map((session) => session.runtime));
    configReport.resolve(CONFIG_REPORT);
    await flushPromises();

    expect(unlisten).toHaveBeenCalledOnce();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.phase).toBe("loading");
    expect(reports[0]?.sessions).toEqual([]);
  });

  it("unsubscribes a listener that resolves after cancellation without starting reads", async () => {
    const subscription = deferred<() => void>();
    const unlisten = vi.fn();
    const backend: SessionRegistryBackend = {
      subscribe: () => subscription.promise,
      listConfigs: vi.fn(() => Promise.resolve([])),
      listSessions: vi.fn(() => Promise.resolve([])),
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));

    watching.stop();
    subscription.resolve(unlisten);
    await flushPromises();

    expect(unlisten).toHaveBeenCalledOnce();
    expect(backend.listConfigs).not.toHaveBeenCalled();
    expect(backend.listSessions).not.toHaveBeenCalled();
    expect(reports).toHaveLength(1);
  });

  it("shows subscription failures and recovers on the capped retry cadence", async () => {
    vi.useFakeTimers();
    const configured = FIXTURE_SESSIONS[0];
    const unlisten = vi.fn();
    let subscriptions = 0;
    const backend: SessionRegistryBackend = {
      subscribe: vi.fn(() => {
        subscriptions += 1;
        return subscriptions === 1
          ? Promise.reject(new Error("listener unavailable"))
          : Promise.resolve(unlisten);
      }),
      listConfigs: vi.fn(() => Promise.resolve([configured.config])),
      listSessions: vi.fn(() => Promise.resolve([configured.runtime])),
      getConfigReport: vi.fn(() => Promise.resolve(CONFIG_REPORT)),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();

    expect(reports.at(-1)).toMatchObject({ phase: "loading", error: "listener unavailable" });
    expect(backend.listConfigs).not.toHaveBeenCalled();
    expect(retryDelayMs(99)).toBe(30_000);

    await vi.advanceTimersByTimeAsync(retryDelayMs(0));
    expect(subscriptions).toBe(2);
    expect(reports.at(-1)).toMatchObject({ phase: "ready", error: null });

    watching.stop();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("shows list failures and later replaces them with the recovered snapshot", async () => {
    vi.useFakeTimers();
    const configured = FIXTURE_SESSIONS[0];
    let reads = 0;
    const unlisten = vi.fn();
    const subscribe = vi.fn(() => Promise.resolve(unlisten));
    const backend: SessionRegistryBackend = {
      subscribe,
      listConfigs: () => {
        reads += 1;
        return reads === 1
          ? Promise.reject(new Error("config list unavailable"))
          : Promise.resolve([configured.config]);
      },
      listSessions: () => Promise.resolve([configured.runtime]),
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();

    expect(reports.at(-1)).toMatchObject({ phase: "loading", error: "config list unavailable" });
    expect(unlisten).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(retryDelayMs(0));
    expect(reports.at(-1)).toMatchObject({ phase: "ready", error: null });
    expect(subscribe).toHaveBeenCalledTimes(2);
    expect(unlisten).toHaveBeenCalledOnce();
    expect(reports.at(-1)?.sessions.map((session) => session.config.id)).toEqual([
      configured.config.id,
    ]);

    watching.stop();
    expect(unlisten).toHaveBeenCalledTimes(2);
  });

  it("discards events from a failed initialization attempt before retrying", async () => {
    vi.useFakeTimers();
    const configured = FIXTURE_SESSIONS[0];
    const firstConfigRead = deferred<unknown>();
    const receives: Array<(payload: unknown) => void> = [];
    let configReads = 0;
    const backend: SessionRegistryBackend = {
      subscribe: vi.fn((receive) => {
        receives.push(receive);
        return Promise.resolve(() => {});
      }),
      listConfigs: () => {
        configReads += 1;
        return configReads === 1 ? firstConfigRead.promise : Promise.resolve([configured.config]);
      },
      listSessions: () => Promise.resolve([{ ...configured.runtime, status: "stopped" }]),
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();
    receives[0]?.(event(configured.config.id, "running"));
    firstConfigRead.reject(new Error("temporary config read failure"));
    await flushPromises();

    expect(reports.at(-1)).toMatchObject({
      phase: "loading",
      error: "temporary config read failure",
    });
    await vi.advanceTimersByTimeAsync(retryDelayMs(0));

    expect(receives).toHaveLength(2);
    expect(reports.at(-1)).toMatchObject({
      phase: "ready",
      sessions: [{ runtime: { status: "stopped" } }],
    });
    watching.stop();
  });

  it("resynchronizes when the bounded pre-snapshot event cache overflows", async () => {
    vi.useFakeTimers();
    const configs = deferred<unknown>();
    const runtimes = deferred<unknown>();
    const receives: Array<(payload: unknown) => void> = [];
    const source = FIXTURE_SESSIONS[0];
    const allConfigs = Array.from({ length: MAX_BUFFERED_SESSION_EVENTS + 1 }, (_, index) => ({
      ...source.config,
      id: `session-${index}`,
      name: `Session ${index}`,
    }));
    let readCount = 0;
    const backend: SessionRegistryBackend = {
      subscribe: (handler) => {
        receives.push(handler);
        return Promise.resolve(() => {});
      },
      listConfigs: () => (readCount === 0 ? configs.promise : Promise.resolve(allConfigs)),
      listSessions: () => {
        readCount += 1;
        return readCount === 1
          ? runtimes.promise
          : Promise.resolve(
              allConfigs.map((config) => ({
                ...source.runtime,
                sessionId: config.id,
                status: "stopped",
              })),
            );
      },
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();

    for (const config of allConfigs) {
      receives[0]?.({
        sessionId: config.id,
        runtime: { ...source.runtime, sessionId: config.id, status: "stopped" },
      });
    }
    configs.resolve(allConfigs);
    runtimes.resolve(allConfigs.map((config) => ({ ...source.runtime, sessionId: config.id })));
    await flushPromises();

    expect(reports.at(-1)).toMatchObject({ phase: "loading", error: expect.any(String) });
    expect(reports.some((snapshot) => snapshot.phase === "ready")).toBe(false);

    await vi.advanceTimersByTimeAsync(retryDelayMs(0));

    expect(receives).toHaveLength(2);
    expect(reports.at(-1)?.phase).toBe("ready");
    expect(reports.at(-1)?.sessions).toHaveLength(MAX_BUFFERED_SESSION_EVENTS + 1);
    expect(reports.at(-1)?.sessions.every((session) => session.runtime.status === "stopped")).toBe(
      true,
    );
    watching.stop();
  });

  it("shows config-report read failures and recovers without blocking sessions", async () => {
    vi.useFakeTimers();
    const configured = FIXTURE_SESSIONS[0];
    let reportReads = 0;
    const backend: SessionRegistryBackend = {
      subscribe: () => Promise.resolve(() => {}),
      listConfigs: () => Promise.resolve([configured.config]),
      listSessions: () => Promise.resolve([configured.runtime]),
      getConfigReport: () => {
        reportReads += 1;
        return reportReads === 1
          ? Promise.reject(new Error("config report unavailable"))
          : Promise.resolve(CONFIG_REPORT);
      },
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();

    expect(reports.at(-1)).toMatchObject({
      phase: "ready",
      configReport: null,
      configReportError: "config report unavailable",
    });

    await vi.advanceTimersByTimeAsync(retryDelayMs(0));
    expect(reports.at(-1)?.configReport).toEqual(CONFIG_REPORT);
    expect(reports.at(-1)?.configReportError).toBeNull();
    watching.stop();
  });
});

/**
 * The registry's membership protocol (#62).
 *
 * A temporary terminal makes the session list something that changes while the
 * app runs, and from the backend's side. These pin the three questions that
 * creates: what a creation does to the view, what a removal does to it, and
 * what a late event can and cannot do afterwards.
 */
describe("the live session registry's membership", () => {
  /** A temporary terminal, in the shape the backend announces one. */
  function createdSession(id = "terminal-1a2b") {
    const source = FIXTURE_SESSIONS[5].config;
    return {
      id,
      config: {
        ...source,
        id,
        name: "PowerShell 1",
        sessionType: "terminal" as const,
        purpose: undefined,
        closeImpact: undefined,
        temporary: true,
      },
    };
  }

  /**
   * The configuration `id` has once it is saved (#65): the same session, the
   * name the user chose, and no longer temporary.
   */
  function savedSession(id = "terminal-1a2b") {
    return {
      ...createdSession(id).config,
      name: "项目终端",
      purpose: "跑构建的终端",
      temporary: false,
    };
  }

  /** A registry whose initial read has finished. */
  async function ready() {
    const configured = FIXTURE_SESSIONS[0];
    let receive: (payload: unknown) => void = () => {};
    const backend: SessionRegistryBackend = {
      subscribe: (handler) => {
        receive = handler;
        return Promise.resolve(() => {});
      },
      listConfigs: () => Promise.resolve([configured.config]),
      listSessions: () => Promise.resolve([configured.runtime]),
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();
    expect(reports.at(-1)?.phase).toBe("ready");
    return { watching, reports, receive: (payload: unknown) => receive(payload) };
  }

  it("adds a session the backend announces, under its own group", async () => {
    const { watching, reports, receive } = await ready();
    const created = createdSession();

    receive({ sessionId: created.id, config: created.config });

    const sessions = reports.at(-1)?.sessions ?? [];
    expect(sessions.map((session) => session.config.id)).toEqual([
      FIXTURE_SESSIONS[0].config.id,
      created.id,
    ]);
    expect(sessions.at(-1)).toMatchObject({
      group: "temporary",
      config: { temporary: true },
      runtime: { status: "stopped" },
    });
    // The row arrived from an event, so the revision moved: a listener that
    // clears its error notice on change has to see this one.
    expect(reports.at(-1)?.sessionRevision).toBe(1);
    watching.stop();
  });

  it("lets a session's states follow the creation that announced it", async () => {
    const { watching, reports, receive } = await ready();
    const created = createdSession();

    receive({ sessionId: created.id, config: created.config });
    receive({
      sessionId: created.id,
      runtime: { ...FIXTURE_SESSIONS[5].runtime, sessionId: created.id, status: "running" },
    });

    expect(reports.at(-1)?.sessions.at(-1)?.runtime.status).toBe("running");
    watching.stop();
  });

  it("merges a creation announced before the snapshot arrives", async () => {
    const configs = deferred<unknown>();
    const runtimes = deferred<unknown>();
    let receive: (payload: unknown) => void = () => {};
    const configured = FIXTURE_SESSIONS[0];
    const created = createdSession();
    const backend: SessionRegistryBackend = {
      subscribe: (handler) => {
        receive = handler;
        return Promise.resolve(() => {});
      },
      listConfigs: () => configs.promise,
      listSessions: () => runtimes.promise,
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();

    receive({ sessionId: created.id, config: created.config });
    // The lists were read before the creation: they cannot contain it, and
    // they must not undo it.
    configs.resolve([configured.config]);
    runtimes.resolve([configured.runtime]);
    await flushPromises();

    expect(reports.at(-1)?.phase).toBe("ready");
    expect(reports.at(-1)?.sessions.map((session) => session.config.id)).toEqual([
      configured.config.id,
      created.id,
    ]);
    watching.stop();
  });

  it("replaces a saved row's configuration and keeps the run it was watching", async () => {
    const { watching, reports, receive } = await ready();
    const created = createdSession();
    receive({ sessionId: created.id, config: created.config });
    receive({
      sessionId: created.id,
      runtime: {
        ...FIXTURE_SESSIONS[5].runtime,
        sessionId: created.id,
        status: "running",
        pid: 4242,
      },
    });
    const saved = savedSession(created.id);

    receive({ sessionId: created.id, config: saved });

    const sessions = reports.at(-1)?.sessions ?? [];
    // One row, not two: the same run cannot be listed twice (#65).
    expect(sessions.map((session) => session.config.id)).toEqual([
      FIXTURE_SESSIONS[0].config.id,
      created.id,
    ]);
    const row = sessions.at(-1);
    expect(row?.config.name).toBe("项目终端");
    expect(row?.config.temporary).toBe(false);
    expect(row?.config.purpose).toBe("跑构建的终端");
    // The run is untouched: saving states where a launch configuration
    // lives, not what the session is doing.
    expect(row?.runtime).toMatchObject({ status: "running", pid: 4242 });
    // And the group follows the configuration: a saved terminal is no longer
    // one of the 用完即走的终端.
    expect(row?.group).toBe("configured");
    watching.stop();
  });

  it("takes the command's own answer for a save the event stream has not delivered", async () => {
    const { watching, reports, receive } = await ready();
    const created = createdSession();
    receive({ sessionId: created.id, config: created.config });
    const afterCreation = reports.length;
    const saved = savedSession(created.id);

    watching.adopt({ config: saved, runtime: FIXTURE_SESSIONS[5].runtime });

    expect(reports.length).toBeGreaterThan(afterCreation);
    expect(reports.at(-1)?.sessions).toHaveLength(2);
    expect(reports.at(-1)?.sessions.at(-1)?.config).toMatchObject({
      id: created.id,
      name: "项目终端",
      temporary: false,
    });
    // Repeating it — the event arriving after the answer — changes nothing.
    const afterAnswer = reports.length;
    receive({ sessionId: created.id, config: saved });
    expect(reports).toHaveLength(afterAnswer);
    watching.stop();
  });

  it("applies a save that arrived before the snapshot it is newer than", async () => {
    const configs = deferred<unknown>();
    const runtimes = deferred<unknown>();
    let receive: (payload: unknown) => void = () => {};
    const configured = FIXTURE_SESSIONS[0];
    const created = createdSession();
    const backend: SessionRegistryBackend = {
      subscribe: (handler) => {
        receive = handler;
        return Promise.resolve(() => {});
      },
      listConfigs: () => configs.promise,
      listSessions: () => runtimes.promise,
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();

    receive({ sessionId: created.id, config: created.config });
    receive({ sessionId: created.id, config: savedSession(created.id) });
    // The read was issued before the save, so it still describes the temporary
    // terminal: it must not undo the save.
    configs.resolve([configured.config, created.config]);
    runtimes.resolve([
      configured.runtime,
      { ...FIXTURE_SESSIONS[5].runtime, sessionId: created.id, status: "running" },
    ]);
    await flushPromises();

    expect(reports.at(-1)?.phase).toBe("ready");
    expect(reports.at(-1)?.sessions.at(-1)).toMatchObject({
      group: "configured",
      config: { id: created.id, name: "项目终端", temporary: false },
      runtime: { status: "running" },
    });
    watching.stop();
  });

  it.each(["event", "answer"] as const)(
    "updates effective logging from a saved configuration %s without replacing the run",
    async (delivery) => {
      const { watching, reports, receive } = await ready();
      const configured = reports.at(-1)!.sessions[0];
      receive({
        sessionId: configured.config.id,
        runtime: {
          ...configured.runtime,
          status: "stopped",
          pid: null,
          ptyAttached: false,
          health: null,
        },
      });
      const original = reports.at(-1)!.sessions[0];
      const config = {
        ...original.config,
        logging: {
          mode: "always" as const,
          source: "external" as const,
          externalPath: "D:/app/new.log",
        },
      };
      if (delivery === "event") receive({ sessionId: config.id, config });
      else watching.adopt({ config, runtime: original.runtime });

      const updated = reports.at(-1)!.sessions[0];
      expect(updated.runtime).toEqual({
        ...original.runtime,
        logging: { mode: "always", source: "external", external_path: "D:/app/new.log" },
      });
      expect(updated.runs).toBe(original.runs);
      watching.stop();
    },
  );

  it("keeps a saved logging policy newer than a runtime buffered during initialization", async () => {
    const configured = FIXTURE_SESSIONS[0];
    const configs = deferred<unknown>();
    let receive: (payload: unknown) => void = () => {};
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(
      {
        subscribe: (handler) => {
          receive = handler;
          return Promise.resolve(() => {});
        },
        listConfigs: () => configs.promise,
        listSessions: () => Promise.resolve([configured.runtime]),
        getConfigReport: () => Promise.resolve(CONFIG_REPORT),
      },
      (snapshot) => reports.push(snapshot),
    );
    await flushPromises();
    receive(event(configured.config.id, "stopped"));
    const saved = {
      ...configured.config,
      logging: { mode: "off" as const, source: "none" as const },
    };
    receive({ sessionId: saved.id, config: saved });
    configs.resolve([configured.config]);
    await flushPromises();

    expect(reports.at(-1)!.sessions[0].runtime).toMatchObject({
      status: "stopped",
      logging: { mode: "off", source: "none" },
    });
    watching.stop();
  });

  it("drops a removed session and ignores the events that arrive late", async () => {
    const { watching, reports, receive } = await ready();
    const created = createdSession();
    receive({ sessionId: created.id, config: created.config });

    receive({ sessionId: created.id });
    expect(reports.at(-1)?.sessions.map((session) => session.config.id)).toEqual([
      FIXTURE_SESSIONS[0].config.id,
    ]);

    const settled = reports.length;
    receive({
      sessionId: created.id,
      runtime: { ...FIXTURE_SESSIONS[5].runtime, sessionId: created.id, status: "running" },
    });
    // A state event for a session the backend says is gone is not a reason to
    // draw it again — that is "迟到结果不复活移除项" in this protocol.
    expect(reports).toHaveLength(settled);
    watching.stop();
  });

  it("applies a removal that arrived before the snapshot even if the snapshot lists it", async () => {
    const configs = deferred<unknown>();
    const runtimes = deferred<unknown>();
    let receive: (payload: unknown) => void = () => {};
    const configured = FIXTURE_SESSIONS[0];
    const created = createdSession();
    const backend: SessionRegistryBackend = {
      subscribe: (handler) => {
        receive = handler;
        return Promise.resolve(() => {});
      },
      listConfigs: () => configs.promise,
      listSessions: () => runtimes.promise,
      getConfigReport: () => Promise.resolve(CONFIG_REPORT),
    };
    const reports: SessionRegistrySnapshot[] = [];
    const watching = watchSessionRegistry(backend, (snapshot) => reports.push(snapshot));
    await flushPromises();

    receive({ sessionId: created.id, config: created.config });
    receive({ sessionId: created.id });
    // The read was issued before the removal, so it still names the session.
    configs.resolve([configured.config, created.config]);
    runtimes.resolve([
      configured.runtime,
      { ...FIXTURE_SESSIONS[5].runtime, sessionId: created.id },
    ]);
    await flushPromises();

    expect(reports.at(-1)?.sessions.map((session) => session.config.id)).toEqual([
      configured.config.id,
    ]);
    watching.stop();
  });

  it("adopts a command's answer without letting a repeated event duplicate it", async () => {
    const { watching, reports, receive } = await ready();
    const created = createdSession();

    // The answer can arrive first: the event and the reply travel different
    // paths out of the backend.
    watching.adopt({ config: created.config, runtime: FIXTURE_SESSIONS[5].runtime });
    expect(reports.at(-1)?.sessions).toHaveLength(2);

    const afterAdopt = reports.length;
    receive({ sessionId: created.id, config: created.config });
    expect(reports).toHaveLength(afterAdopt);
    expect(reports.at(-1)?.sessions).toHaveLength(2);
    watching.stop();
  });

  it("forgets a session the command removed, whatever the event stream does next", async () => {
    const { watching, reports, receive } = await ready();
    const created = createdSession();
    receive({ sessionId: created.id, config: created.config });

    watching.forget(created.id);
    expect(reports.at(-1)?.sessions).toHaveLength(1);

    const afterForget = reports.length;
    receive({ sessionId: created.id });
    expect(reports).toHaveLength(afterForget);
    watching.stop();
  });

  it("does not read a state event as a removal", async () => {
    const { watching, reports, receive } = await ready();
    const configured = FIXTURE_SESSIONS[0];

    // The removal guard accepts a bare session id, and a state payload has one
    // too — which is exactly the confusion this pins.
    receive({
      sessionId: configured.config.id,
      runtime: { ...configured.runtime, status: "running" },
    });

    expect(reports.at(-1)?.sessions).toHaveLength(1);
    expect(reports.at(-1)?.sessions[0]?.runtime.status).toBe("running");
    watching.stop();
  });

  it("never applies membership changes after it has stopped", async () => {
    const { watching, reports } = await ready();
    const created = createdSession();
    watching.stop();

    watching.adopt({ config: created.config, runtime: FIXTURE_SESSIONS[5].runtime });
    watching.forget(created.id);

    expect(reports.at(-1)?.sessions).toHaveLength(1);
  });
});
