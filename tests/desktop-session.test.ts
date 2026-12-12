import { describe, expect, it, vi } from "vitest";
import { createSession, parseMinutes } from "../desktop/src/session";

function bench() {
  const data = new Map<string, string>();
  const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
  let time = 1800000000000;
  const advance = (ms: number) => { time += ms; };
  const tracked = vi.fn();
  const make = (account = "one") => createSession(account, storage, tracked, () => time);
  return { make, advance, tracked, data };
}

describe("Windows focus sessions", () => {
  it("validates whole minutes, including custom short sessions", () => {
    expect(["0", "1.3", "1e2", "181", "", "-1"].map(parseMinutes)).toEqual(Array(6).fill(null));
    expect(parseMinutes(" 1 ")).toBe(1);
    expect(parseMinutes("180")).toBe(180);
  });
  it("preserves intention, duration and remaining work on restart, scoped to the signed-in account", () => {
    const { make, advance } = bench();
    const s = make();
    s.plan(35, "Essay");
    s.start();
    advance(61000);
    s.tick();
    expect(make().get()).toMatchObject({ phase: "paused", left: 2039, title: "Essay", minutes: 35 });
    expect(make("two").get()).toMatchObject({ phase: "ready", title: "", minutes: 25 });
    s.pause();
    s.plan(15, "Replaced");
    expect(s.get()).toMatchObject({ phase: "paused", left: 2039, title: "Essay" });
    advance(10000);
    s.start();
    advance(2000);
    s.tick();
    expect(s.get().left).toBe(2037);
    s.pause();
    s.reset();
    expect(s.get()).toMatchObject({ phase: "ready", left: 2100 });
  });
  it("credits a finished session once, maintains a stable record on retry and never credits breaks", () => {
    const { make, advance, tracked } = bench();
    const s = make();
    s.plan(1, "Reading");
    s.start();
    advance(60000);
    s.tick();
    s.tick();
    const result = s.get();
    expect(result).toMatchObject({ phase: "finished", left: 0, kind: "focus", save: "pending" });
    expect(tracked.mock.calls.reduce((n, [seconds]) => n + seconds, 0)).toBe(60);
    expect(make().get().id).toEqual(result.id);
    s.acknowledge(result.id, "synced");
    expect(make().get().save).toBe("synced");
    s.takeBreak(5);
    advance(300000);
    s.tick();
    expect(s.get()).toMatchObject({ phase: "finished", kind: "break", left: 0 });
    expect(tracked.mock.calls.reduce((n, [seconds]) => n + seconds, 0)).toBe(60);
    s.reset();
    expect(s.get()).toMatchObject({ phase: "ready", kind: "focus", minutes: 1, left: 60 });
  });
  it("keeps even instant pauses resumable and ignores stale acknowledgements", () => {
    const { make, advance } = bench();
    const s = make();
    s.start();
    const first = s.get().id;
    s.pause();
    expect(s.get().phase).toBe("paused");
    s.reset();
    advance(1000);
    s.start();
    s.acknowledge(first, "synced");
    expect(s.get().save).toBe("none");
  });
  it("recovers from invalid local data without throwing", () => {
    const { make, data } = bench();
    make().plan(15, "Write");
    for (const key of data.keys()) data.set(key, "{oops");
    expect(make().get().phase).toBe("ready");
  });
});
