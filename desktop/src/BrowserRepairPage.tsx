import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useState, type PointerEvent } from "react";
import "./browser-repair.css";

type BrowserRepairState = {
  browser: string;
  appId: string;
  graceRemainingSeconds: number;
  reason: "extension_missing" | "permission_all_urls" | "window_unattested" | "browser_unsupported" | string;
  closed?: boolean;
};

function repairReasonCopy(name: string, repair: BrowserRepairState): string {
  if (repair.reason === "browser_unsupported") {
    return `${name} is not supported for website boundaries. Switch to Chrome, Edge, Brave, Vivaldi, Opera, or Arc.`;
  }
  if (repair.reason === "permission_all_urls") {
    return repair.closed
      ? `The FocusLock extension in ${name} did not have access to all websites.`
      : `Grant FocusLock access to all websites in ${name} extension settings.`;
  }
  if (repair.reason === "window_unattested") {
    return repair.closed
      ? `${name} had an unverified window (such as Incognito without Incognito access enabled).`
      : `Allow FocusLock in Incognito or check that this ${name} window is protected.`;
  }
  return repair.closed
    ? `The FocusLock extension was disabled, missing, or disconnected in this ${name} profile.`
    : `Enable FocusLock in this ${name} profile with access to all websites. Incognito access is optional.`;
}

function browserName(state: BrowserRepairState): string {
  const appId = `${state.appId} ${state.browser}`.toLowerCase();
  if (appId.includes("msedge")) return "Edge";
  if (appId.includes("brave")) return "Brave";
  if (appId.includes("vivaldi")) return "Vivaldi";
  if (appId.includes("opera")) return "Opera";
  if (appId.includes("firefox")) return "Firefox";
  const name = state.browser.trim();
  if (name && !name.toLowerCase().endsWith(".exe")) return name;
  return "Chrome";
}

export default function BrowserRepairPage() {
  const [repair, setRepair] = useState<BrowserRepairState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [openingSettings, setOpeningSettings] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await invoke<BrowserRepairState | null>("get_browser_repair_state");
      setRepair(next);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const poll = async () => {
      try {
        const next = await invoke<BrowserRepairState | null>("get_browser_repair_state");
        if (active) {
          setRepair(next);
          setLoadFailed(false);
        }
      } catch {
        if (active) setLoadFailed(true);
      }
    };
    void poll();
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void poll();
    }, 1_000);
    const onVis = () => {
      if (typeof document === "undefined" || document.visibilityState !== "hidden") void poll();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVis);
    return () => {
      active = false;
      window.clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  const openSettings = async () => {
    if (!repair || openingSettings) return;
    setOpeningSettings(true);
    setActionError(null);
    try {
      await invoke("open_browser_extension_settings", { appId: repair.appId });
    } catch (error) {
      setActionError(String(error));
    } finally {
      setOpeningSettings(false);
      void refresh();
    }
  };

  const startMoving = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    // Start on pointer-down, before the compatibility mouse event. Tauri's
    // automatic drag region depends on mouse click detail and double-clicks
    // maximize; this fixed-size notice only needs movement.
    void getCurrentWindow().startDragging().catch(() => {
      setActionError("Couldn’t move the notice. Try dragging the header again.");
    });
  };

  const dismissNotice = async () => {
    setActionError(null);
    try {
      await invoke("dismiss_browser_repair_notice");
      setRepair(null);
    } catch (error) {
      setActionError(String(error));
    }
  };

  const name = repair ? browserName(repair) : "your browser";
  const unsupported = repair?.reason === "browser_unsupported";
  const closed = Boolean(repair?.closed);
  const seconds = Math.max(0, Math.ceil(repair?.graceRemainingSeconds ?? 0));

  // The native monitor hides the notice on recovery. Leave its webview empty
  // between incidents rather than displaying a lingering success dialog.
  if (!repair && !loadFailed) return null;

  return (
    <main className="browser-repair-shell">
      <section className="browser-repair-card">
        <header className="browser-repair-drag" onPointerDown={startMoving} title="Drag to move this notice">
          <span>FocusLock</span>
          <span className="browser-repair-drag-hint">Drag to move</span>
        </header>
        {repair ? (
          <>
            <h1>
              {closed
                ? `FocusLock closed ${name}`
                : unsupported
                  ? "Use a supported browser"
                  : "Reconnect FocusLock"}
            </h1>
            <p className="browser-repair-copy" aria-live="polite">
              {repairReasonCopy(name, repair)}
            </p>
            {!closed && (
              <div className="browser-repair-countdown" role="timer" aria-label={`${seconds} seconds until ${name} closes`}>
                <strong>{seconds}<small>s</small></strong>
                <span>{name} may close if the connection stays unavailable</span>
              </div>
            )}
            {actionError && <p className="browser-repair-error" role="alert">{actionError}</p>}
            {closed ? (
              <div className="browser-repair-actions">
                {!unsupported && (
                  <button className="browser-repair-button" type="button" onClick={openSettings} disabled={openingSettings}>
                    {openingSettings ? "Opening extensions…" : "Open extension settings"}
                  </button>
                )}
                <button className="browser-repair-secondary" type="button" onClick={dismissNotice}>
                  Dismiss
                </button>
              </div>
            ) : (
              !unsupported && (
                <button className="browser-repair-button" type="button" onClick={openSettings} disabled={openingSettings}>
                  {openingSettings ? "Opening extensions…" : "Open extension settings"}
                </button>
              )
            )}
          </>
        ) : loadFailed ? (
          <>
            <h1>Checking connection…</h1>
            <p className="browser-repair-copy">FocusLock is checking the extension status in your browser.</p>
          </>
        ) : null}
      </section>
    </main>
  );
}
