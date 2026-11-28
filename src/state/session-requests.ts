export type SessionLifecycleAction = "start" | "stop" | "restart" | "force-stop";

/**
 * Keep one lifecycle request per session until its backend answer settles.
 * The request is keyed by session rather than held in a single boolean so an
 * unrelated session finishing cannot clear this session's waiting state.
 */
export function trackSessionRequest<T>(
  pending: Map<string, SessionLifecycleAction>,
  sessionId: string,
  action: SessionLifecycleAction,
  publish: (requests: ReadonlyMap<string, SessionLifecycleAction>) => void,
  execute: () => Promise<T>,
): Promise<T | undefined> {
  if (pending.has(sessionId)) return Promise.resolve(undefined);

  pending.set(sessionId, action);
  publish(new Map(pending));

  return Promise.resolve()
    .then(execute)
    .finally(() => {
      pending.delete(sessionId);
      publish(new Map(pending));
    });
}
