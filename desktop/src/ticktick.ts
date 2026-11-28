import { invoke } from "@tauri-apps/api/core";

export interface TickTickConnection {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  userName?: string;
}

export interface TickTickCloudConnectionState {
  revision: number;
  connection: TickTickConnection | null;
}

export interface TickTickOAuthConfig {
  clientId: string;
  clientSecret: string;
}

export interface TickTickVerifyResult {
  valid: boolean;
  userName: string;
  projectsCount?: number;
}

export interface TickTickOAuthStartResult {
  flowId: string;
  authorizeUrl: string;
  redirectUri: string;
  state: string;
  browserOpened: boolean;
}

export interface TickTickOAuthPollResult {
  status: "pending" | "completed" | "failed" | "cancelled";
  connection: TickTickConnection | null;
  error: string | null;
}

export interface TickTickFocusSession {
  recordId: string;
  focusType: number;
  title: string;
  durationMinutes: number;
  timestamp: number;
  projectName?: string;
}

export interface TickTickTaskItem {
  id: string;
  title: string;
  projectId: string;
  projectName: string;
  status: number;
  priority: number;
  completedMillis?: number;
  dueMillis?: number;
}

export interface TickTickTasksSnapshot {
  projectsCount: number;
  completedTodayCount: number;
  completedToday: TickTickTaskItem[];
  openTasks: TickTickTaskItem[];
  fetchedAtMs: number;
  focusAvailable: boolean;
}

export interface TickTickSyncPayload {
  expiredOrUnauthorized: boolean;
  error: string | null;
  focusSessions: TickTickFocusSession[];
  focusAvailable: boolean;
  projectsCount: number;
  completedTodayCount: number;
  completedToday: TickTickTaskItem[];
  openTasks: TickTickTaskItem[];
  fetchedAtMs: number;
}

export interface TickTickLocalState {
  connection: TickTickConnection | null;
  lastCloudRevision: number | null;
  pendingUpload: boolean;
  pendingDisconnect: boolean;
}

export interface TickTickSyncOutcome {
  ok: boolean;
  needsReauth: boolean;
  error: string | null;
  sessionsCredited: number;
  earnedMinutesCredited: number;
  snapshot: TickTickTasksSnapshot | null;
  updatedConnection: TickTickConnection | null;
}

export interface PendingFocusWorkCredit {
  recordId: string;
  title: string;
  durationMinutes: number;
  timestamp: number;
  source: "TICKTICK_FOCUS_API";
  earnedMinutesCredited: number;
  date: string;
  tasksCompleted: number;
  projectName?: string;
}

export type TickTickInvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export type SaveTickTickConnectionFn = (args: {
  expectedRevision: number;
  connection: TickTickConnection | null;
}) => Promise<{ applied: boolean; revision: number }>;

export type GetTickTickConnectionFn = () => Promise<TickTickCloudConnectionState>;

export type RecordWorkFn = (args: PendingFocusWorkCredit) => Promise<{ applied: boolean; duplicate?: boolean }>;

const LOOKBACK_DAYS = 7;
const EXPIRY_REFRESH_BUFFER_MS = 5 * 60_000;
const MAX_STORED_SYNCED_IDS = 500;

const refreshInFlightByAccount = new Map<string, Promise<TickTickConnection>>();

function getStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function safeAccountKey(accountId: string | null | undefined): string {
  const cleaned = String(accountId ?? "signed-out").trim();
  return cleaned.length > 0 ? cleaned : "signed-out";
}

function connStorageKey(accountId: string | null | undefined): string {
  return `focuslock:ticktick:conn:v1:${safeAccountKey(accountId)}`;
}

function oauthCfgStorageKey(accountId: string | null | undefined): string {
  return `focuslock:ticktick:oauth-cfg:v1:${safeAccountKey(accountId)}`;
}

