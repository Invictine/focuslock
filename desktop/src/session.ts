export type SessionState = {
  phase: "ready" | "running" | "paused" | "finished";
  kind: "focus" | "break";
  minutes: number;
  breakMinutes: number;
  left: number;
  title: string;
  id: string;
  ended: number;
  save: "none" | "pending" | "synced" | "queued" | "failed";
  recovered?: boolean;
  storageError?: boolean;
};

export function parseMinutes(value: string): number | null {
  const n = Number(value);
  return /^\d+$/.test(value.trim()) && n >= 1 && n <= 180 ? n : null;
}

const initial: SessionState = {
  phase: "ready", kind: "focus", minutes: 25, breakMinutes: 5, left: 1500,
  title: "", id: "", ended: 0, save: "none",
};

type StoragePort = Pick<Storage, "getItem" | "setItem">;

function restore(storage: StoragePort, key: string): SessionState {
  try {
    const s = JSON.parse(storage.getItem(key) || "null");
    if (!s || !["focus", "break"].includes(s.kind) ||
      !["ready", "running", "paused", "finished"].includes(s.phase) ||
      !["none", "pending", "synced", "queued", "failed"].includes(s.save) ||
      !Number.isInteger(s.minutes) || !parseMinutes(String(s.minutes)) ||
      ![5, 15].includes(s.breakMinutes) || typeof s.title !== "string" ||
      typeof s.id !== "string" || !Number.isSafeInteger(s.ended) ||
      !Number.isInteger(s.left) || s.left < 0 ||
      s.left > (s.kind === "focus" ? s.minutes : s.breakMinutes) * 60 ||
      (s.phase === "finished") !== (s.left === 0) ||
      (s.phase !== "ready" && !s.id) || (s.phase === "finished" && s.ended <= 0)) return initial;
    // Closing or restarting the app never turns unattended time into work.
    return s.phase === "running" ? { ...s, phase: "paused", recovered: true } : s;
  } catch { return initial; }
}

export function createSession(
  account: string, storage: StoragePort, track: (seconds: number) => void, now = Date.now,
) {
  const key = "focuslock.session.v1." + encodeURIComponent(account);
  const subscribers = new Set<() => void>();
  let state = restore(storage, key);
  let deadline = 0;
  const commit = (change: Partial<SessionState>) => {
    state = { ...state, ...change };
    try {
      storage.setItem(key, JSON.stringify({ ...state, storageError: undefined }));
      if (state.storageError) state.storageError = false;
    } catch { state.storageError = true; }
    subscribers.forEach(listener => listener());
  };
  const tick = () => {
    if (state.phase !== "running") return;
    const left = Math.max(0, Math.min(state.left, Math.ceil((deadline - now()) / 1000)));
    if (left === state.left) return;
    const elapsed = state.left - left;
    const focusing = state.kind === "focus";
    if (left) commit({ left });
    else commit({ phase: "finished", left: 0, ended: deadline, save: state.kind === "focus" ? "pending" : "none" });
    if (focusing) track(elapsed);
  };
  const pause = () => {
    tick();
    if (state.phase !== "running") return;
    commit({ phase: "paused" });
  };
  const start = () => {
    if (state.phase !== "ready" && state.phase !== "paused") return;
    const time = now();
    deadline = time + state.left * 1000;
    commit({ phase: "running", recovered: false,
      id: state.phase === "paused" ? state.id : "windows_" + time + "_" + crypto.getRandomValues(new Uint32Array(2)).join("_") });
  };
  return {
    get: () => state,
    subscribe: (listener: () => void) => {
      subscribers.add(listener);
      return () => { subscribers.delete(listener); };
    },
    tick, pause, start,
    plan(minutes: number, title: string) {
      if (state.phase !== "ready" || !parseMinutes(String(minutes))) return;
      commit({ minutes, left: minutes * 60, title: title.slice(0, 160) });
    },
    reset() {
      if (state.phase === "running" || state.save === "pending" || state.save === "failed") return;
      commit({ ...initial, title: state.title, minutes: state.minutes, left: state.minutes * 60, recovered: false });
    },
    takeBreak(minutes: 5 | 15) {
      if (state.kind !== "focus" || state.phase !== "finished" ||
          !["synced", "queued"].includes(state.save)) return;
      commit({ kind: "break", breakMinutes: minutes, phase: "ready", left: minutes * 60, save: "none", ended: 0 });
      start();
    },
    acknowledge(id: string, save: SessionState["save"]) {
      if (state.id === id && state.kind === "focus" && state.phase === "finished") commit({ save });
    },
  };
}
export type Session = ReturnType<typeof createSession>;
