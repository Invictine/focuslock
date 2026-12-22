import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { normalizeFrogDomain } from "./frog";
import "./frog.css";

export type FrogSetupCatalog = {
  apps?: Array<{ appId?: string; app_id?: string; name?: string; appName?: string; app_name?: string }>;
  domains?: string[];
};

type Props = {
  catalog?: FrogSetupCatalog;
  initialApps?: string[];
  initialDomains?: string[];
  onSave: (appIds: string[], domains: string[]) => void | Promise<void>;
  onCancel?: () => void;
  pending?: boolean;
  error?: string | null;
  blockedAppIds?: string[];
  blockedDomains?: string[];
};

export default function FrogSetup({ catalog, initialApps = [], initialDomains = [], onSave, onCancel, pending = false, error, blockedAppIds = [], blockedDomains = [] }: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [apps, setApps] = useState<string[]>(initialApps);
  const [domains, setDomains] = useState<string[]>(initialDomains);
  const [appInput, setAppInput] = useState("");
  const [siteInput, setSiteInput] = useState("");
  const [appQuery, setAppQuery] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [running, setRunning] = useState<FrogSetupCatalog["apps"]>(catalog?.apps || []);
  useEffect(() => { void invoke<Array<{ appId?: string; appName?: string; app_id?: string; app_name?: string }>>("get_running_apps").then(setRunning).catch(() => {}); }, []);
  useEffect(() => {
    const previousFocus = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusable = () => [...dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex="0"]')];
    focusable()[0]?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const nodes = focusable(); if (!nodes.length) return;
      const index = nodes.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey && (index <= 0 || index < 0)) { event.preventDefault(); nodes[nodes.length - 1].focus(); }
      else if (!event.shiftKey && index === nodes.length - 1) { event.preventDefault(); nodes[0].focus(); }
    };
    dialog.addEventListener("keydown", onKey);
    return () => { dialog.removeEventListener("keydown", onKey); previousFocus?.focus(); };
  }, []);
  const blockedApps = new Set(blockedAppIds.map(id => id.toLowerCase()));
  const unavailableBrowsers = new Set(["chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "vivaldi.exe", "opera.exe", "opera_gx.exe", "arc.exe"]);
  const protectedApps = new Set(["explorer.exe", "dwm.exe", "winlogon.exe", "csrss.exe", "sihost.exe", "runtimebroker.exe", "applicationframehost.exe", "textinputhost.exe", "searchhost.exe", "startmenuexperiencehost.exe"]);
  const appUnavailable = (id: string) => blockedApps.has(id.toLowerCase()) || unavailableBrowsers.has(id.toLowerCase()) || protectedApps.has(id.toLowerCase()) || id.toLowerCase().includes("focuslock");
  const siteUnavailable = (host: string) => blockedDomains.some(raw => { const blocked = raw.toLowerCase(); return host === blocked || host.endsWith(`.${blocked}`) || blocked.endsWith(`.${host}`); });
  const appRows = useMemo(() => [...(running || []), ...(catalog?.apps || [])].map((a) => ({ id: a.appId || a.app_id || "", name: a.name || a.appName || a.app_name || a.appId || a.app_id || "" })).filter((a, i, all) => a.id && all.findIndex((x) => x.id.toLowerCase() === a.id.toLowerCase()) === i).filter((a) => { const id = a.id.toLowerCase(); return !appUnavailable(id); }), [catalog?.apps, running, blockedAppIds]);
  const filteredAppRows = useMemo(() => {
    const q = appQuery.trim().toLowerCase();
    if (!q) return appRows;
    return appRows.filter((app) => app.name.toLowerCase().includes(q) || app.id.toLowerCase().includes(q));
  }, [appRows, appQuery]);
  const safeAppCount = apps.filter((x) => !appUnavailable(x)).length;
  const safeDomainCount = domains.filter((x) => !siteUnavailable(x)).length;
  const summaryLabel = `${safeAppCount} app${safeAppCount === 1 ? "" : "s"} · ${safeDomainCount} website${safeDomainCount === 1 ? "" : "s"} selected`;
  function addApp(value: string) {
    const id = value.trim();
    if (!id) return;
    if (!/^([\w.-]+)\.exe$/i.test(id) || /[\\/\*\?]/.test(id) || appUnavailable(id)) {
      setNotice(null);
      setLocalError(id.toLowerCase() === "chrome.exe" ? "Add specific Chrome websites below instead of chrome.exe." : "Enter an executable name such as study.exe; boundary apps and browsers cannot be essential.");
      return;
    }
    if (apps.some((x) => x.toLowerCase() === id.toLowerCase())) {
      setNotice(`${id} is already in your essentials.`);
    } else {
      setApps([...apps, id]);
      setNotice(null);
    }
    setAppInput("");
    setLocalError(null);
  }
  function addSite(value: string) {
    if (!value.trim()) return;
    const site = normalizeFrogDomain(value);
    if (!site || siteUnavailable(site)) {
      setNotice(null);
      setLocalError("Enter a valid, non-boundary website domain.");
      return;
    }
    if (domains.includes(site)) {
      setNotice(`${site} is already in your essentials.`);
    } else {
      setDomains([...domains, site]);
      setNotice(null);
    }
    setSiteInput("");
    setLocalError(null);
  }
  async function save() {
    let nextApps = apps;
    let nextDomains = domains;
    const pendingApp = appInput.trim();
    if (pendingApp) {
      if (!/^([\w.-]+)\.exe$/i.test(pendingApp) || /[\\/\*\?]/.test(pendingApp) || appUnavailable(pendingApp)) {
        setLocalError(pendingApp.toLowerCase() === "chrome.exe" ? "Add specific Chrome websites below instead of chrome.exe." : "Enter an executable name such as study.exe; boundary apps and browsers cannot be essential.");
        return;
      }
      if (!nextApps.some((x) => x.toLowerCase() === pendingApp.toLowerCase())) nextApps = [...nextApps, pendingApp];
      setApps(nextApps);
      setAppInput("");
    }
    const pendingSite = siteInput.trim();
    if (pendingSite) {
      const site = normalizeFrogDomain(pendingSite);
      if (!site || siteUnavailable(site)) {
        setLocalError("Enter a valid, non-boundary website domain.");
        return;
      }
      if (!nextDomains.includes(site)) nextDomains = [...nextDomains, site];
      setDomains(nextDomains);
      setSiteInput("");
    }
    const safeApps = nextApps.filter((x) => !appUnavailable(x));
    const safeDomains = nextDomains.filter((x) => !siteUnavailable(x));
    if (!safeApps.length && !safeDomains.length) { setLocalError("Choose at least one essential app or website."); return; }
    setLocalError(null);
    try { await onSave(safeApps, safeDomains); } catch (e) { setLocalError(e instanceof Error ? e.message : String(e)); }
  }
  return <div className="frog-setup-backdrop" onClick={() => { if (!pending) onCancel?.(); }} onKeyDown={(e) => { if (e.key === "Escape" && !pending) onCancel?.(); }}><div ref={dialogRef} tabIndex={-1} className="frog-setup-dialog frog-dialog" role="dialog" aria-modal="true" aria-labelledby="frog-setup-title" onClick={(e) => e.stopPropagation()}>
    <h2 id="frog-setup-title">Set up Eat the Frog</h2>
    <p>Choose the apps and websites you need for focused work. Only these essentials stay available while Frog is active. Websites open in Chrome.</p>
    <p className="frog-hint">Open an app once to find it here, or add its executable name. Boundary apps cannot be essential.</p>
    <fieldset className="frog-picker-section"><legend className="section-label">Essential Windows apps</legend>
      {appRows.length > 6 && (
        <input className="frog-setup-filter" type="search" aria-label="Filter apps" placeholder="Filter apps…" value={appQuery} onChange={(e) => setAppQuery(e.target.value)} />
      )}
      <div className="frog-setup-chips">
        {filteredAppRows.map((app) => {
          const checked = apps.some((x) => x.toLowerCase() === app.id.toLowerCase());
          return <label key={app.id} className={checked ? "selected" : ""} title={app.id}><input disabled={pending || blockedApps.has(app.id.toLowerCase())} type="checkbox" checked={checked} onChange={() => { setNotice(null); setApps(checked ? apps.filter((x) => x.toLowerCase() !== app.id.toLowerCase()) : [...apps, app.id]); }} /> {app.name}</label>;
        })}
        {apps.filter((x) => !appRows.some((a) => a.id.toLowerCase() === x.toLowerCase())).map((app) => <button disabled={pending} className="frog-setup-chip" type="button" key={app} aria-label={`Remove ${app}`} onClick={() => { setNotice(null); setApps(apps.filter((x) => x !== app)); }}>{app} ×</button>)}
      </div>
      {filteredAppRows.length === 0 && (
        <p className="frog-setup-empty">{appQuery.trim() ? `No apps match “${appQuery.trim()}”.` : "No running non-browser apps found. Add an executable name below."}</p>
      )}
      <div className="frog-setup-add"><input disabled={pending} aria-label="App executable" placeholder="example.exe" value={appInput} onChange={(e) => { setAppInput(e.target.value); if (localError) setLocalError(null); }} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addApp(appInput); } }} /><button disabled={pending || !appInput.trim()} type="button" className="secondary-button" onClick={() => addApp(appInput)}>Add app</button></div>
    </fieldset>
    <fieldset className="frog-picker-section"><legend className="section-label">Essential websites</legend>
      <p className="frog-hint">Chrome only allows the websites listed here while Frog is active. chrome://extensions/ stays accessible.</p>
      <div className="frog-setup-chips">{domains.map((site) => <button disabled={pending} type="button" className="frog-setup-chip" key={site} aria-label={`Remove ${site}`} onClick={() => { setNotice(null); setDomains(domains.filter((x) => x !== site)); }}>{site} ×</button>)}</div>
      <div className="frog-setup-add"><input disabled={pending} aria-label="Website domain" placeholder="docs.google.com" value={siteInput} onChange={(e) => { setSiteInput(e.target.value); if (localError) setLocalError(null); }} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addSite(siteInput); } }} /><button disabled={pending || !siteInput.trim()} type="button" className="secondary-button" onClick={() => addSite(siteInput)}>Add website</button></div>
    </fieldset>
    {(localError || error) && <p className="inline-error" role="alert">{localError || error}</p>}
    {!localError && !error && notice && <p className="frog-hint" role="status">{notice}</p>}
    <div className="frog-setup-footer">
      <span className="frog-setup-summary" role="status">{summaryLabel}</span>
      <div className="frog-setup-actions"><button type="button" className="secondary-button" onClick={onCancel} disabled={pending}>Cancel</button><button type="button" className="primary-button" onClick={save} disabled={pending}>{pending ? "Saving…" : "Enable Eat the Frog"}</button></div>
    </div>
  </div></div>;
}
