import { useEffect, useState, type FormEvent } from "react";
import {
  cancelTickTickOAuthFlow,
  completeTickTickOAuthManual,
  isPersonalTokenConnection,
  pollTickTickOAuthFlow,
  startTickTickOAuthFlow,
  type TickTickConnection,
  type TickTickOAuthConfig,
  type TickTickOAuthStartResult,
  type TickTickTasksSnapshot,
} from "./ticktick";

export interface TickTickControllerProps {
  connection: TickTickConnection | null;
  snapshot: TickTickTasksSnapshot | null;
  syncing: boolean;
  error: string | null;
  needsReauth: boolean;
  lastSyncedAt: number;
  statusMessage: string | null;
  oauthConfig: TickTickOAuthConfig;
  syncNow: () => Promise<void>;
  connectToken: (rawToken: string) => Promise<void>;
  connectOAuthConnection: (conn: TickTickConnection) => Promise<void>;
  disconnect: () => Promise<void>;
  saveOAuthConfig: (cfg: TickTickOAuthConfig) => TickTickOAuthConfig;
}

function formatAgeLabel(lastSyncedAt: number): string {
  if (!lastSyncedAt) return "Pending";
  const mins = Math.max(0, Math.round((Date.now() - lastSyncedAt) / 60_000));
  if (mins < 1) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  return `${hrs}h ago`;
}

