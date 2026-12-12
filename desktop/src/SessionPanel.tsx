import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api } from "../../convex/_generated/api";
import { useDurableMutation } from "./durableSync";
import { localDate } from "./sync";
import { computeEarnedMinutesCredited } from "./ticktick";
import { parseMinutes, type Session } from "./session";
import { Valley } from "./Valley";

function clock(left: number) {
  return [Math.floor(left / 60), left % 60].map(n => String(n).padStart(2, "0")).join(":");
}

function nativeProgress(phase: string, onBreak: boolean, left: number, total: number) {
  if (!("__TAURI_INTERNALS__" in window)) return;
  void invoke("set_session_progress", { phase, onBreak, left, total }).catch(() => {
    // Taskbar integration is optional. A shell restart cannot stop the timer.
  });
}

export function beginSession(session: Session) {
  window.dispatchEvent(new CustomEvent("focuslock:exclusive-timer", { detail: { owner: "focus" } }));
  session.start();
}

// Remains mounted when navigating away. Only the timer and this controller
// subscribe to ticks; a session belongs to exactly one signed-in DesktopApp.
export function SessionController({ session, ratio }: { session: Session; ratio: number }) {
  const s = useSyncExternalStore(session.subscribe, session.get);
  const record = useDurableMutation(api.focus.recordWork);
  const sending = useRef("");
  useEffect(() => {
    const pause = (e: Event) => {
      if ((e as CustomEvent).detail?.owner !== "focus") session.pause();
    };
    window.addEventListener("focuslock:exclusive-timer", pause);
    window.addEventListener("pagehide", session.pause);
    return () => {
      window.removeEventListener("focuslock:exclusive-timer", pause);
      window.removeEventListener("pagehide", session.pause);
      session.pause();
    };
  }, [session]);
  useEffect(() => {
    if (s.phase !== "running") return;
    const timer = window.setInterval(session.tick, 250);
    document.addEventListener("visibilitychange", session.tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", session.tick);
    };
  }, [session, s.phase]);
  useEffect(() => {
    if (s.phase !== "finished" || s.kind !== "focus" || s.save !== "pending" || sending.current === s.id) return;
    sending.current = s.id;
    void record({
      recordId: s.id, title: s.title.trim() || "Desktop focus", durationMinutes: s.minutes,
      source: "DESKTOP_TIMER", timestamp: s.ended, date: localDate(s.ended), tasksCompleted: 0,
      earnedMinutesCredited: computeEarnedMinutesCredited(s.minutes, ratio),
    }).then(() => session.acknowledge(s.id, "synced"), error => {
      session.acknowledge(s.id, String(error).includes("Saved on this device for retry") ? "queued" : "failed");
    }).finally(() => { sending.current = ""; });
  }, [s, session, record, ratio]);
  useEffect(() => {
    const title = document.title;
    return () => {
      document.title = title;
      nativeProgress("ready", false, 0, 1);
    };
  }, []);
  useEffect(() => {
    const name = s.kind === "focus" ? "Focus" : "Break";
    document.title = s.phase === "ready" ? "FocusLock" : s.phase === "finished" ? name + " complete · FocusLock"
      : clock(s.left) + (s.phase === "paused" ? " paused" : " " + name) + " · FocusLock";
  }, [s.left, s.kind, s.phase]);
  useEffect(() => {
    nativeProgress(s.phase, s.kind === "break", s.left, (s.kind === "break" ? s.breakMinutes : s.minutes) * 60);
  }, [s.phase, s.kind, s.left, s.breakMinutes, s.minutes]);
  return null;
}

export function ReturnToSession({ session, onClick }: { session: Session; onClick: () => void }) {
  const s = useSyncExternalStore(session.subscribe, session.get);
  if (s.phase === "ready") return null;
  return <button type="button" className="return-session" onClick={onClick}>
    <span>{s.kind === "focus" ? "Focus" : "Break"} {s.phase === "finished" ? "complete" : s.phase === "paused" ? "paused" : "in progress"}</span>
    <strong>{s.left ? clock(s.left) : "Review"} →</strong>
  </button>;
}

