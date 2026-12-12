import { useEffect, useRef, useState } from "react";
import { api } from "../../convex/_generated/api";
import { useDurableMutation } from "./durableSync";
import type { Session } from "./session";
import { beginSession } from "./SessionPanel";
import { Valley } from "./Valley";

const suggestions = [
  ["YouTube", "youtube.com"], ["Instagram", "instagram.com"],
  ["Reddit", "reddit.com"], ["X", "x.com"],
];

export function welcomeKey(account: string) {
  return "focuslock.welcome.v1." + encodeURIComponent(account);
}

export function needsWelcome(account: string) {
  try { return localStorage.getItem(welcomeKey(account)) !== "done"; }
  catch { return true; }
}

export function Welcome({ session, ratio, protectedSites, locked, running, onClose }: {
  session: Session; ratio: number; protectedSites: string[]; locked: boolean;
  running: boolean; onClose: (finished: boolean, incomplete?: boolean) => void;
}) {
  const panel = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [page, setPage] = useState(0);
  const [minutes, setMinutes] = useState(session.get().minutes);
  const [title, setTitle] = useState(session.get().title);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [applied, setApplied] = useState<string[]>([]);
  const save = useDurableMutation(api.focus.setBlockedWebsite);
  const choices = suggestions.filter(([, domain]) => !protectedSites.includes(domain) && !applied.includes(domain));
  const additions = choices.filter(([, domain]) => selected.includes(domain));
  const canPlan = session.get().phase === "ready";
  useEffect(() => {
    const dialog = panel.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useEffect(() => { heading.current?.focus(); }, [page]);
  async function finish(start: boolean) {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      for (const [displayName, domain] of additions) {
        const result = await save({ domain, displayName, isBlocked: true, category: "Custom", updatedAt: Date.now() });
        if (!result?.applied) throw new Error("Couldn’t confirm the new rule for " + domain + ". Check Boundaries.");
        setApplied(list => [...list, domain]);
        setSelected(list => list.filter(item => item !== domain));
      }
      if (canPlan) session.plan(minutes, title.trim());
      if (start && canPlan) beginSession(session);
      onClose(true);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Couldn’t confirm your choices. Check Boundaries.");
    } finally { setBusy(false); }
  }
  return <dialog ref={panel} className="welcome" aria-labelledby="welcome-title"
    onCancel={e => { e.preventDefault(); if (!busy) onClose(false, Boolean(problem)); }}>
    <div className="welcome-scene"><Valley /><strong>FocusLock</strong>
      <div><span>{["01", "02", "03"][page]} / 03</span><b>{["Your first session", "Your boundaries", "Ready to focus"][page]}</b></div>
    </div>
    <div className="welcome-body">
      <div className="welcome-top"><span>Windows setup</span>
        <button type="button" onClick={() => onClose(false, Boolean(problem))} disabled={busy}>{problem ? "Close setup" : "Skip setup"}</button>
      </div>
      <h1 id="welcome-title" ref={heading} tabIndex={-1}>{["Pick one thing.", "What gets in the way?", "Your plan"][page]}</h1>
      {page === 0 ? <>
        <p>Give one task your full attention. Finish the timer to earn leisure time across your devices.</p>
        <label className="setup-goal">Session goal <small>Optional</small>
          <input placeholder="Write the first draft" maxLength={160} disabled={!canPlan} value={title} onChange={e => setTitle(e.target.value)} />
        </label>
        <div className="welcome-options" role="group" aria-label="Session length">
          {[...new Set([15, 25, 50, session.get().minutes])].map(n => <button type="button" key={n} aria-pressed={minutes === n} disabled={!canPlan} onClick={() => setMinutes(n)}>{n} min</button>)}
        </div>
        {!canPlan && <p>Your current session will stay as it is.</p>}
      </> : page === 1 ? <>
        <p>Choose any sites to block, or leave them all off. These rules sync to your account and stay on after the timer ends.</p>
        <div className="welcome-sites">
          {choices.map(([name, domain]) => <button type="button" key={domain} aria-pressed={selected.includes(domain)}
            onClick={() => setSelected(list => list.includes(domain) ? list.filter(x => x !== domain) : [...list, domain])}>
            {name}<span aria-hidden="true">{selected.includes(domain) ? "✓" : "+"}</span>
          </button>)}
        </div>
        {choices.length < suggestions.length && <p>Sites you already block are left unchanged.</p>}
        <p className="setup-note">{locked ? "A lock is active. You won’t be able to remove new blocks until it ends." : "Change these later in Boundaries. Active restrictions prevent sign-out."}</p>
      </> : <>
        <div className="setup-recap">
          <strong>{title.trim() || "Focus session"}</strong>
          <p>{minutes} min focus · {Math.floor(minutes / ratio)} min leisure earned on completion</p>
          <p>{additions.length ? "Block " + additions.map(([name]) => name).join(", ") + " until you remove the rules in Boundaries." : "Keep my existing boundaries."}</p>
        </div>
        <p>{running ? "Windows tracking is on. FocusLock measures active apps and available browser domains." : "Windows tracking isn’t confirmed. Check Permissions & protection in Settings before relying on blocks."}</p>
        <p className="setup-note">Use quiet view to hide everything but your session. Press Esc to return.</p>
      </>}
      {problem && <p role="alert" className="inline-error">
        {applied.length > 0 && <>Already blocked {applied.join(", ")}. </>}{problem}
      </p>}
      <div className="welcome-actions">
        {page > 0 && <button type="button" className="secondary-button" disabled={busy} onClick={() => setPage(page - 1)}>Back</button>}
        {page < 2 ? <button type="button" className="primary-button" onClick={() => setPage(page + 1)}>Continue →</button>
          : <>
            {canPlan && <button type="button" disabled={busy} className="secondary-button" onClick={() => void finish(false)}>Save for later</button>}
            <button type="button" disabled={busy} className="primary-button" onClick={() => void finish(true)}>
              {busy ? "Saving…" : canPlan ? "Start focus" : "Finish setup"}
            </button>
          </>}
      </div>
    </div>
  </dialog>;
}
