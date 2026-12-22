import { useEffect, useRef, useState } from "react";
import {
  formatFrogClock,
  useFrogState,
  type FrogTask,
} from "./frog";
import type { TickTickTaskItem } from "./ticktick";
import { useVoidLauncherUi, voidLauncherAvailable } from "./voidLauncher";
import "./frog.css";

/** Apps and websites the picker offers, assembled by the Focus page from the
 * synced dashboard + known targets (the same sources the Boundaries rows use). */
export type FrogCatalog = {
  apps: { key: string; label: string }[];
  sites: { key: string; label: string }[];
};

function wakeLabel(hour: number): string {
  return `${String(Math.min(23, Math.max(0, Math.trunc(hour)))).padStart(2, "0")}:00`;
}

export default function FrogCard({
  catalog,
  openTasks = [],
  ticktickConnected = false,
}: {
  catalog: FrogCatalog;
  openTasks?: TickTickTaskItem[];
  ticktickConnected?: boolean;
}) {
  const { state, actions } = useFrogState();
  const voidUi = useVoidLauncherUi();
  const [pickerOpen, setPickerOpen] = useState(false);
  const desktopLauncherAvailable = voidLauncherAvailable();

  useEffect(() => {
    const openFallbackPicker = () => setPickerOpen(true);
    window.addEventListener("focuslock:pick-frog", openFallbackPicker);
    return () => window.removeEventListener("focuslock:pick-frog", openFallbackPicker);
  }, []);

  // Feature off: render compact setup card.
  if (!state.enabled) return <section className="frog-card" aria-label="Eat the Frog setup">
    <div className="frog-card-head">
      <div className="frog-card-title">
        <h2>Eat the Frog</h2>
        <p>{state.emergencyDisabled
          ? "Emergency exit used · disabled on this PC"
          : "Use only your essentials until you finish one task and meet your focus goal."}</p>
      </div>
    </div>
    <div className="frog-actions">
      <button type="button" className="frog-open-button" onClick={() => window.dispatchEvent(new Event("focuslock:frog-setup"))}>{state.setupComplete ? "Enable Eat the Frog" : "Set up Eat the Frog"}</button>
    </div>
  </section>;

  const frog = state.frog;
  const trackedMinutes = Math.floor(state.trackedSeconds / 60);
  const progressPercent = state.requiredSeconds > 0
    ? Math.min(100, Math.round((state.trackedSeconds / state.requiredSeconds) * 100))
    : 0;
  const essentialsCount = `${state.essentialAppIds.length} app${state.essentialAppIds.length === 1 ? "" : "s"} · ${state.essentialDomains.length} site${state.essentialDomains.length === 1 ? "" : "s"}`;
  const wake = wakeLabel(state.wakeHour);

  const subtitle =
    state.phase === "not_armed"
      ? `Arms at ${wake} · ${essentialsCount}`
      : state.phase === "grace"
        ? `Grace · ${formatFrogClock(state.graceRemainingSeconds)} · ${essentialsCount}`
      : state.phase === "pick_frog"
        ? `Choose today's task · ${essentialsCount}`
        : state.phase === "complete"
          ? `Complete for today · ${trackedMinutes}m focused`
          : "In progress";

  return (
    <>
      <section className="frog-card" aria-label="Eat the frog">
        <div className="frog-card-head">
          <div className="frog-card-title">
            <h2>Eat the frog</h2>
            <p>{subtitle}</p>
          </div>
        </div>
        {frog && <p className="frog-task">{frog.title}{frog.projectName ? ` · ${frog.projectName}` : ""}</p>}
        {state.phase === "working" && (
          <div className="frog-progress-wrap">
            <div
              className="frog-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPercent}
              aria-label={`Frog progress ${trackedMinutes} of ${state.requiredMinutes} minutes`}
            >
              <span style={{ width: `${progressPercent}%` }} />
            </div>
            <p className="frog-task-meta">
              {trackedMinutes}m / {state.requiredMinutes}m tracked{state.tickedOff ? " · ticked off" : ""}
            </p>
          </div>
        )}
        {state.phase !== "complete" && <div className="frog-actions">
          <button
            type="button"
            className="frog-open-button"
            disabled={state.phase !== "not_armed" && desktopLauncherAvailable && (!voidUi.ready || voidUi.busy)}
            onClick={() => {
              if (desktopLauncherAvailable && state.phase !== "not_armed") window.dispatchEvent(new Event("focuslock:void-open"));
              else setPickerOpen(true);
            }}
            title={desktopLauncherAvailable && !voidUi.ready ? "Connecting to the Frog launcher…" : undefined}
          >
            {state.phase === "not_armed" ? "Prepare task" : desktopLauncherAvailable
              ? voidUi.busy ? "Opening Frog…" : state.phase === "pick_frog" ? "Pick task" : "Open Frog"
              : state.phase === "pick_frog" || !frog ? "Pick task" : "Choose another task"}
          </button>
        </div>}
        {(state.phase === "not_armed" || state.phase === "grace" || state.phase === "pick_frog" || state.phase === "working") && <div className="frog-actions frog-host-actions">
          {(state.phase === "grace" || (desktopLauncherAvailable && (state.phase === "pick_frog" || state.phase === "working"))) && <button type="button" className="frog-secondary-button" onClick={() => setPickerOpen(true)}>
            {state.phase === "grace" ? (frog ? "Change prepared task" : "Prepare task") : state.phase === "pick_frog" ? "Choose task here" : "Choose another task"}
          </button>}
          <button type="button" className="frog-secondary-button" onClick={() => window.dispatchEvent(new Event("focuslock:frog-setup"))}>
            Essentials
          </button>
          {state.phase === "working" && !state.tickedOff && <button
            type="button"
            className="frog-secondary-button"
            onClick={() => actions.tickOffFrog(true)}
            aria-label={`Mark ${frog?.title || "task"} complete`}
          >
            Task complete
          </button>}
          {state.phase === "working" && state.tickedOff && <>
            <span className="frog-completion-status" role="status">Task marked complete</span>
            <button
              type="button"
              className="frog-secondary-button"
              onClick={() => actions.tickOffFrog(false)}
              aria-label={`Undo completion for ${frog?.title || "task"}`}
            >
              Undo
            </button>
          </>}
        </div>}
        {desktopLauncherAvailable && voidUi.error && (
          <p className="frog-launcher-error" role="alert">{voidUi.error}</p>
        )}
      </section>

      {pickerOpen && (
        <FrogPickerDialog
          initial={frog}
          catalog={{ apps: state.essentialAppIds.map((key) => ({ key, label: catalog.apps.find((app) => app.key.toLowerCase() === key)?.label || key })), sites: state.essentialDomains.map((key) => ({ key, label: key })) }}
          openTasks={openTasks}
          ticktickConnected={ticktickConnected}
          onClose={() => setPickerOpen(false)}
          onSave={(task) => {
            actions.selectFrog(task);
            setPickerOpen(false);
          }}
        />
      )}
    </>
  );
}