export function SessionPanel({ session, ratio, tasks, quiet, onQuiet }: {
  session: Session; ratio: number; tasks: { id: string; title: string }[];
  quiet: boolean; onQuiet: (value: boolean) => void;
}) {
  const s = useSyncExternalStore(session.subscribe, session.get);
  const ready = s.phase === "ready";
  const finished = s.phase === "finished";
  const isBreak = s.kind === "break";
  const [custom, setCustom] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [showTasks, setShowTasks] = useState(false);
  const expand = useRef<HTMLButtonElement>(null);
  const earned = computeEarnedMinutesCredited(s.minutes, ratio);
  const primary = s.phase === "paused" ? "Resume" : s.phase === "running" ? "Pause" : "Start focus";
  const toggle = () => {
    setConfirmReset(false);
    setShowTasks(false);
    if (s.phase === "running") session.pause();
    else beginSession(session);
  };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"],dialog[open]')) return;
      if (e.key === "Escape" && quiet) { onQuiet(false); expand.current?.focus(); }
      if (e.key === "Enter" && e.ctrlKey && !e.repeat && !finished && custom === null && !confirmReset) {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const label = isBreak ? "Break" : "Focus";
  const total = (isBreak ? s.breakMinutes : s.minutes) * 60;
  const message = s.save === "queued" ? "Saved on this PC. Waiting to sync."
    : s.save === "failed" ? "Couldn’t save this session. Try again."
    : s.save === "synced" ? s.minutes + " min logged · +" + earned + " min leisure"
    : "Saving your session…";
  return <section className="session-scene" aria-label="Focus timer">
    <Valley />
    <button className="scene-expand" type="button" ref={expand} aria-label={quiet ? "Exit quiet view" : "Open quiet view"}
      title={quiet ? "Exit quiet view (Esc)" : "Open quiet view"} onClick={() => onQuiet(!quiet)}>
      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d={quiet ? "M9 3v6H3m12-6v6h6M3 15h6v6m6 0v-6h6" : "M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6"}/>
      </svg>
    </button>
    <div className="session-content">
      {ready ? <>
        <div className="intention">
          <input value={s.title} maxLength={160} aria-label="Session goal" placeholder="What are you working on?"
            onChange={e => session.plan(s.minutes, e.target.value)} />
          {tasks.length > 0 && <button type="button" onClick={() => setShowTasks(!showTasks)} aria-expanded={showTasks}>TickTick ▾</button>}
        </div>
        {showTasks && <div className="session-task-list">
          {tasks.slice(0, 8).map(task => <button type="button" key={task.id} onClick={() => {
            session.plan(s.minutes, task.title); setShowTasks(false);
          }}>{task.title}</button>)}
        </div>}
      </> : <div className="session-heading" role="status">
        {finished ? label + " complete" : s.phase === "paused" ? (s.recovered ? "Restored · paused" : label + " paused") : isBreak ? "Take a breather" : "Focusing"}
        {!isBreak && s.title.trim() && <strong title={s.title}>{s.title}</strong>}
      </div>}
      <div className="session-clock" role="timer" aria-label={label + " remaining"}>{clock(s.left)}</div>
      {ready && (custom === null ? <div className="durations" role="group" aria-label="Focus duration">
        {[15,25,50].map(m => <button type="button" key={m} aria-pressed={s.minutes === m} onClick={() => session.plan(m, s.title)}>{m} min</button>)}
        <button type="button" aria-pressed={![15,25,50].includes(s.minutes)} onClick={() => setCustom(String(s.minutes))}>
          {![15,25,50].includes(s.minutes) ? s.minutes + " min" : "Custom"}
        </button>
      </div> : <form className="custom-time" onSubmit={e => {
        e.preventDefault();
        const minutes = parseMinutes(custom);
        if (minutes) { session.plan(minutes, s.title); setCustom(null); }
      }}>
        <input autoFocus aria-label="Custom minutes" type="number" min={1} max={180} step={1} required value={custom}
          onChange={e => setCustom(e.target.value)} onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); setCustom(null); } }} />
        <span>min</span><button disabled={!parseMinutes(custom)}>Set</button>
        <button type="button" onClick={() => setCustom(null)}>Cancel</button>
      </form>)}
      <div className="session-actions">
        {finished ? isBreak ? <button className="start-session" onClick={session.reset}>Back to focus</button>
          : s.save === "failed" ? <button className="start-session" onClick={() => session.acknowledge(s.id, "pending")}>Retry save</button>
          : <>
            <button className="start-session" disabled={s.save === "pending"} onClick={() => {
              window.dispatchEvent(new CustomEvent("focuslock:exclusive-timer", { detail: { owner: "focus" } }));
              session.takeBreak(5);
            }}>5 min break</button>
            <button disabled={s.save === "pending"} onClick={() => {
              window.dispatchEvent(new CustomEvent("focuslock:exclusive-timer", { detail: { owner: "focus" } }));
              session.takeBreak(15);
            }}>15 min break</button>
            <button disabled={s.save === "pending"} onClick={session.reset}>New session</button>
          </>
          : confirmReset ? <>
            <button className="start-session" onClick={() => setConfirmReset(false)}>Keep session</button>
            <button onClick={() => { session.reset(); setConfirmReset(false); }}>Discard session</button>
          </> : <>
            <button className="start-session" disabled={custom !== null} onClick={toggle} title={primary + " (Ctrl+Enter)"}>
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <path d={s.phase === "running" ? "M3 2h3v12H3zm7 0h3v12h-3z" : "M4 2v12l10-6z"}/>
              </svg>{primary}
            </button>
            {s.phase === "paused" && <button onClick={() => isBreak ? session.reset() : setConfirmReset(true)}>{isBreak ? "End break" : "Reset"}</button>}
          </>}
      </div>
      <p className="session-hint" role="status">
        {s.storageError ? "Session recovery unavailable. Keep this window open."
          : confirmReset ? "Discarding won’t log this session."
          : isBreak ? "Your existing boundaries still apply."
          : finished ? message
          : custom !== null ? "Choose 1 to 180 whole minutes."
          : earned ? "Finish to earn " + earned + " min of leisure" : "This short session logs focus time only."}
      </p>
    </div>
    <div className="session-progress" aria-hidden="true"><span style={{ width: (100 * (total - s.left) / total) + "%" }}/></div>
  </section>;
}
