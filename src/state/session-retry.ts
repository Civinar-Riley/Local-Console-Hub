import type { SessionConfigDto } from "../types/config";
import type { SessionRuntimeDto, SessionTerminationDto } from "../types/runtime";

export interface SessionRetryPolicy {
  maxAttempts: number;
  intervalSeconds: number;
  fingerprint: string;
}

/** Automatic retry belongs only to a configured, Hub-managed service. */
export function sessionRetryPolicy(
  config: SessionConfigDto,
  runtime: Pick<SessionRuntimeDto, "external">,
): SessionRetryPolicy | null {
  const retry = config.retry;
  if (
    config.sessionType !== "service" ||
    config.lifecycle !== "managed" ||
    config.temporary === true ||
    runtime.external ||
    retry === undefined ||
    !Number.isInteger(retry.maxAttempts) ||
    retry.maxAttempts < 1 ||
    retry.maxAttempts > 10 ||
    !Number.isInteger(retry.intervalSeconds) ||
    retry.intervalSeconds < 1 ||
    retry.intervalSeconds > 3600
  ) {
    return null;
  }
  return {
    maxAttempts: retry.maxAttempts,
    intervalSeconds: retry.intervalSeconds,
    fingerprint: JSON.stringify(config),
  };
}

export interface SessionRetryNotice {
  sessionId: string;
  runId: string;
  termination: SessionTerminationDto;
  exitCode: number | null;
  attempt: number;
  maxAttempts: number;
  intervalSeconds: number;
  phase: "waiting" | "starting" | "monitoring" | "exhausted" | "cancelled";
  reason: string | null;
}

export interface SessionRetryStartResult {
  ok: boolean;
  runId?: string;
  message?: string;
  cancelled?: boolean;
}