/** The daily task uses the persistent essentials chosen during setup. */
function FrogPickerDialog({ initial, catalog, openTasks, ticktickConnected, onClose, onSave }: {
  initial: FrogTask | null;
  catalog: FrogCatalog;
  openTasks: TickTickTaskItem[];
  ticktickConnected: boolean;
  onClose: () => void;
  onSave: (task: FrogTask) => void;
}) {
  const [title, setTitle] = useState(initial?.title || "");
  const [projectName, setProjectName] = useState(initial?.projectName || "");
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.querySelector<HTMLInputElement>("input")?.focus();
    return () => previous?.focus();
  }, []);
  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    onSave({
      title: title.trim(),
      ...(projectName.trim() ? { projectName: projectName.trim() } : {}),
      neededAppIds: catalog.apps.map((app) => app.key),
      neededDomains: catalog.sites.map((site) => site.key),
    });
  }
  return <div className="frog-setup-backdrop" onClick={onClose} onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); onClose(); }
    if (event.key === "Tab") {
      const nodes = [...(dialogRef.current?.querySelectorAll<HTMLElement>('input, button:not([disabled])') || [])];
      if (!nodes.length) return;
      const index = nodes.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey && index <= 0) { event.preventDefault(); nodes[nodes.length - 1]?.focus(); }
      else if (!event.shiftKey && index === nodes.length - 1) { event.preventDefault(); nodes[0]?.focus(); }
    }
  }}><div className="frog-setup-dialog frog-dialog" ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="frog-task-title" onClick={(e) => e.stopPropagation()}>
    <form onSubmit={submit} className="frog-picker-form">
      <h2 id="frog-task-title">Pick one task</h2>
      {ticktickConnected && openTasks.length > 0 && (
        <div className="frog-picker-section">
          <span className="section-label">From TickTick</span>
          <div className="frog-quick-list" role="list" aria-label="Open TickTick tasks">
            {openTasks.slice(0, 8).map((task) => (
              <button
                key={task.id}
                type="button"
                className={`frog-quick-item ${title === task.title ? "selected" : ""}`}
                onClick={() => {
                  setTitle(task.title);
                  setProjectName(task.projectName || "");
                }}
              >
                <strong>{task.title}</strong>
                {task.projectName && <small>{task.projectName}</small>}
              </button>
            ))}
          </div>
        </div>
      )}
      <label className="frog-picker-section"><span className="section-label">Today's priority</span><input className="frog-text-input" value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)} placeholder="Finish quarterly report" /></label>
      <label className="frog-picker-section"><span className="section-label">Project (optional)</span><input className="frog-text-input" value={projectName} maxLength={160} onChange={(event) => setProjectName(event.target.value)} placeholder="Work" /></label>
      <p className="frog-hint">Your essential apps and Chrome websites stay available while you work. Review them in Settings.</p>
      <div className="frog-setup-chips">{catalog.apps.map((app) => <span key={app.key} className="frog-setup-chip">{app.label}</span>)}{catalog.sites.map((site) => <span key={site.key} className="frog-setup-chip">{site.label}</span>)}</div>
      <div className="dialog-actions"><button type="button" className="secondary-button" onClick={onClose}>Cancel</button><button type="submit" className="primary-button" disabled={!title.trim()}>Use this task</button></div>
    </form>
  </div></div>;
}
