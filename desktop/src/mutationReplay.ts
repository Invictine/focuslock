import type { MutationReplayResult, PendingMutation } from "./offlineQueue";

type Flight = { promise: Promise<Map<string, MutationReplayResult>> };

const retryListeners = new Map<string, Set<() => void>>();

export function subscribeMutationRetry(account: string, listener: () => void) {
  const listeners = retryListeners.get(account) ?? new Set<() => void>();
  listeners.add(listener);
  retryListeners.set(account, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) retryListeners.delete(account);
  };
}

export function notifyMutationRetry(account: string) {
  for (const listener of retryListeners.get(account) ?? []) listener();
}

/** Serialize each account's writes and ensure a caller's queued item is drained. */
export function createMutationReplayer(
  pending: (account: string) => PendingMutation[],
  acknowledge: (account: string, id: string) => void,
) {
  const flights = new Map<string, Flight>();
  return async function replay(
    account: string,
    send: (item: PendingMutation) => Promise<unknown>,
    requestedId?: string,
  ): Promise<Map<string, MutationReplayResult>> {
    const existing = flights.get(account);
    if (existing) {
      const results = await existing.promise;
      if (requestedId && !results.has(requestedId) && pending(account).some(item => item.id === requestedId)) {
        // The completed flight can still be awaiting its cleanup continuation.
        // Remove only that settled flight before opening the caller's retry.
        if (flights.get(account) === existing) flights.delete(account);
        return replay(account, send, requestedId);
      }
      return results;
    }
    const task = (async () => {
      const results = new Map<string, MutationReplayResult>();
      const attempted = new Set<string>();
      for (;;) {
        const item = pending(account).find(entry => !attempted.has(entry.id));
        if (!item) return results;
        attempted.add(item.id);
        try {
          const value = await send(item);
          acknowledge(account, item.id);
          results.set(item.id, { ok: true, value });
        } catch (error) {
          results.set(item.id, { ok: false, error });
        }
      }
    })();
    const flight = { promise: task };
    flights.set(account, flight);
    try { return await task; }
    finally { if (flights.get(account) === flight) flights.delete(account); }
  };
}