export interface SessionRetryOptions {
  canProceed(sessionId: string, runId: string, fingerprint: string): string | null;
  configChangeReason(sessionId: string, fingerprint: string): string | null;
  start(
    sessionId: string,
    runId: string,
    isCurrent: () => boolean,
    onCancel: (cancel: () => void) => void,
  ): Promise<SessionRetryStartResult>;
  onChange(notices: ReadonlyMap<string, SessionRetryNotice>): void;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface RetryChain {
  notice: SessionRetryNotice;
  fingerprint: string;
  timer?: ReturnType<typeof setTimeout>;
  cancelAttempt?: () => void;
  pendingCrash?: SessionRuntimeDto;
  startedRunId?: string;
  token: number;
}

/** One bounded retry chain, tied to the run whose unexpected exit opened it. */
export function createSessionRetryController(initial: SessionRetryOptions) {
  let options = initial;
  const chains = new Map<string, RetryChain>();
  const listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<string, SessionRetryNotice> = new Map();
  let connected = true;
  let nextToken = 0;
  const scheduleTimer = options.setTimer ?? ((callback, delay) => setTimeout(callback, delay));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));

  const publish = () => {
    snapshot = new Map([...chains].map(([id, chain]) => [id, { ...chain.notice }]));
    options.onChange(snapshot);
    for (const listener of listeners) listener();
  };
  const current = (chain: RetryChain) =>
    connected && chains.get(chain.notice.sessionId) === chain && chain.notice.phase === "starting";
  const cancelTimer = (chain: RetryChain) => {
    if (chain.timer !== undefined) clearTimer(chain.timer);
    chain.timer = undefined;
  };
  const cancelChain = (chain: RetryChain, reason: string) => {
    cancelTimer(chain);
    chain.cancelAttempt?.();
    chain.cancelAttempt = undefined;
    chain.notice = { ...chain.notice, phase: "cancelled", reason };
    publish();
  };
  const exhaust = (chain: RetryChain, reason: string) => {
    cancelTimer(chain);
    chain.cancelAttempt = undefined;
    chain.notice = { ...chain.notice, phase: "exhausted", reason };
    publish();
  };
  const schedule = (chain: RetryChain, reason: string | null = null) => {
    cancelTimer(chain);
    if (chain.notice.attempt >= chain.notice.maxAttempts) {
      exhaust(chain, "已达到配置的最大重试次数");
      return;
    }
    chain.notice = { ...chain.notice, phase: "waiting", reason };
    chain.timer = scheduleTimer(() => {
      chain.timer = undefined;
      if (chains.get(chain.notice.sessionId) !== chain || !connected) return;
      const reason = options.canProceed(
        chain.notice.sessionId,
        chain.notice.runId,
        chain.fingerprint,
      );
      if (reason !== null) {
        cancelChain(chain, reason);
        return;
      }
      chain.notice = { ...chain.notice, phase: "starting", attempt: chain.notice.attempt + 1 };
      publish();
      const attemptToken = ++nextToken;
      chain.token = attemptToken;
      const isCurrent = () => current(chain) && chain.token === attemptToken;
      void options
        .start(chain.notice.sessionId, chain.notice.runId, isCurrent, (cancel) => {
          if (isCurrent()) chain.cancelAttempt = cancel;
          else cancel();
        })
        .then((result) => {
          if (!isCurrent()) return;
          chain.cancelAttempt = undefined;
          if (result.cancelled) {
            cancelChain(chain, result.message ?? "本轮自动重试已取消");
            return;
          }
          if (!result.ok) {
            if (chain.notice.attempt >= chain.notice.maxAttempts) {
              exhaust(chain, result.message ?? "重试次数已耗尽，启动仍未成功");
            } else {
              schedule(chain, result.message ?? "本次启动未成功，将在间隔后再试");
            }
            return;
          }
          if (!result.runId) {
            cancelChain(chain, result.message ?? "没有确认新的受管运行，本轮重试已结束");
            return;
          }
          chain.notice = {
            ...chain.notice,
            runId: result.runId,
            phase: "monitoring",
            reason: null,
          };
          chain.startedRunId = undefined;
          const crashed = chain.pendingCrash;
          chain.pendingCrash = undefined;
          publish();
          if (crashed?.runId === result.runId) handleUnexpected(chain, crashed);
        })
        .catch((cause: unknown) => {
          if (!isCurrent()) return;
          chain.cancelAttempt = undefined;
          const message = cause instanceof Error ? cause.message : String(cause);
          if (chain.notice.attempt >= chain.notice.maxAttempts) exhaust(chain, message);
          else schedule(chain, message);
        });
    }, chain.notice.intervalSeconds * 1000);
    publish();
  };
  const handleUnexpected = (chain: RetryChain, runtime: SessionRuntimeDto) => {
    if (!runtime.runId || runtime.termination?.kind !== "unexpected") return;
    if (chain.notice.phase === "starting") {
      chain.pendingCrash = runtime;
      return;
    }
    if (runtime.runId === chain.notice.runId && chain.notice.phase !== "monitoring") return;
    if (chain.notice.attempt >= chain.notice.maxAttempts) {
      chain.notice = {
        ...chain.notice,
        runId: runtime.runId,
        termination: runtime.termination,
        exitCode: runtime.exitCode ?? null,
      };
      exhaust(chain, "已达到配置的最大重试次数");
      return;
    }
    chain.notice = {
      ...chain.notice,
      runId: runtime.runId,
      termination: runtime.termination,
      exitCode: runtime.exitCode ?? null,
      phase: "waiting",
      reason: null,
    };
    schedule(chain);
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    updateOptions(next: SessionRetryOptions) {
      options = next;
    },
    observe(sessionId: string, runtime: SessionRuntimeDto, policy: SessionRetryPolicy | null) {
      let chain = chains.get(sessionId);
      const termination = runtime.termination;
      const isFreshRun =
        runtime.runId !== null &&
        runtime.runId !== undefined &&
        runtime.runId !== chain?.notice.runId &&
        (runtime.status === "starting" || runtime.status === "running") &&
        termination == null;
      if (
        chain &&
        isFreshRun &&
        (chain.notice.phase === "cancelled" || chain.notice.phase === "exhausted")
      ) {
        cancelTimer(chain);
        chain.cancelAttempt?.();
        chains.delete(sessionId);
        chain = undefined;
        publish();
      }
      if (
        chain &&
        runtime.runId &&
        runtime.runId !== chain.notice.runId &&
        termination?.kind === "unexpected" &&
        (chain.notice.phase === "cancelled" || chain.notice.phase === "exhausted")
      ) {
        cancelTimer(chain);
        chain.cancelAttempt?.();
        chains.delete(sessionId);
        chain = undefined;
        publish();
      }
      if (termination?.kind !== "unexpected") {
        if (!chain) return;
        if (termination?.kind === "requested" || termination?.kind === "completed") {
          if (chain.notice.phase !== "cancelled" && chain.notice.phase !== "exhausted") {
            cancelChain(chain, termination.kind === "requested" ? "已手动停止" : "运行已正常完成");
          }
          return;
        }
        if (runtime.runId && runtime.runId !== chain.notice.runId) {
          if (chain.notice.phase === "starting") {
            chain.startedRunId = runtime.runId;
            chain.notice = { ...chain.notice, runId: runtime.runId };
            publish();
          } else if (chain.notice.phase !== "cancelled" && chain.notice.phase !== "exhausted") {
            cancelChain(chain, "检测到新的运行，本轮自动重试已失效");
          }
        }
        return;
      }
      if (!runtime.runId || !policy || !connected) return;
      if (!chain) {
        if (policy.maxAttempts < 1 || policy.intervalSeconds < 1) return;
        const created: RetryChain = {
          notice: {
            sessionId,
            runId: runtime.runId,
            termination,
            exitCode: runtime.exitCode ?? null,
            attempt: 0,
            maxAttempts: policy.maxAttempts,
            intervalSeconds: policy.intervalSeconds,
            phase: "waiting",
            reason: null,
          },
          fingerprint: policy.fingerprint,
          token: 0,
        };
        chains.set(sessionId, created);
        schedule(created);
        return;
      }
      if (chain.notice.phase === "cancelled" || chain.notice.phase === "exhausted") return;
      if (chain.fingerprint !== policy.fingerprint) {
        cancelChain(chain, "会话配置已更改，本轮自动重试已取消");
        return;
      }
      if (chain.notice.phase === "starting" && chain.startedRunId === runtime.runId) {
        chain.pendingCrash = runtime;
        return;
      }
      if (chain.notice.phase !== "starting" && runtime.runId !== chain.notice.runId) {
        cancelChain(chain, "检测到新的运行，本轮自动重试已失效");
        return;
      }
      if (runtime.runId === chain.notice.runId && chain.notice.phase !== "monitoring") return;
      handleUnexpected(chain, runtime);
    },
    cancel(sessionId: string, reason = "已取消本轮自动重试") {
      const chain = chains.get(sessionId);
      if (chain && chain.notice.phase !== "cancelled" && chain.notice.phase !== "exhausted") {
        cancelChain(chain, reason);
      }
    },
    cancelAll(reason = "后端已断开，本轮自动重试已取消") {
      connected = false;
      for (const chain of chains.values()) {
        if (chain.notice.phase !== "cancelled" && chain.notice.phase !== "exhausted") {
          cancelChain(chain, reason);
        }
      }
    },
    reconnect() {
      connected = true;
    },
    validate() {
      for (const chain of chains.values()) {
        if (chain.notice.phase === "cancelled" || chain.notice.phase === "exhausted") continue;
        const reason = options.configChangeReason(chain.notice.sessionId, chain.fingerprint);
        if (reason !== null) cancelChain(chain, reason);
      }
    },
    clear(sessionId: string) {
      const chain = chains.get(sessionId);
      if (!chain) return;
      cancelTimer(chain);
      chain.cancelAttempt?.();
      chains.delete(sessionId);
      publish();
    },
  };
}
