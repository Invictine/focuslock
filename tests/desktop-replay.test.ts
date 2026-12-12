import { expect, it } from "vitest";
import type { PendingMutation } from "../desktop/src/offlineQueue";
import { createMutationReplayer, notifyMutationRetry, subscribeMutationRetry } from "../desktop/src/mutationReplay";

const item = (id: string): PendingMutation => ({ id, path: "focus:setBlockedWebsite", args: { domain: `${id}.example` } });

it("gives an overlapping caller its result and preserves mutation order", async () => {
  const queues = new Map<string, PendingMutation[]>([["alice", [item("first")]]]);
  const acknowledged: string[] = [];
  const replay = createMutationReplayer(account => queues.get(account) ?? [], (account, id) => {
    queues.set(account, queues.get(account)!.filter(entry => entry.id !== id));
    acknowledged.push(`${account}:${id}`);
  });
  let releaseFirst!: (value: unknown) => void;
  const calls: string[] = [];
  const send = async (entry: PendingMutation) => {
    calls.push(entry.id);
    if (entry.id === "first") return new Promise(resolve => { releaseFirst = resolve; });
    return { applied: entry.id };
  };
  const firstFlight = replay("alice", send);
  await Promise.resolve();
  queues.get("alice")!.push(item("second"));
  const secondCaller = replay("alice", send, "second");
  releaseFirst({ applied: "first" });

  const [initial, ownResult] = await Promise.all([firstFlight, secondCaller]);
  expect(calls).toEqual(["first", "second"]);
  expect(initial.get("first")).toEqual({ ok: true, value: { applied: "first" } });
  expect(ownResult.get("second")).toEqual({ ok: true, value: { applied: "second" } });
  expect(acknowledged).toEqual(["alice:first", "alice:second"]);
  expect(queues.get("alice")).toEqual([]);
  expect(queues.get("bob")).toBeUndefined();
});

it("bounds each replay to one failed attempt and recovers on a later replay", async () => {
  const queue = [item("retry")];
  const replay = createMutationReplayer(() => queue, (_account, id) => {
    queue.splice(queue.findIndex(entry => entry.id === id), 1);
  });
  const failures = await replay("alice", async () => { throw new Error("offline"); }, "retry");
  expect(failures.get("retry")?.ok).toBe(false);
  expect(queue.map(entry => entry.id)).toEqual(["retry"]);

  const recovered = await replay("alice", async () => ({ applied: true }), "retry");
  expect(recovered.get("retry")).toEqual({ ok: true, value: { applied: true } });
  expect(queue).toEqual([]);
});

it("notifies retry listeners only for the queued account and removes them on cleanup", () => {
  let alice = 0;
  let bob = 0;
  const unsubscribeAlice = subscribeMutationRetry("alice", () => alice++);
  const unsubscribeBob = subscribeMutationRetry("bob", () => bob++);
  notifyMutationRetry("alice");
  expect([alice, bob]).toEqual([1, 0]);
  unsubscribeAlice();
  notifyMutationRetry("alice");
  notifyMutationRetry("bob");
  expect([alice, bob]).toEqual([1, 1]);
  unsubscribeBob();
});