export default function TickTickConnectionsSection({
  ticktick,
  signedIn,
  tauriReady,
}: {
  ticktick?: TickTickControllerProps;
  signedIn: boolean;
  tauriReady: boolean;
}) {
  const [tokenInput, setTokenInput] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [disconnectBusy, setDisconnectBusy] = useState(false);
  const [switchFormOpen, setSwitchFormOpen] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localStatus, setLocalStatus] = useState<string | null>(null);

  const [clientId, setClientId] = useState(ticktick?.oauthConfig.clientId ?? "");
  const [clientSecret, setClientSecret] = useState(ticktick?.oauthConfig.clientSecret ?? "");
  const [pendingOAuth, setPendingOAuth] = useState<TickTickOAuthStartResult | null>(null);
  const [oauthManualInput, setOauthManualInput] = useState("");
  const [oauthBusy, setOauthBusy] = useState(false);

  useEffect(() => {
    setClientId(ticktick?.oauthConfig.clientId ?? "");
    setClientSecret(ticktick?.oauthConfig.clientSecret ?? "");
  }, [ticktick?.oauthConfig.clientId, ticktick?.oauthConfig.clientSecret]);

  useEffect(() => {
    if (!pendingOAuth) return;
    let active = true;
    const intervalId = window.setInterval(() => {
      void pollTickTickOAuthFlow(pendingOAuth.flowId)
        .then(async (res) => {
          if (!active) return;
          if (res.status === "completed" && res.connection) {
            setPendingOAuth(null);
            setOauthManualInput("");
            setLocalError(null);
            setSwitchFormOpen(false);
            try {
              await ticktick?.connectOAuthConnection(res.connection);
              if (active) setLocalStatus("Connected TickTick via browser OAuth.");
            } catch (err) {
              if (active) setLocalError(err instanceof Error ? err.message : String(err));
            }
          } else if (res.status === "failed") {
            setPendingOAuth(null);
            setLocalError(res.error || "TickTick sign-in failed.");
          } else if (res.status === "cancelled") {
            setPendingOAuth(null);
          }
        })
        .catch(() => undefined);
    }, 600);
    return () => {
      active = false;
      window.clearInterval(intervalId);
      void cancelTickTickOAuthFlow(pendingOAuth.flowId).catch(() => undefined);
    };
  }, [pendingOAuth, ticktick]);

  if (!ticktick) return null;

  const conn = ticktick.connection;
  const connected = Boolean(conn);
  const showSetup = !connected || ticktick.needsReauth || switchFormOpen;
  const authKindLabel = !conn
    ? "Not connected"
    : isPersonalTokenConnection(conn)
      ? "Personal API token"
      : "OAuth session";

  async function handleConnectToken(e: FormEvent) {
    e.preventDefault();
    if (!ticktick || tokenBusy) return;
    setTokenBusy(true);
    setLocalError(null);
    setLocalStatus(null);
    try {
      await ticktick.connectToken(tokenInput);
      setTokenInput("");
      setSwitchFormOpen(false);
      setLocalStatus("Verified and synced your TickTick account.");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setTokenBusy(false);
    }
  }

  async function handleStartOAuth() {
    if (!ticktick || oauthBusy) return;
    setLocalError(null);
    setLocalStatus(null);
    const savedCfg = ticktick.saveOAuthConfig({ clientId, clientSecret });
    if (!savedCfg.clientId || !savedCfg.clientSecret) {
      setLocalError(
        "Enter your TickTick OAuth Client ID and Client Secret below first, or use a Personal Token instead.",
      );
      return;
    }
    setOauthBusy(true);
    try {
      const started = await startTickTickOAuthFlow(savedCfg);
      setPendingOAuth(started);
      setOauthManualInput("");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setOauthBusy(false);
    }
  }

  async function handleManualOAuth(e: FormEvent) {
    e.preventDefault();
    if (!ticktick || oauthBusy || !oauthManualInput.trim()) return;
    setOauthBusy(true);
    setLocalError(null);
    setLocalStatus(null);
    try {
      const savedCfg = ticktick.saveOAuthConfig({ clientId, clientSecret });
      const resolved = await completeTickTickOAuthManual({
        flowId: pendingOAuth?.flowId,
        input: oauthManualInput,
        oauthConfig: savedCfg,
      });
      setPendingOAuth(null);
      setOauthManualInput("");
      setSwitchFormOpen(false);
      await ticktick.connectOAuthConnection(resolved);
      setLocalStatus("Connected TickTick via OAuth callback.");
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setOauthBusy(false);
    }
  }

  async function handleCancelOAuth() {
    const activeFlowId = pendingOAuth?.flowId;
    setPendingOAuth(null);
    await cancelTickTickOAuthFlow(activeFlowId).catch(() => undefined);
  }

  async function handleDisconnect() {
    if (!ticktick || disconnectBusy) return;
    setDisconnectBusy(true);
    setLocalError(null);
    setLocalStatus(null);
    try {
      await ticktick.disconnect();
      setConfirmDisconnect(false);
      setSwitchFormOpen(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setDisconnectBusy(false);
    }
  }

  return (
    <div className="ticktick-panel" id="ticktick-connections">
      <div className="ticktick-header">
        <div>
          <div className="ticktick-form-row">
            <strong>TickTick sync</strong>
            <span
              className={`status-pill ${
                !connected
                  ? "status-pill-muted"
                  : ticktick.needsReauth
                    ? "status-pill-warning"
                    : "status-pill-ok"
              }`}
            >
              {!connected ? "Not connected" : ticktick.needsReauth ? "Needs reconnect" : "Connected"}
            </span>
          </div>
          <p>
            {connected
              ? `${conn?.userName || "TickTick account"} · ${authKindLabel} · Last sync ${formatAgeLabel(ticktick.lastSyncedAt)}`
              : "Sync TickTick focus sessions for break credits and load your TickTick tasks for daily tracking and Eat the Frog."}
          </p>
          {connected && ticktick.snapshot && (
            <p>
              {ticktick.snapshot.projectsCount} project{ticktick.snapshot.projectsCount === 1 ? "" : "s"} ·{" "}
              {ticktick.snapshot.completedTodayCount} completed today · {ticktick.snapshot.openTasks.length} open
            </p>
          )}
        </div>
        <div className="setting-inline">
          {connected && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => void ticktick.syncNow()}
              disabled={ticktick.syncing || !signedIn || !tauriReady}
            >
              {ticktick.syncing ? "Syncing TickTick…" : "Sync TickTick"}
            </button>
          )}
          <a
            className="secondary-button"
            href="https://ticktick.com/webapp"
            target="_blank"
            rel="noreferrer noopener"
          >
            Open TickTick
          </a>
          {connected && (
            confirmDisconnect ? (
              <>
                <button
                  type="button"
                  className="danger-button"
                  disabled={disconnectBusy}
                  onClick={() => void handleDisconnect()}
                >
                  {disconnectBusy ? "Disconnecting…" : "Confirm disconnect"}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={disconnectBusy}
                  onClick={() => setConfirmDisconnect(false)}
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setSwitchFormOpen((v) => !v)}
                >
                  {switchFormOpen ? "Hide reconnect" : "Replace"}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setConfirmDisconnect(true)}
                >
                  Disconnect
                </button>
              </>
            )
          )}
        </div>
      </div>

      {(localError || ticktick.error) && (
        <p className="inline-error" role="alert">
          {localError || ticktick.error}
        </p>
      )}
      {(localStatus || ticktick.statusMessage) && !(localError || ticktick.error) && (
        <p className="success-text" role="status">
          {localStatus || ticktick.statusMessage}
        </p>
      )}

      {showSetup && (
        <div className="ticktick-form">
          <form onSubmit={handleConnectToken} className="ticktick-form-row">
            <input
              type={showToken ? "text" : "password"}
              value={tokenInput}
              onChange={(e) => {
                setTokenInput(e.target.value);
                setLocalError(null);
              }}
              placeholder="Paste TickTick Personal API Token (tp_...)"
              aria-label="TickTick Personal API Token"
              disabled={!signedIn || tokenBusy}
            />
            <button
              type="button"
              className="secondary-button"
              onClick={() => setShowToken((v) => !v)}
            >
              {showToken ? "Hide" : "Show"}
            </button>
            <button
              type="submit"
              className="primary-button"
              disabled={!signedIn || tokenBusy || !tokenInput.trim()}
            >
              {tokenBusy ? "Verifying…" : "Verify & Connect"}
            </button>
          </form>
          <p className="field-help">
            Personal Tokens (tp_…) work immediately without OAuth setup and sync across your FocusLock devices via your account.
          </p>

          {!pendingOAuth ? (
            <div className="ticktick-oauth-details">
              <div className="ticktick-form-row">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={!signedIn || oauthBusy || !tauriReady}
                  onClick={() => void handleStartOAuth()}
                >
                  {oauthBusy ? "Opening browser…" : "Sign in with TickTick OAuth"}
                </button>
              </div>
              <details className="ticktick-oauth-details">
                <summary>OAuth App credentials (Client ID &amp; Secret)</summary>
                <div className="ticktick-form-grid">
                  <label className="settings-field">
                    <span>OAuth Client ID</span>
                    <input
                      value={clientId}
                      onChange={(e) => setClientId(e.target.value)}
                      placeholder="TickTick Developer Client ID"
                      aria-label="TickTick OAuth Client ID"
                    />
                  </label>
                  <label className="settings-field">
                    <span>OAuth Client Secret</span>
                    <input
                      type="password"
                      value={clientSecret}
                      onChange={(e) => setClientSecret(e.target.value)}
                      placeholder="TickTick Developer Client Secret"
                      aria-label="TickTick OAuth Client Secret"
                    />
                  </label>
                </div>
                <div className="ticktick-form-row" style={{ marginTop: "8px" }}>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => {
                      ticktick.saveOAuthConfig({ clientId, clientSecret });
                      setLocalStatus("Saved TickTick OAuth credentials on this PC.");
                    }}
                  >
                    Save OAuth credentials
                  </button>
                  <span className="field-help">Redirect URL: http://127.0.0.1:8080/</span>
                </div>
              </details>
            </div>
          ) : (
            <div className="ticktick-oauth-details">
              <p className="field-help" role="status">
                Waiting for TickTick browser authorization on {pendingOAuth.redirectUri}…
              </p>
              <div className="ticktick-form-row">
                <a
                  className="secondary-button"
                  href={pendingOAuth.authorizeUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Reopen browser
                </a>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => void handleCancelOAuth()}
                >
                  Cancel sign-in
                </button>
              </div>
              <form onSubmit={handleManualOAuth} className="ticktick-form-row" style={{ marginTop: "8px" }}>
                <input
                  value={oauthManualInput}
                  onChange={(e) => setOauthManualInput(e.target.value)}
                  placeholder="Or paste redirected http://127.0.0.1:8080/?code=... URL"
                  aria-label="Redirect callback URL or code"
                  disabled={oauthBusy}
                />
                <button
                  type="submit"
                  className="primary-button"
                  disabled={oauthBusy || !oauthManualInput.trim()}
                >
                  Complete sign-in
                </button>
              </form>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