function syncedIdsStorageKey(accountId: string | null | undefined): string {
  return `focuslock:ticktick:synced-ids:v1:${safeAccountKey(accountId)}`;
}

function snapshotStorageKey(accountId: string | null | undefined): string {
  return `focuslock:ticktick:snapshot:v1:${safeAccountKey(accountId)}`;
}

function emptyLocalState(): TickTickLocalState {
  return {
    connection: null,
    lastCloudRevision: null,
    pendingUpload: false,
    pendingDisconnect: false,
  };
}

export function normalizeTickTickConnection(raw: unknown): TickTickConnection | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const accessToken = typeof candidate.accessToken === "string" ? candidate.accessToken.trim() : "";
  if (!accessToken) return null;
  const refreshToken =
    typeof candidate.refreshToken === "string" && candidate.refreshToken.trim()
      ? candidate.refreshToken.trim()
      : undefined;
  const expiresAt =
    typeof candidate.expiresAt === "number" && Number.isFinite(candidate.expiresAt) && candidate.expiresAt >= 0
      ? candidate.expiresAt
      : undefined;
  const userName =
    typeof candidate.userName === "string" && candidate.userName.trim()
      ? candidate.userName.trim()
      : undefined;
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(userName ? { userName } : {}),
  };
}

export function connectionsEqual(a: TickTickConnection | null, b: TickTickConnection | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.accessToken === b.accessToken &&
    (a.refreshToken ?? "") === (b.refreshToken ?? "") &&
    (a.expiresAt ?? null) === (b.expiresAt ?? null) &&
    (a.userName ?? "") === (b.userName ?? "")
  );
}

export function loadLocalTickTickState(accountId: string | null | undefined): TickTickLocalState {
  const storage = getStorage();
  if (!storage) return emptyLocalState();
  try {
    const raw = storage.getItem(connStorageKey(accountId));
    if (!raw) return emptyLocalState();
    const parsed = JSON.parse(raw) as Partial<TickTickLocalState>;
    const lastCloudRevision =
      typeof parsed.lastCloudRevision === "number" && Number.isFinite(parsed.lastCloudRevision)
        ? parsed.lastCloudRevision
        : null;
    return {
      connection: normalizeTickTickConnection(parsed.connection),
      lastCloudRevision,
      pendingUpload: parsed.pendingUpload === true,
      pendingDisconnect: parsed.pendingDisconnect === true,
    };
  } catch {
    return emptyLocalState();
  }
}

export function saveLocalTickTickState(
  accountId: string | null | undefined,
  state: TickTickLocalState,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(connStorageKey(accountId), JSON.stringify(state));
  } catch {
    // Ignore WebView storage quota errors.
  }
}

export function getEnvTickTickOAuthConfig(): TickTickOAuthConfig {
  const rawId = import.meta.env.VITE_TICKTICK_CLIENT_ID ?? "";
  const rawSecret = import.meta.env.VITE_TICKTICK_CLIENT_SECRET ?? "";
  return {
    clientId: String(rawId).trim(),
    clientSecret: String(rawSecret).trim(),
  };
}

export function localTickTickStatesEqual(a: TickTickLocalState, b: TickTickLocalState): boolean {
  return (
    a.lastCloudRevision === b.lastCloudRevision &&
    a.pendingUpload === b.pendingUpload &&
    a.pendingDisconnect === b.pendingDisconnect &&
    connectionsEqual(a.connection, b.connection)
  );
}

export function loadTickTickOAuthConfig(accountId: string | null | undefined): TickTickOAuthConfig {
  const envDefaults = getEnvTickTickOAuthConfig();
  const storage = getStorage();
  if (!storage) return envDefaults;
  try {
    const raw = storage.getItem(oauthCfgStorageKey(accountId));
    if (!raw) return envDefaults;
    const parsed = JSON.parse(raw) as Partial<TickTickOAuthConfig>;
    return {
      clientId: (typeof parsed.clientId === "string" && parsed.clientId.trim()) || envDefaults.clientId,
      clientSecret:
        (typeof parsed.clientSecret === "string" && parsed.clientSecret.trim()) || envDefaults.clientSecret,
    };
  } catch {
    return envDefaults;
  }
}

