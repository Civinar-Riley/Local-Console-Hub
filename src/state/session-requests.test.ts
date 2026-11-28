import { describe, expect, it, vi } from "vitest";
import { trackSessionRequest, type SessionLifecycleAction } from "./session-requests";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("session lifecycle requests", () => {
  it("blocks a second command for one session and preserves other sessions while requests settle", async () => {
    const pending = new Map<string, SessionLifecycleAction>();
    const snapshots: ReadonlyMap<string, SessionLifecycleAction>[] = [];
    const publish = (requests: ReadonlyMap<string, SessionLifecycleAction>) =>
      snapshots.push(requests);
    const first = deferred<string>();
    const firstCommand = vi.fn(() => first.promise);
    const secondCommand = vi.fn(() => Promise.resolve("unexpected"));
    const otherSessionCommand = vi.fn(() => Promise.resolve("done"));

    const firstRequest = trackSessionRequest(
      pending,
      "session-a",
      "restart",
      publish,
      firstCommand,
    );
    const duplicate = trackSessionRequest(pending, "session-a", "restart", publish, secondCommand);
    const otherRequest = trackSessionRequest(
      pending,
      "session-b",
      "stop",
      publish,
      otherSessionCommand,
    );

    expect(pending).toEqual(
      new Map([
        ["session-a", "restart"],
        ["session-b", "stop"],
      ]),
    );
    await expect(duplicate).resolves.toBeUndefined();
    expect(secondCommand).not.toHaveBeenCalled();

    await expect(otherRequest).resolves.toBe("done");
    expect(pending).toEqual(new Map([["session-a", "restart"]]));
    expect(snapshots.at(-1)).toEqual(new Map([["session-a", "restart"]]));

    first.resolve("restarted");
    await expect(firstRequest).resolves.toBe("restarted");
    expect(pending.size).toBe(0);
  });

  it("clears only the failed session's pending request", async () => {
    const pending = new Map<string, SessionLifecycleAction>();
    const publish = vi.fn();
    const failed = deferred<void>();
    const failedRequest = trackSessionRequest(
      pending,
      "session-a",
      "stop",
      publish,
      () => failed.promise,
    );
    const otherSession = deferred<void>();
    const otherRequest = trackSessionRequest(
      pending,
      "session-b",
      "restart",
      publish,
      () => otherSession.promise,
    );

    failed.reject(new Error("stop refused"));
    await expect(failedRequest).rejects.toThrow("stop refused");

    expect(pending).toEqual(new Map([["session-b", "restart"]]));
    expect(publish).toHaveBeenLastCalledWith(new Map([["session-b", "restart"]]));
    otherSession.resolve();
    await expect(otherRequest).resolves.toBeUndefined();
  });
});