export function saveTickTickOAuthConfig(
  accountId: string | null | undefined,
  cfg: TickTickOAuthConfig,
): TickTickOAuthConfig {
  const normalized: TickTickOAuthConfig = {
    clientId: cfg.clientId.trim(),
    clientSecret: cfg.clientSecret.trim(),
  };
  const storage = getStorage();
  if (storage) {
    try {
      if (!normalized.clientId && !normalized.clientSecret) {
        storage.removeItem(oauthCfgStorageKey(accountId));
      } else {
        storage.setItem(oauthCfgStorageKey(accountId), JSON.stringify(normalized));
      }
    } catch {
      // Ignore storage errors.
    }
  }
  return loadTickTickOAuthConfig(accountId);
}

export function loadSyncedFocusIds(accountId: string | null | undefined): string[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(syncedIdsStorageKey(accountId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

export function rememberSyncedFocusIds(accountId: string | null | undefined, ids: string[]): void {
  if (ids.length === 0) return;
  const storage = getStorage();
  if (!storage) return;
  const existing = loadSyncedFocusIds(accountId);
  const merged = [...existing];
  const seen = new Set(existing);
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }
  const bounded = merged.slice(-MAX_STORED_SYNCED_IDS);
  try {
    storage.setItem(syncedIdsStorageKey(accountId), JSON.stringify(bounded));
  } catch {
    // Ignore storage errors.
  }
}

export function loadCachedTickTickSnapshot(
  accountId: string | null | undefined,
  todayKey: string,
): TickTickTasksSnapshot | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(snapshotStorageKey(accountId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { dateKey?: string; snapshot?: TickTickTasksSnapshot };
    if (!parsed.snapshot) return null;
    if (parsed.dateKey !== todayKey) {
      return {
        ...parsed.snapshot,
        completedTodayCount: 0,
        completedToday: [],
      };
    }
    return parsed.snapshot;
  } catch {
    return null;
  }
}

export function saveCachedTickTickSnapshot(
  accountId: string | null | undefined,
  todayKey: string,
  snapshot: TickTickTasksSnapshot | null,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (!snapshot) {
      storage.removeItem(snapshotStorageKey(accountId));
    } else {
      storage.setItem(snapshotStorageKey(accountId), JSON.stringify({ dateKey: todayKey, snapshot }));
    }
  } catch {
    // Ignore storage errors.
  }
}

export function formatLocalDateKey(epochMs: number): string {
  const d = new Date(epochMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function startOfLocalDayMs(nowMs = Date.now()): number {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

export function computeEarnedMinutesCredited(durationMinutes: number, workRatio: number): number {
  const safeMinutes = Math.max(0, Math.floor(durationMinutes));
  const safeRatio = Math.max(1, Math.round(workRatio));
  return Math.floor(safeMinutes / safeRatio);
}

export function isPersonalTokenConnection(connection: TickTickConnection | null): boolean {
  if (!connection) return false;
  if (!connection.refreshToken && connection.accessToken.startsWith("tp_")) {
    return true;
  }
  return !connection.refreshToken && connection.expiresAt == null;
}

export function shouldRefreshOAuthToken(
  connection: TickTickConnection | null,
  nowMs = Date.now(),
): boolean {
  if (!connection?.refreshToken || connection.expiresAt == null) return false;
  return connection.expiresAt <= nowMs + EXPIRY_REFRESH_BUFFER_MS;
}

export function reconcileCloudAndLocalConnection(
  localState: TickTickLocalState,
  cloudState: TickTickCloudConnectionState | null | undefined,
): {
  nextLocal: TickTickLocalState;
  action: "none" | "upload-local" | "upload-disconnect" | "adopted-cloud";
} {
  if (!cloudState) {
    return { nextLocal: localState, action: "none" };
  }
  const cloudConn = normalizeTickTickConnection(cloudState.connection);

  if (localState.pendingDisconnect) {
    if (!cloudConn) {
      return {
        nextLocal: {
          connection: null,
          lastCloudRevision: cloudState.revision,
          pendingUpload: false,
          pendingDisconnect: false,
        },
        action: "none",
      };
    }
    if (
      localState.lastCloudRevision !== null &&
      cloudState.revision > localState.lastCloudRevision
    ) {
      return {
        nextLocal: {
          connection: cloudConn,
          lastCloudRevision: cloudState.revision,
          pendingUpload: false,
          pendingDisconnect: false,
        },
        action: "adopted-cloud",
      };
    }
    return { nextLocal: localState, action: "upload-disconnect" };
  }

  if (localState.pendingUpload && localState.connection) {
    if (connectionsEqual(cloudConn, localState.connection)) {
      return {
        nextLocal: {
          connection: localState.connection,
          lastCloudRevision: cloudState.revision,
          pendingUpload: false,
          pendingDisconnect: false,
        },
        action: "none",
      };
    }
    return { nextLocal: localState, action: "upload-local" };
  }

  if (localState.lastCloudRevision !== cloudState.revision) {
    return {
      nextLocal: {
        connection: cloudConn,
        lastCloudRevision: cloudState.revision,
        pendingUpload: false,
        pendingDisconnect: false,
      },
      action: "adopted-cloud",
    };
  }

  if (!localState.connection && cloudConn) {
    return {
      nextLocal: {
        connection: cloudConn,
        lastCloudRevision: cloudState.revision,
        pendingUpload: false,
        pendingDisconnect: false,
      },
      action: "adopted-cloud",
    };
  }

  return { nextLocal: localState, action: "none" };
}

export function computePendingFocusCredits(
  sessions: TickTickFocusSession[],
  alreadySyncedIds: Set<string>,
  workRatio: number,
): PendingFocusWorkCredit[] {
  const out: PendingFocusWorkCredit[] = [];
  const seen = new Set(alreadySyncedIds);
  for (const session of sessions) {
    const id = session.recordId.trim();
    if (!id || seen.has(id)) continue;
    const durationMinutes = Math.floor(session.durationMinutes);
    if (!Number.isFinite(durationMinutes) || durationMinutes < 1) continue;
    seen.add(id);
    const title = session.title.trim() || "TickTick Focus";
    const projectName = session.projectName?.trim();
    out.push({
      recordId: id,
      title,
      durationMinutes,
      timestamp: session.timestamp,
      source: "TICKTICK_FOCUS_API",
      earnedMinutesCredited: computeEarnedMinutesCredited(durationMinutes, workRatio),
      date: formatLocalDateKey(session.timestamp),
      tasksCompleted: 0,
      ...(projectName ? { projectName } : {}),
    });
  }
  return out;
}

export async function pushTickTickConnectionToCloud(args: {
  accountId: string | null | undefined;
  connection: TickTickConnection | null;
  expectedRevision: number;
  saveConnection: SaveTickTickConnectionFn;
  getConnection?: GetTickTickConnectionFn;
}): Promise<{ applied: boolean; revision: number }> {
  let revision = args.expectedRevision;
  let result = await args.saveConnection({
    expectedRevision: revision,
    connection: args.connection,
  });
  if (!result.applied) {
    revision = result.revision;
    if (args.getConnection && revision <= 0) {
      try {
        const latest = await args.getConnection();
        revision = latest.revision;
      } catch {
        // Fall through with returned revision.
      }
    }
    result = await args.saveConnection({
      expectedRevision: revision,
      connection: args.connection,
    });
  }
  if (result.applied) {
    saveLocalTickTickState(args.accountId, {
      connection: args.connection,
      lastCloudRevision: result.revision,
      pendingUpload: false,
      pendingDisconnect: false,
    });
  }
  return result;
}

async function refreshWithSingleFlight(args: {
  accountId: string | null | undefined;
  connection: TickTickConnection;
  oauthConfig: TickTickOAuthConfig;
  expectedRevision: number;
  saveConnection?: SaveTickTickConnectionFn;
  getConnection?: GetTickTickConnectionFn;
  invokeFn: TickTickInvokeFn;
}): Promise<TickTickConnection> {
  const key = safeAccountKey(args.accountId);
  const existing = refreshInFlightByAccount.get(key);
  if (existing) return existing;

  const task = (async () => {
    const refreshToken = args.connection.refreshToken;
    if (!refreshToken) {
      throw new Error("TickTick session expired. Reconnect with TickTick.");
    }
    if (!args.oauthConfig.clientId || !args.oauthConfig.clientSecret) {
      throw new Error(
        "REAUTH_REQUIRED: TickTick OAuth session expired and no desktop OAuth Client ID/Secret is configured. Reconnect on Android, configure OAuth credentials, or connect with a Personal Token.",
      );
    }

    const refreshed = await args.invokeFn<TickTickConnection>("ticktick_refresh_token", {
      clientId: args.oauthConfig.clientId,
      clientSecret: args.oauthConfig.clientSecret,
      refreshToken,
    });
    const normalized = normalizeTickTickConnection({
      ...refreshed,
      userName: refreshed.userName || args.connection.userName,
    });
    if (!normalized) {
      throw new Error("TickTick returned an invalid refreshed token.");
    }

    saveLocalTickTickState(args.accountId, {
      connection: normalized,
      lastCloudRevision: args.expectedRevision,
      pendingUpload: Boolean(args.saveConnection),
      pendingDisconnect: false,
    });

    if (args.saveConnection) {
      try {
        await pushTickTickConnectionToCloud({
          accountId: args.accountId,
          connection: normalized,
          expectedRevision: args.expectedRevision,
          saveConnection: args.saveConnection,
          getConnection: args.getConnection,
        });
      } catch {
        // Keep local refreshed token and pendingUpload=true for next sync.
      }
    }
    return normalized;
  })().finally(() => {
    refreshInFlightByAccount.delete(key);
  });

  refreshInFlightByAccount.set(key, task);
  return task;
}

export async function runTickTickSync(args: {
  accountId: string | null | undefined;
  cloudState: TickTickCloudConnectionState | null | undefined;
  workRatio: number;
  existingRecordIds: Iterable<string>;
  tauriReady: boolean;
  oauthConfig?: TickTickOAuthConfig;
  nowMs?: number;
  invokeFn?: TickTickInvokeFn;
  saveConnection?: SaveTickTickConnectionFn;
  getConnection?: GetTickTickConnectionFn;
  recordWork: RecordWorkFn;
}): Promise<TickTickSyncOutcome> {
  const nowMs = args.nowMs ?? Date.now();
  const todayKey = formatLocalDateKey(nowMs);
  const startOfToday = startOfLocalDayMs(nowMs);
  const completedSinceMs = nowMs - LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  const invokeFn = args.invokeFn ?? ((cmd, cmdArgs) => invoke(cmd, cmdArgs));

  const currentLocal = loadLocalTickTickState(args.accountId);
  const reconciled = reconcileCloudAndLocalConnection(currentLocal, args.cloudState);
  let activeLocal = reconciled.nextLocal;
  saveLocalTickTickState(args.accountId, activeLocal);

  if (args.saveConnection) {
    const rev = args.cloudState?.revision ?? activeLocal.lastCloudRevision ?? 0;
    if (reconciled.action === "upload-disconnect") {
      try {
        await pushTickTickConnectionToCloud({
          accountId: args.accountId,
          connection: null,
          expectedRevision: rev,
          saveConnection: args.saveConnection,
          getConnection: args.getConnection,
        });
        activeLocal = loadLocalTickTickState(args.accountId);
      } catch {
        // Retry on next sync.
      }
    } else if (reconciled.action === "upload-local" && activeLocal.connection) {
      try {
        await pushTickTickConnectionToCloud({
          accountId: args.accountId,
          connection: activeLocal.connection,
          expectedRevision: rev,
          saveConnection: args.saveConnection,
          getConnection: args.getConnection,
        });
        activeLocal = loadLocalTickTickState(args.accountId);
      } catch {
        // Retry on next sync.
      }
    }
  }

  let connection = activeLocal.connection;
  if (!connection) {
    saveCachedTickTickSnapshot(args.accountId, todayKey, null);
    return {
      ok: true,
      needsReauth: false,
      error: null,
      sessionsCredited: 0,
      earnedMinutesCredited: 0,
      snapshot: null,
      updatedConnection: null,
    };
  }

  if (!args.tauriReady) {
    return {
      ok: false,
      needsReauth: false,
      error: "Desktop app runtime required to connect directly to TickTick API.",
      sessionsCredited: 0,
      earnedMinutesCredited: 0,
      snapshot: loadCachedTickTickSnapshot(args.accountId, todayKey),
      updatedConnection: connection,
    };
  }

  const oauthCfg = args.oauthConfig ?? loadTickTickOAuthConfig(args.accountId);
  const revision = args.cloudState?.revision ?? activeLocal.lastCloudRevision ?? 0;

  if (shouldRefreshOAuthToken(connection, nowMs)) {
    if (oauthCfg.clientId && oauthCfg.clientSecret) {
      try {
        connection = await refreshWithSingleFlight({
          accountId: args.accountId,
          connection,
          oauthConfig: oauthCfg,
          expectedRevision: revision,
          saveConnection: args.saveConnection,
          getConnection: args.getConnection,
          invokeFn,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const reauth =
          message.includes("REAUTH_REQUIRED:") ||
          message.includes("HTTP 400") ||
          message.includes("HTTP 401");
        return {
          ok: false,
          needsReauth: reauth,
          error: message.replace(/^REAUTH_REQUIRED:\s*/, ""),
          sessionsCredited: 0,
          earnedMinutesCredited: 0,
          snapshot: loadCachedTickTickSnapshot(args.accountId, todayKey),
          updatedConnection: connection,
        };
      }
    }
  }

  let payload: TickTickSyncPayload;
  try {
    payload = await invokeFn<TickTickSyncPayload>("ticktick_fetch_sync_data", {
      accessToken: connection.accessToken,
      completedSinceMs,
      startOfTodayMs: startOfToday,
      nowMs,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      needsReauth: false,
      error: message,
      sessionsCredited: 0,
      earnedMinutesCredited: 0,
      snapshot: loadCachedTickTickSnapshot(args.accountId, todayKey),
      updatedConnection: connection,
    };
  }

  if (payload.expiredOrUnauthorized) {
    if (connection.refreshToken && oauthCfg.clientId && oauthCfg.clientSecret) {
      try {
        connection = await refreshWithSingleFlight({
          accountId: args.accountId,
          connection,
          oauthConfig: oauthCfg,
          expectedRevision: revision,
          saveConnection: args.saveConnection,
          getConnection: args.getConnection,
          invokeFn,
        });
        payload = await invokeFn<TickTickSyncPayload>("ticktick_fetch_sync_data", {
          accessToken: connection.accessToken,
          completedSinceMs,
          startOfTodayMs: startOfToday,
          nowMs,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          needsReauth: true,
          error: message.replace(/^REAUTH_REQUIRED:\s*/, ""),
          sessionsCredited: 0,
          earnedMinutesCredited: 0,
          snapshot: loadCachedTickTickSnapshot(args.accountId, todayKey),
          updatedConnection: connection,
        };
      }
    } else {
      const reason = connection.refreshToken
        ? "TickTick OAuth session expired. Reconnect on Android, add desktop OAuth Client ID & Secret below, or connect with a Personal Token."
        : "TickTick rejected the saved token. Generate a new TickTick Personal Token or sign in again.";
      return {
        ok: false,
        needsReauth: true,
        error: reason,
        sessionsCredited: 0,
        earnedMinutesCredited: 0,
        snapshot: loadCachedTickTickSnapshot(args.accountId, todayKey),
        updatedConnection: connection,
      };
    }
  }

  if (payload.expiredOrUnauthorized) {
    return {
      ok: false,
      needsReauth: true,
      error: payload.error || "TickTick rejected credentials. Reconnect your account.",
      sessionsCredited: 0,
      earnedMinutesCredited: 0,
      snapshot: loadCachedTickTickSnapshot(args.accountId, todayKey),
      updatedConnection: connection,
    };
  }

  const knownIds = new Set<string>(loadSyncedFocusIds(args.accountId));
  for (const id of args.existingRecordIds) {
    if (id) knownIds.add(id);
  }

  const pendingCredits = computePendingFocusCredits(payload.focusSessions, knownIds, args.workRatio);
  let sessionsCredited = 0;
  let earnedMinutesCredited = 0;
  const newlySynced: string[] = [];
  let creditError: string | null = payload.error ?? null;

  for (const item of pendingCredits) {
    try {
      const res = await args.recordWork(item);
      newlySynced.push(item.recordId);
      if (!res.duplicate) {
        sessionsCredited += 1;
        earnedMinutesCredited += item.earnedMinutesCredited;
      }
    } catch (err) {
      creditError = err instanceof Error ? err.message : String(err);
      break;
    }
  }

  rememberSyncedFocusIds(args.accountId, newlySynced);

  const snapshot: TickTickTasksSnapshot = {
    projectsCount: payload.projectsCount,
    completedTodayCount: payload.completedTodayCount,
    completedToday: payload.completedToday,
    openTasks: payload.openTasks,
    fetchedAtMs: payload.fetchedAtMs,
    focusAvailable: payload.focusAvailable,
  };
  saveCachedTickTickSnapshot(args.accountId, todayKey, snapshot);

  return {
    ok: creditError === null,
    needsReauth: false,
    error: creditError,
    sessionsCredited,
    earnedMinutesCredited,
    snapshot,
    updatedConnection: connection,
  };
}

export async function verifyTickTickPersonalToken(accessToken: string): Promise<TickTickVerifyResult> {
  return invoke<TickTickVerifyResult>("ticktick_verify_token", { accessToken: accessToken.trim() });
}

export async function startTickTickOAuthFlow(
  oauthConfig: TickTickOAuthConfig,
): Promise<TickTickOAuthStartResult> {
  return invoke<TickTickOAuthStartResult>("ticktick_start_oauth", {
    clientId: oauthConfig.clientId.trim(),
    clientSecret: oauthConfig.clientSecret.trim(),
  });
}

export async function pollTickTickOAuthFlow(flowId: string): Promise<TickTickOAuthPollResult> {
  return invoke<TickTickOAuthPollResult>("ticktick_poll_oauth", { flowId });
}

export async function completeTickTickOAuthManual(args: {
  flowId?: string;
  input: string;
  oauthConfig: TickTickOAuthConfig;
}): Promise<TickTickConnection> {
  return invoke<TickTickConnection>("ticktick_complete_oauth_manual", {
    flowId: args.flowId ?? null,
    input: args.input,
    clientId: args.oauthConfig.clientId.trim(),
    clientSecret: args.oauthConfig.clientSecret.trim(),
  });
}

export async function cancelTickTickOAuthFlow(flowId?: string): Promise<void> {
  await invoke("ticktick_cancel_oauth", { flowId: flowId ?? null });
}
