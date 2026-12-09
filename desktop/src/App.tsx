import {
  Authenticated,
  AuthLoading,
  Unauthenticated,
  useMutation,
  useQuery,
} from "convex/react";
import { SignIn } from "@clerk/clerk-react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api as convexApi } from "../../convex/_generated/api";
import {
  localDate,
  localDateOffset,
  syncApi,
  type KnownTarget,
  type KnownTargetDevice,
  type TargetGroup,
  type TargetGroupMember,
  type UsageBucket,
  type UsageSummary,
  type UserPrefs,
} from "./sync";
import { accountUsage, acknowledgeSync, enqueueSync, peekSync, unacknowledgedUsage } from "./offlineQueue";
import { boundaryLeisureSeconds, formatTimeDuration, mergeLiveTodayUsage, timeRatio, todayWorkSeconds } from "./timeMetrics";
import { accountClient, flushMutations, useDurableMutation, useMutationReplay } from "./durableSync";
import { claimPermanentTargets, discoverPermanentTargets, permanentTargetsOwnedByAccount } from "./permanentSync";
import { useFocusAuth } from "./auth";
import { browserProtectionPolicy, browserProtectionStatusLabel } from "./browserProtection";
import RestrictedBrowsingSettings from "./RestrictedBrowsingSettings";
import { signOutProtectionPolicy } from "./signOutProtection";
import { DESKTOP_FROG_ENABLED } from "./features";
import FrogCard from "./FrogCard";
import FrogSetup from "./FrogSetup";
import { configureDesktopFrog, useNativeFrogPolicy } from "./frogNative";
import { VoidLauncherBridge } from "./voidLauncher";
import ApprovalUnlockPanel from "./ApprovalUnlockPanel";
import { useStrictActive } from "./useStrictActive";
import {
  applyAutoMergeToGroups,
  findAutoMergeSuggestions,
  type AutoMergeSuggestion,
} from "./autoMerge";
import { packIconFor, packIconUrlFor } from "./targetIcons";
import { useStrictUninstallGuard } from "./strictUninstall";
import { MAX_STRICT_HOURS, STRICT_HOUR_OPTIONS, strictDurationLabel, strictEndError } from "./strictTiming";
import { assertStrictSettingChange, isStrictSettingsLocked } from "./strictSettings";
import {
  FROG_UI_MAX_REQUIRED_MINUTES,
  FROG_UI_MIN_REQUIRED_MINUTES,
  addTrackedSeconds,
  useFrogState,
} from "./frog";
import {
  computeEarnedMinutesCredited,
  loadCachedTickTickSnapshot,
  loadLocalTickTickState,
  loadTickTickOAuthConfig,
  localTickTickStatesEqual,
  pushTickTickConnectionToCloud,
  reconcileCloudAndLocalConnection,
  runTickTickSync,
  saveLocalTickTickState,
  saveTickTickOAuthConfig,
  verifyTickTickPersonalToken,
  type TickTickConnection,
  type TickTickOAuthConfig,
  type TickTickTasksSnapshot,
} from "./ticktick";
import TickTickConnectionsSection from "./TickTickConnectionsSection";
import NukeOverlay, { NukeButton } from "./NukeOverlay";
import "./styles.css";
import "./loading.css";

const api: any = convexApi;
type Tab = "focus" | "boundaries" | "permalock" | "settings" | "account";
type AppItem = {
  packageName: string;
  appName: string;
  isBlocked: boolean;
  category: string;
  specificShortsOnly?: boolean;
};
type SiteItem = {
  domain: string;
  displayName: string;
  isBlocked: boolean;
  category: string;
  isCustom?: boolean;
  permanent?: boolean;
  accountPermanent?: boolean;
};
type WorkRecord = {
  recordId?: string;
  title: string;
  durationMinutes: number;
  timestamp: number;
  source?: string;
  earnedMinutesCredited?: number;
};
type NativeIdentity = {
  id: string;
  name: string;
  platform: string;
  createdAtMs: number;
};
type NativeCurrent = {
  capturedAtMs: number;
  appId: string;
  appName: string;
  windowTitle: string;
  browserDomain?: string;
  deviceId: string;
  deviceName: string;
  idle: boolean;
  idleMillis?: number | null;
  blocked?: boolean;
};
type NativeUsage = {
  date: string;
  appId: string;
  appName: string;
  browserDomain?: string;
  activeSeconds: number;
  deviceId: string;
  deviceName: string;
  platform: string;
};
type NativeSnapshot = {
  device: NativeIdentity;
  current?: NativeCurrent;
  usage: NativeUsage[];
  running: boolean;
  blockedTargets?: { appIds: string[]; domains: string[] };
  config?: {
    sampleIntervalMs: number;
    idleThresholdSeconds: number;
    captureBrowserDomains: boolean;
  };
};
type NativeStatus = {
  running: boolean;
  enforcementActive: boolean;
  current?: NativeCurrent;
  lastError?: string | null;
  browserProtectionRequired?: boolean;
  browserProtectionEnabled?: boolean;
  browserProtection?: { browser: string; healthy: boolean; graceRemainingSeconds: number; reason?: string | null } | null;
  browserProtectionScanState?: "idle" | "checking" | "no_browser" | "browser" | "scan_error";
  browserProtectionError?: string | null;
};

function Icon({
  name,
  size = 20,
}: {
  name:
    | "focus"
    | "grid"
    | "settings"
    | "user"
    | "clock"
    | "monitor"
    | "phone"
    | "globe"
    | "search"
    | "check"
    | "pause"
    | "play"
    | "sync"
    | "lock"
    | "shield"
    | "plus";
  size?: number;
}) {
  const paths: Record<string, React.ReactNode> = {
    focus: (
      <>
        <rect x="4" y="4" width="6" height="6" rx="1" />
        <rect x="14" y="4" width="6" height="6" rx="1" />
        <rect x="4" y="14" width="6" height="6" rx="1" />
        <rect x="14" y="14" width="6" height="6" rx="1" />
      </>
    ),
    grid: (
      <>
        <circle cx="6" cy="6" r="2" />
        <circle cx="12" cy="6" r="2" />
        <circle cx="18" cy="6" r="2" />
        <circle cx="6" cy="12" r="2" />
        <circle cx="12" cy="12" r="2" />
        <circle cx="18" cy="12" r="2" />
        <circle cx="6" cy="18" r="2" />
        <circle cx="12" cy="18" r="2" />
        <circle cx="18" cy="18" r="2" />
      </>
    ),
    settings: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 .6 1.7 1.7 0 0 0-.4 1.1V21h-4v-.1A1.7 1.7 0 0 0 8.6 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-.6-1 1.7 1.7 0 0 0-1.1-.4H3v-4h.1A1.7 1.7 0 0 0 4.6 8.6a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-.6 1.7 1.7 0 0 0 .4-1.1V3h4v.1A1.7 1.7 0 0 0 15.4 4.6a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.4 9c.14.38.36.72.65 1 .3.27.68.4 1.08.4H21v4h-.1a1.7 1.7 0 0 0-1.5.6Z" />
      </>
    ),
    user: (
      <>
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21a8 8 0 0 1 16 0" />
      </>
    ),
    clock: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    monitor: (
      <>
        <rect x="3" y="4" width="18" height="13" rx="2" />
        <path d="M8 21h8m-4-4v4" />
      </>
    ),
    phone: (
      <>
        <rect x="7" y="2" width="10" height="20" rx="2" />
        <path d="M11 18h2" />
      </>
    ),
    globe: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
      </>
    ),
    search: (
      <>
        <circle cx="10.5" cy="10.5" r="6.5" />
        <path d="m16 16 5 5" />
      </>
    ),
    check: <path d="m5 12 4 4L19 6" />,
    pause: (
      <>
        <path d="M9 6v12M15 6v12" />
      </>
    ),
    play: <path d="m9 6 9 6-9 6Z" />,
    sync: (
      <>
        <path d="M20 7h-5V2" />
        <path d="M20 7a9 9 0 1 0 1 7" />
      </>
    ),
    lock: (
      <>
        <rect x="5" y="10" width="14" height="11" rx="2" />
        <path d="M8 10V7a4 4 0 0 1 8 0v3" />
      </>
    ),
    shield: (
      <>
        <path d="M12 3l7 3v5c0 4.4-2.9 7.4-7 9-4.1-1.6-7-4.6-7-9V6Z" />
        <path d="m9 12 2 2 4-4" />
      </>
    ),
    plus: <path d="M12 5v14M5 12h14" />,
  };
  return (
    <svg
      className="icon-svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

function fmt(seconds: number) {
  return formatTimeDuration(seconds);
}
function formatSyncAge(ageMs: number) {
  const ageMinutes = Math.max(0, Math.floor(ageMs / 60_000));
  if (ageMinutes < 1) return "Just now";
  if (ageMinutes < 60) return `${ageMinutes} min ago`;
  const ageHours = Math.floor(ageMinutes / 60);
  if (ageHours < 24) {
    const remainingMinutes = ageMinutes % 60;
    return remainingMinutes > 0
      ? `${ageHours} hr ${remainingMinutes} min ago`
      : `${ageHours} hr ago`;
  }
  const ageDays = Math.floor(ageHours / 24);
  return `${ageDays} day${ageDays === 1 ? "" : "s"} ago`;
}
function formatBank(seconds: number) {
  const total = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}
function todayLabel() {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
  }).format(new Date());
}
function tauriAvailable() {
  return Boolean((window as any).__TAURI_INTERNALS__);
}

// Real device id: prefer the Tauri tracker identity, else a random id persisted in
// localStorage. Returns null when neither is available (e.g. storage blocked) so
// callers can skip heartbeat/usage uploads instead of sending a junk id.
function getStoredDeviceId(): string | null {
  try {
    const store = window.localStorage;
    const existing = store.getItem("focuslock.desktopDeviceId");
    if (existing) return existing;
    const c = window.crypto as any;
    const fresh = `windows:${c && typeof c.randomUUID === "function" ? c.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`}`;
    store.setItem("focuslock.desktopDeviceId", fresh);
    return fresh;
  } catch {
    return null;
  }
}

// Cross-platform prefs come from the `userPrefs` doc (focus:getDashboard). Each
// numeric field carries its own `*UpdatedAt` (ms epoch) so Android, desktop and
// the extension resolve last-writer-wins independently. A localStorage copy
// keeps the value before the query resolves and across re-sign-ins; when the
// local copy is newer than the account it is pushed so other platforms converge.
const DEFAULT_WORK_RATIO = 4;
const DEFAULT_TASK_BONUS_MINUTES = 5;
const WORK_RATIO_MIN = 1;
const WORK_RATIO_MAX = 10;
const TASK_BONUS_MIN = 0;
const TASK_BONUS_MAX = 20;
const PREFS_CACHE_KEY = "focuslock.prefs";
const LEGACY_WORK_RATIO_KEY = "focuslock.workRatio";
const LEGACY_TASK_BONUS_KEY = "focuslock.taskBonus";
const PREFS_PUSH_DEBOUNCE_MS = 600;

type SyncedPrefs = {
  workRatio: number;
  workRatioUpdatedAt: number;
  taskBonusMinutes: number;
  taskBonusMinutesUpdatedAt: number;
};

function clampPref(n: unknown, fallback: number, min: number, max: number) {
  const num = Number(n);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function accountStorageKey(accountKey: string | null | undefined) {
  return accountKey ? `${PREFS_CACHE_KEY}:${encodeURIComponent(accountKey)}` : `${PREFS_CACHE_KEY}:offline`;
}

function readLocalPrefs(accountKey?: string | null): SyncedPrefs {
  const base: SyncedPrefs = {
    workRatio: DEFAULT_WORK_RATIO,
    workRatioUpdatedAt: 0,
    taskBonusMinutes: DEFAULT_TASK_BONUS_MINUTES,
    taskBonusMinutesUpdatedAt: 0,
  };
  try {
    const scopedKey = accountStorageKey(accountKey);
    const raw = window.localStorage.getItem(scopedKey) || (accountKey ? null : window.localStorage.getItem(PREFS_CACHE_KEY));
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SyncedPrefs>;
      return {
        workRatio: clampPref(
          parsed.workRatio,
          base.workRatio,
          WORK_RATIO_MIN,
          WORK_RATIO_MAX,
        ),
        workRatioUpdatedAt: Number(parsed.workRatioUpdatedAt) || 0,
        taskBonusMinutes: clampPref(
          parsed.taskBonusMinutes,
          base.taskBonusMinutes,
          TASK_BONUS_MIN,
          TASK_BONUS_MAX,
        ),
        taskBonusMinutesUpdatedAt:
          Number(parsed.taskBonusMinutesUpdatedAt) || 0,
      };
    }
    // Migrate the old device-only keys. They had no timestamp, so treat them as
    // ts 0: a remote value always wins, but an offline user keeps their choice.
    const migratedRatio = window.localStorage.getItem(LEGACY_WORK_RATIO_KEY);
    const migratedBonus = window.localStorage.getItem(LEGACY_TASK_BONUS_KEY);
    if (migratedRatio !== null || migratedBonus !== null) {
      return {
        ...base,
        workRatio: clampPref(
          migratedRatio,
          base.workRatio,
          WORK_RATIO_MIN,
          WORK_RATIO_MAX,
        ),
        taskBonusMinutes: clampPref(
          migratedBonus,
          base.taskBonusMinutes,
          TASK_BONUS_MIN,
          TASK_BONUS_MAX,
        ),
      };
    }
  } catch {
    /* storage blocked: keep values in memory only */
  }
  return base;
}

function writeLocalPrefs(prefs: SyncedPrefs, accountKey?: string | null) {
  try {
    window.localStorage.setItem(accountStorageKey(accountKey), JSON.stringify(prefs));
  } catch {
    /* private mode: keep in memory */
  }
}

function samePrefs(a: SyncedPrefs, b: SyncedPrefs) {
  return (
    a.workRatio === b.workRatio &&
    a.workRatioUpdatedAt === b.workRatioUpdatedAt &&
    a.taskBonusMinutes === b.taskBonusMinutes &&
    a.taskBonusMinutesUpdatedAt === b.taskBonusMinutesUpdatedAt
  );
}

// Per-field last-writer-wins. Returns the merged values plus which fields the
// local copy is ahead on (those must be pushed so other platforms converge).
function mergeRemotePrefs(
  remote: UserPrefs | null | undefined,
  local: SyncedPrefs,
) {
  const remoteRatioAt = remote?.workRatioUpdatedAt || 0;
  const remoteBonusAt = remote?.taskBonusMinutesUpdatedAt || 0;
  const remoteRatioNewer =
    typeof remote?.workRatio === "number" &&
    remoteRatioAt > local.workRatioUpdatedAt;
  const remoteBonusNewer =
    typeof remote?.taskBonusMinutes === "number" &&
    remoteBonusAt > local.taskBonusMinutesUpdatedAt;
  const merged: SyncedPrefs = {
    workRatio: remoteRatioNewer
      ? clampPref(
          remote?.workRatio,
          local.workRatio,
          WORK_RATIO_MIN,
          WORK_RATIO_MAX,
        )
      : local.workRatio,
    workRatioUpdatedAt: remoteRatioNewer
      ? remoteRatioAt
      : local.workRatioUpdatedAt,
    taskBonusMinutes: remoteBonusNewer
      ? clampPref(
          remote?.taskBonusMinutes,
          local.taskBonusMinutes,
          TASK_BONUS_MIN,
          TASK_BONUS_MAX,
        )
      : local.taskBonusMinutes,
    taskBonusMinutesUpdatedAt: remoteBonusNewer
      ? remoteBonusAt
      : local.taskBonusMinutesUpdatedAt,
  };
  return {
    merged,
    pushRatio: local.workRatioUpdatedAt > remoteRatioAt,
    pushBonus: local.taskBonusMinutesUpdatedAt > remoteBonusAt,
  };
}

// Per-device flag persisted locally. Matches how Android stores its equivalent
// settings (DataStore) without inventing a Convex field that does not exist.
function useLocalFlag(key: string, initial = false): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState<boolean>(() => {
    try {
      const raw = window.localStorage.getItem(key);
      return raw === null ? initial : raw === "1";
    } catch {
      return initial;
    }
  });
  const update = useCallback(
    (next: boolean) => {
      setValue(next);
      try {
        window.localStorage.setItem(key, next ? "1" : "0");
      } catch {
        // Ignore storage failures — the in-memory value still applies.
      }
    },
    [key],
  );
  return [value, update];
}

function useSyncedPrefs(dashboard: any, accountKey?: string | null) {
  const savePrefs = useDurableMutation(syncApi.savePrefs);
  const [prefs, setPrefs] = useState<SyncedPrefs>(() => readLocalPrefs(accountKey));
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const remoteUpdatedAtRef = useRef(0);
  const pendingRef = useRef({ ratio: false, bonus: false });
  const pushTimerRef = useRef<number | null>(null);

  const pushPrefs = useCallback(
    (snapshot: SyncedPrefs, fields: { ratio: boolean; bonus: boolean }) => {
      if (!fields.ratio && !fields.bonus) return;
      // Patch-only body: never send strictMode/weeklyReport/... so this write
      // cannot clobber the strict-mode toggle (and vice versa).
      const patch: {
        updatedAt: number;
        workRatio?: number;
        workRatioUpdatedAt?: number;
        taskBonusMinutes?: number;
        taskBonusMinutesUpdatedAt?: number;
      } = {
        updatedAt: Math.max(Date.now(), remoteUpdatedAtRef.current),
      };
      if (fields.ratio) {
        patch.workRatio = snapshot.workRatio;
        patch.workRatioUpdatedAt = snapshot.workRatioUpdatedAt;
      }
      if (fields.bonus) {
        patch.taskBonusMinutes = snapshot.taskBonusMinutes;
        patch.taskBonusMinutesUpdatedAt = snapshot.taskBonusMinutesUpdatedAt;
      }
      savePrefs(patch).catch((err) =>
        console.warn("[focuslock] savePrefs (ratio/bonus) failed", err),
      );
    },
    [savePrefs],
  );

  const flushPush = useCallback(() => {
    if (pushTimerRef.current !== null) {
      window.clearTimeout(pushTimerRef.current);
      pushTimerRef.current = null;
    }
    const fields = pendingRef.current;
    pendingRef.current = { ratio: false, bonus: false };
    pushPrefs(prefsRef.current, fields);
  }, [pushPrefs]);

  // Debounce rapid slider drags: keep the newest value, push once they settle.
  const schedulePush = useCallback(
    (fields: { ratio: boolean; bonus: boolean }) => {
      pendingRef.current = {
        ratio: pendingRef.current.ratio || fields.ratio,
        bonus: pendingRef.current.bonus || fields.bonus,
      };
      if (pushTimerRef.current !== null)
        window.clearTimeout(pushTimerRef.current);
      pushTimerRef.current = window.setTimeout(
        flushPush,
        PREFS_PUSH_DEBOUNCE_MS,
      );
    },
    [flushPush],
  );

  // Merge when the dashboard (re)loads. Our own pushes also change the query
  // result, so only strictly-newer remote fields are adopted and only strictly-
  // newer local fields are pushed — otherwise the two would ping-pong.
  useEffect(() => {
    const remote = dashboard?.prefs as UserPrefs | null | undefined;
    if (remote === undefined) return;
    remoteUpdatedAtRef.current = remote?.updatedAt || 0;
    const local = prefsRef.current;
    const { merged, pushRatio, pushBonus } = mergeRemotePrefs(remote, local);
    if (!samePrefs(merged, local)) {
      prefsRef.current = merged;
      setPrefs(merged);
      writeLocalPrefs(merged, accountKey);
    }
    if (pushRatio || pushBonus)
      schedulePush({ ratio: pushRatio, bonus: pushBonus });
  }, [accountKey, dashboard?.prefs, schedulePush]);

  useEffect(() => {
    const next = readLocalPrefs(accountKey);
    prefsRef.current = next;
    setPrefs(next);
    pendingRef.current = { ratio: false, bonus: false };
  }, [accountKey]);

  // Best-effort flush if the app closes mid-debounce.
  useEffect(
    () => () => {
      if (pushTimerRef.current !== null) flushPush();
    },
    [flushPush],
  );

  const setWorkRatio = useCallback(
    (next: number) => {
      const value = clampPref(
        next,
        prefsRef.current.workRatio,
        WORK_RATIO_MIN,
        WORK_RATIO_MAX,
      );
      const updated: SyncedPrefs = {
        ...prefsRef.current,
        workRatio: value,
        workRatioUpdatedAt: Date.now(),
      };
      prefsRef.current = updated;
      setPrefs(updated);
      writeLocalPrefs(updated, accountKey);
      schedulePush({ ratio: true, bonus: false });
    },
    [accountKey, schedulePush],
  );

  const setTaskBonus = useCallback(
    (next: number) => {
      const value = clampPref(
        next,
        prefsRef.current.taskBonusMinutes,
        TASK_BONUS_MIN,
        TASK_BONUS_MAX,
      );
      const updated: SyncedPrefs = {
        ...prefsRef.current,
        taskBonusMinutes: value,
        taskBonusMinutesUpdatedAt: Date.now(),
      };
      prefsRef.current = updated;
      setPrefs(updated);
      writeLocalPrefs(updated, accountKey);
      schedulePush({ ratio: false, bonus: true });
    },
    [accountKey, schedulePush],
  );

  return {
    workRatio: prefs.workRatio,
    taskBonus: prefs.taskBonusMinutes,
    setWorkRatio,
    setTaskBonus,
  } as const;
}

// Stable empty arrays: a fresh [] literal per render would defeat the
// React.memo / useMemo identity checks added below.
const EMPTY_DEVICES: any[] = [];
const EMPTY_USAGE: NativeUsage[] = [];
const EMPTY_TARGETS: any[] = [];
const EMPTY_GROUPS: any[] = [];

// Stable args object for no-argument Convex queries — a fresh {} per render
// would change the useMemo key inside convex/react's useQuery and resubscribe.
const EMPTY_ARGS: Record<string, never> = {};

type UsageRange = "today" | "7d" | "30d" | "all";
const USAGE_RANGES: { id: UsageRange; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "all", label: "All time" },
];
function usageRangeLabel(range: UsageRange): string {
  return USAGE_RANGES.find((entry) => entry.id === range)?.label || "Today";
}

// ---------------------------------------------------------------------------
// Daily-limit enforcement
//
// Native app boundaries and daily app limits use `BlockedTargets`; website
// entries require the browser extension, which owns website enforcement. The
// desktop still monitors browser-extension health and gives the user a repair
// window if that connection is lost.
//
// Usage rule: combinedSeconds = max(localSecondsToday, serverSecondsToday).
// - The ~25s upload cadence means the server total lags and may not include
//   another device's usage yet, i.e. it can only under-report. max() never
//   under-blocks and still fires from local data while offline.
// - Trade-off: a stale or larger server figure can over-block until the next
//   summary refresh; with a single shared cap that is the safe direction.
// ---------------------------------------------------------------------------

/**
 * Canonical website key: trimmed, lowercased and with a leading `www.` stripped
 * — exactly what Rust (`BlockedTargets::normalized`) and the Convex
 * `normalizeMemberKey` canonicalizer store. Exported so every desktop call site
 * shares one rule instead of drifting (a legacy `www.foo.com` row must match a
 * captured `foo.com` usage row). App/package keys are NOT passed through this:
 * `www.` is a website-only concern.
 */
export function normalizeSiteKey(value: string | null | undefined): string {
  return String(value || "")
    .trim()
    .replace(/^www\./i, "")
    .toLowerCase();
}

/** `"kind:key"` identity of a target: website keys canonicalized, app keys only
 * lowercased (Convex stores both lowercased; only websites drop `www.`). */
function targetKeyFor(kind: string, rawKey: string): string {
  return kind === "website"
    ? normalizeSiteKey(rawKey)
    : String(rawKey || "").toLowerCase();
}

/** Same mapping the upload path uses, normalized like Convex stores it. */
function usageTargetFor(entry: NativeUsage): {
  targetKind: "app" | "website";
  targetKey: string;
} {
  return entry.browserDomain
    ? {
        targetKind: "website",
        targetKey: normalizeSiteKey(entry.browserDomain),
      }
    : {
        targetKind: "app",
        targetKey: String(entry.appId || "").toLowerCase(),
      };
}

/** Today's local seconds keyed by `"kind:key"` with the same canonical keys
 * Convex stores (websites via normalizeSiteKey, apps lowercased). */
function localSecondsByTarget(
  usage: NativeUsage[],
  date: string,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const entry of usage) {
    if (entry.date !== date) continue;
    const { targetKind, targetKey } = usageTargetFor(entry);
    const key = `${targetKind}:${targetKey}`;
    map.set(key, (map.get(key) || 0) + Math.max(0, entry.activeSeconds || 0));
  }
  return map;
}

/** Same normalization Rust applies in BlockedTargets::normalized (clean_values). */
function normalizeTargetKeys(values: string[] | undefined): string[] {
  const seen = new Set<string>();
  for (const raw of values || []) {
    const value = String(raw || "")
      .trim()
      .replace(/^www\./i, "")
      .toLowerCase();
    if (value) seen.add(value);
  }
  return [...seen].sort();
}

function canonicalBlockedTargets(targets: {
  appIds?: string[];
  domains?: string[];
}): string {
  return JSON.stringify({
    appIds: normalizeTargetKeys(targets?.appIds),
    domains: normalizeTargetKeys(targets?.domains),
  });
}

// Exported so pure-function tests can pin the union + key-normalization rules;
// the component itself consumes it only through the enforcement effect.
//
// `frog` is optional so the union can also be evaluated without the lock (older
// call sites / future tests). When the frog lock is active the union additionally
// blocks every app and website in the Boundaries catalog except the frog
// allowlist, and the allowlist overrides base blocks and daily limits.
export type FrogLockContext = {
  locked: boolean;
  neededAppIds: string[];
  neededDomains: string[];
} | null | undefined;

// The frog lock never injects shell-critical executables, because the Windows
// shell (and FocusLock itself, which owns the recovery paths) must survive a
// hard lock even when it shows up in the observed/running-app list. Desktop's
// Boundaries page models "system" as a per-row boolean (observed-only apps with
// no tracked time today), not a category string, so the frog catalog mirrors
// that rule separately (see `systemKeys` in evaluateBlockedTargets).
export const FROG_NEVER_BLOCK_APP_IDS: ReadonlySet<string> = new Set([
  "explorer.exe",
  "dwm.exe",
  "winlogon.exe",
  "csrss.exe",
  "smss.exe",
  "wininit.exe",
  "services.exe",
  "lsass.exe",
  "taskhostw.exe",
  "sihost.exe",
  "ctfmon.exe",
  "startmenuexperiencehost.exe",
  "searchhost.exe",
  "shellexperiencehost.exe",
  // OS/UWP hosts: blocking one of these takes whole classes of windows with
  // it and cannot be undone from the app allowlist (its key is the host exe).
  "applicationframehost.exe",
  "runtimebroker.exe",
  "textinputhost.exe",
  "lockapp.exe",
  "logonui.exe",
  "shellhost.exe",
  "searchapp.exe",
  // Exact helper emitted by the bundled Void build.
  "focuslock.void.exe",
]);

// Browsers the Windows tracker recognizes (`windows_capture::is_supported_browser`),
// mirrored here. While the frog lock needs websites the final union must not
// contain a browser .exe: Rust matches the app target before the captured
// domain, so an app-level frog block would make `neededDomains` unreachable.
export const FROG_BROWSER_APP_IDS: ReadonlySet<string> = new Set([
  "chrome.exe",
  "msedge.exe",
  "brave.exe",
  "firefox.exe",
  "vivaldi.exe",
  "opera.exe",
  "opera_gx.exe",
  "arc.exe",
]);

function isFrogBlockableApp(rawKey: string, category?: string): boolean {
  const key = targetKeyFor("app", rawKey);
  if (!key) return false;
  if (FROG_NEVER_BLOCK_APP_IDS.has(key)) return false;
  if (key.includes("focuslock")) return false;
  return String(category || "").trim().toLowerCase() !== "system";
}

/** True when `domain` equals `parent` or is a subdomain of it — the same
 * parent-label walk Rust's `match_domain`/`domain_reason` apply. */
function domainBelongsTo(domain: string, parent: string): boolean {
  return domain === parent || domain.endsWith(`.${parent}`);
}

export function evaluateBlockedTargets({
  dashboard,
  groups,
  summary,
  usage,
  frog,
  permanentAppIds,
}: {
  dashboard: any;
  groups: TargetGroup[] | undefined;
  summary: UsageSummary | undefined;
  usage: NativeUsage[];
  frog?: FrogLockContext;
  // Device-local permanent blocks (Rust `permanent_targets`). At least as
  // authoritative as the frog lock: they are re-added after every removal pass
  // and stamped with the "permanent" reason, so the JS payload mirrors the
  // merge Rust applies to every `set_blocked_targets` call.
  permanentAppIds?: string[];
}): {
  targets: { appIds: string[]; domains: string[] };
  reasons: Record<string, string>;
  exceeded: string[];
} {
  // Base set: exactly what the previous dashboard-driven effect sent.
  const appIds = new Set<string>(
    (dashboard?.apps || [])
      .filter((item: AppItem) => item.isBlocked && item.category === "Windows")
      .map((item: AppItem) => item.packageName),
  );
  const domains = new Set<string>(
    (dashboard?.sites || [])
      .filter((item: SiteItem) => item.isBlocked)
      .map((item: SiteItem) => normalizeSiteKey(item.domain))
      .filter(Boolean),
  );
  const permanentWebsiteKeys = new Set<string>(
    (dashboard?.permanentBlocks || [])
      .filter((item: any) => item?.targetKind === "website")
      .map((item: any) => normalizeSiteKey(item.targetKey))
      .filter(Boolean),
  );

  const today = localDate();
  const localSeconds = localSecondsByTarget(usage, today);
  const localSecondsFor = (kind: string, rawKey: string) =>
    localSeconds.get(`${kind}:${targetKeyFor(kind, rawKey)}`) || 0;
  const exceeded: string[] = [];
  // Targets injected because a limit is exhausted; also the reasons-map source.
  const limitApps = new Set<string>();
  const limitDomains = new Set<string>();

  // 1. Groups: one shared cap over every member, summed across devices today.
  const groupSource: any[] = summary?.groups?.length
    ? summary.groups
    : groups || EMPTY_GROUPS;
  for (const group of groupSource) {
    const limitMinutes = Number(group?.dailyLimitMinutes) || 0;
    if (limitMinutes <= 0 || group?.limitEnabled === false) continue;
    const members: TargetGroupMember[] = group?.members || [];
    if (!members.length) continue;
    let local = 0;
    for (const member of members) {
      local += localSecondsFor(member.targetKind, member.targetKey);
    }
    const server = Number(group?.trackedSeconds) || 0;
    if (Math.max(local, server) < limitMinutes * 60) continue;
    for (const member of members) {
      const key = targetKeyFor(member.targetKind, member.targetKey);
      if (member.targetKind === "app") {
        appIds.add(key);
        limitApps.add(key);
      } else if (member.targetKind === "website") {
        domains.add(key);
        limitDomains.add(key);
      }
    }
    exceeded.push(String(group?.name || group?.groupId || "group"));
  }

  // 2. Legacy per-target `appLimits` rows authored on Android. Unsupported
  //    kinds ("category", schedules, ...) are skipped.
  const serverTargetSeconds = new Map<string, number>();
  for (const target of summary?.targets || []) {
    serverTargetSeconds.set(
      `${target.targetKind}:${targetKeyFor(target.targetKind, target.targetKey)}`,
      Number(target.trackedSeconds) || 0,
    );
  }
  for (const row of dashboard?.limits || []) {
    const kind = String(row?.targetKind || "");
    if (kind !== "app" && kind !== "website") continue;
    const limitMinutes = Number(row?.dailyLimitMinutes) || 0;
    if (limitMinutes <= 0) continue;
    const key = targetKeyFor(kind, row?.targetKey || "");
    if (!key) continue;
    const combined = Math.max(
      localSecondsFor(kind, key),
      serverTargetSeconds.get(`${kind}:${key}`) || 0,
    );
    if (combined < limitMinutes * 60) continue;
    if (kind === "app") {
      appIds.add(key);
      limitApps.add(key);
    } else {
      domains.add(key);
      limitDomains.add(key);
    }
    exceeded.push(String(row?.label || key));
  }

  // 3. Frog hard lock: block the whole Boundaries catalog (synced apps/sites,
  //    group members and observed/running apps) except the frog allowlist. Skip
  //    shell-critical/system entries, and let the allowlist win over base blocks
  //    and exhausted limits so the frog can actually be worked on.
  const frogApps = new Set<string>();
  const frogDomains = new Set<string>();
  const boundaryApps = new Set(appIds);
  const boundaryDomains = new Set(domains);
  if (frog?.locked) {
    const allowApps = new Set(
      (frog.neededAppIds || []).map((key) => targetKeyFor("app", key)).filter(Boolean),
    );
    const allowDomains = new Set(
      (frog.neededDomains || []).map((key) => targetKeyFor("website", key)).filter(Boolean),
    );

    const catalogApps = new Map<string, string>();
    // Keys that must never be frog-injected: the category:"System" rows (Android
    // sync) plus the same `system` signal the Boundaries page derives for
    // Windows (observed-only app with no tracked time today, App.tsx ~3100).
    // Tracked as a set so a later catalog/group merge can't overwrite it.
    const systemKeys = new Set<string>();
    const syncedAppKeys = new Set<string>();
    (dashboard?.apps || []).forEach((item: AppItem) => {
      const key = targetKeyFor("app", item.packageName);
      if (!key) return;
      syncedAppKeys.add(key);
      if (String(item.category || "").trim().toLowerCase() === "system") {
        systemKeys.add(key);
        return;
      }
      // First writer wins: never let a later merge downgrade a category.
      if (!catalogApps.has(key)) catalogApps.set(key, String(item.category || ""));
    });
    // Explicit group members are user-authored targets, so the observed-only
    // "system noise" rule must not reclassify them.
    const groupAppKeys = new Set<string>();
    for (const group of groupSource) {
      for (const member of (group?.members || []) as TargetGroupMember[]) {
        if (member.targetKind !== "app") continue;
        const key = targetKeyFor("app", member.targetKey);
        if (key) groupAppKeys.add(key);
      }
    }
    for (const entry of usage) {
      if (entry.browserDomain) continue;
      const key = targetKeyFor("app", entry.appId);
      if (!key) continue;
      if (
        !syncedAppKeys.has(key) &&
        !groupAppKeys.has(key) &&
        Math.round(localSecondsFor("app", key) / 60) === 0
      ) {
        systemKeys.add(key);
      }
      if (!catalogApps.has(key)) catalogApps.set(key, "Windows");
    }
    for (const key of groupAppKeys) {
      if (!catalogApps.has(key)) catalogApps.set(key, "");
    }
    for (const [key, category] of catalogApps) {
      if (systemKeys.has(key)) continue;
      if (!isFrogBlockableApp(key, category)) continue;
      if (allowApps.has(key)) continue;
      appIds.add(key);
      frogApps.add(key);
    }

    const catalogDomains = new Set<string>();
    (dashboard?.sites || []).forEach((site: SiteItem) => {
      const key = targetKeyFor("website", site.domain);
      if (key) catalogDomains.add(key);
    });
    for (const group of groupSource) {
      for (const member of (group?.members || []) as TargetGroupMember[]) {
        if (member.targetKind !== "website") continue;
        const key = targetKeyFor("website", member.targetKey);
        if (key) catalogDomains.add(key);
      }
    }
    for (const key of catalogDomains) {
      if ([...allowDomains].some((allowed) => domainBelongsTo(key, allowed))) continue;
      domains.add(key);
      frogDomains.add(key);
    }

    for (const value of [...appIds]) {
      if (!boundaryApps.has(value) && allowApps.has(targetKeyFor("app", value))) appIds.delete(value);
    }
    // Suffix-aware removal: Rust matches `m.youtube.com` against a blocked
    // `youtube.com`, so an allowlisted parent domain must also release its
    // catalogued subdomains (exact-only removal left that deadlocked).
    for (const value of [...domains]) {
      const key = targetKeyFor("website", value);
      for (const allow of allowDomains) {
        if (!boundaryDomains.has(value) && domainBelongsTo(key, allow)) {
          domains.delete(value);
          break;
        }
      }
    }

    // Browsers must stay reachable whenever the frog needs websites: Rust
    // matches the app target before the captured domain, so an app-level frog
    // block on chrome.exe/msedge.exe would keep `neededDomains` unreachable.
    // Domain rules (base blocks, limits and the allowlist removals above) still
    // govern browsing.
    if ((frog.neededDomains || []).length > 0) {
      for (const value of [...appIds]) {
        if (!boundaryApps.has(value) && FROG_BROWSER_APP_IDS.has(targetKeyFor("app", value))) {
          appIds.delete(value);
          frogApps.delete(value);
        }
      }
    }
  }

  // Account-owned website commitments survive boundary edits and Frog's
  // allowlist, just as native permanent app targets do.
  for (const key of permanentWebsiteKeys) domains.add(key);

  // Reasons for the final union: "permanent" for device-local permanent blocks
  // (re-added here so the frog allowlist can never remove one), "frog" for
  // lock-injected targets, "limit" for exhausted daily limits, "blocked"
  // otherwise. Keys mirror the target arrays.
  const permanentApps = new Set(
    (permanentAppIds || [])
      .map((key) => targetKeyFor("app", key))
      .filter(Boolean),
  );
  for (const key of permanentApps) appIds.add(key);
  const reasons: Record<string, string> = {};
  for (const key of appIds) {
    reasons[key] = permanentApps.has(key)
      ? "permanent"
      : frogApps.has(key) && !boundaryApps.has(key)
        ? "frog"
        : limitApps.has(key)
          ? "limit"
          : "blocked";
  }
  for (const key of domains) {
    reasons[key] = permanentWebsiteKeys.has(targetKeyFor("website", key))
      ? "permanent"
      : frogDomains.has(key) && !boundaryDomains.has(key)
        ? "frog"
        : limitDomains.has(key)
          ? "limit"
          : "blocked";
  }

  return { targets: { appIds: [...appIds], domains: [...domains] }, reasons, exceeded };
}

// Polling: the tracker samples every second, but the UI only needs to replace
// state when the payload actually changed. Each poll serializes the incoming
// snapshot/status once and skips setState on identical data, so idle periods
// (and the paused-tracker case where nothing changes) produce zero re-renders.
function snapshotSignature(next: NativeSnapshot): string {
  const current = next.current
    ? {
        appId: next.current.appId,
        appName: next.current.appName,
        windowTitle: next.current.windowTitle,
        browserDomain: next.current.browserDomain,
        idle: next.current.idle,
        blocked: next.current.blocked,
      }
    : null;
  return JSON.stringify({
    deviceId: next.device?.id,
    deviceName: next.device?.name,
    running: next.running,
    current,
    usage: next.usage,
    blockedTargets: next.blockedTargets,
    config: next.config,
  });
}

function useNativeTracking() {
  const [snapshot, setSnapshot] = useState<NativeSnapshot | null>(null);
  const [status, setStatus] = useState<NativeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const snapshotJsonRef = useRef<string | null>(null);
  const statusJsonRef = useRef<string | null>(null);

  const applySnapshot = useCallback((next: NativeSnapshot) => {
    const nextJson = snapshotSignature(next);
    if (nextJson === snapshotJsonRef.current) return;
    snapshotJsonRef.current = nextJson;
    setSnapshot(next);
  }, []);

  const applyStatus = useCallback((next: NativeStatus) => {
    const nextJson = JSON.stringify(next);
    if (nextJson === statusJsonRef.current) return;
    statusJsonRef.current = nextJson;
    setStatus(next);
  }, []);

  // Full refresh (snapshot + status). `force` drops the change-detection
  // memo so callers like "Sync Now" always get a fresh state object.
  const refresh = useCallback(
    async (force = false) => {
      if (!tauriAvailable()) {
        setError("Open the installed Windows app to start native tracking.");
        return;
      }
      try {
        const [nextSnapshot, nextStatus] = await Promise.all([
          invoke<NativeSnapshot>("get_tracking_snapshot"),
          invoke<NativeStatus>("get_tracker_status"),
        ]);
        if (force) {
          snapshotJsonRef.current = null;
          statusJsonRef.current = null;
        }
        applySnapshot(nextSnapshot);
        applyStatus(nextStatus);
        setError(null);
      } catch (e) {
        setError(`Tracker unavailable: ${String(e)}`);
      }
    },
    [applySnapshot, applyStatus],
  );

  useEffect(() => {
    refresh();
    // get_tracker_status is a couple of mutex reads on the Rust side, so it
    // keeps the tighter 3s cadence; the snapshot (full sorted usage) polls
    // at 5s.
    const snapshotId = window.setInterval(() => {
      if (!tauriAvailable()) return;
      invoke<NativeSnapshot>("get_tracking_snapshot")
        .then(applySnapshot)
        .then(() => setError(null))
        .catch((e) => setError(`Tracker unavailable: ${String(e)}`));
    }, 5000);
    const statusId = window.setInterval(() => {
      if (!tauriAvailable()) return;
      invoke<NativeStatus>("get_tracker_status")
        .then(applyStatus)
        .catch((e) => setError(`Tracker unavailable: ${String(e)}`));
    }, 3000);
    return () => {
      window.clearInterval(snapshotId);
      window.clearInterval(statusId);
    };
  }, [refresh, applySnapshot, applyStatus]);
  return { snapshot, status, error, refresh };
}

export default function App() {
  // The native provider owns browser/PKCE auth and attaches the token directly
  // to Convex. Its plain ConvexProvider has no browser auth-helper context.
  if (tauriAvailable()) return <NativeApp />;
  return (
    <>
      <AuthLoading>
        <AppLoading />
      </AuthLoading>
      <Unauthenticated>
        <SignInPage />
      </Unauthenticated>
      <Authenticated>
        <AccountApp />
      </Authenticated>
    </>
  );
}

function NativeApp() {
  const auth = useFocusAuth();
  if (auth.loading) return <AppLoading />;
  return auth.user ? <AccountApp /> : <SignInPage />;
}

function AccountApp() {
  const auth = useFocusAuth();
  return <DesktopApp key={auth.user?.id || "signed-out"} />;
}

function AppLoading() {
  return (
    <main className="app-loading" aria-live="polite">
      <span className="brand-mark">
        <Icon name="lock" size={22} />
      </span>
      <p>Connecting FocusLock…</p>
    </main>
  );
}

function SignInPage() {
  const auth = useFocusAuth();
  const native = tauriAvailable();
  const [opening, setOpening] = useState(false);
  async function openBrowser() {
    setOpening(true);
    try {
      await auth.signInInBrowser();
    } finally {
      setOpening(false);
    }
  }
  return (
    <main className="auth-page">
      <section className="auth-intro">
        <div className="brand-mark">
          <Icon name="lock" size={22} />
        </div>
        <p className="eyebrow">FocusLock for Windows</p>
        <h1>Your time, on every device.</h1>
        <p>
          Sign in with the same account as Android. Your balance, boundaries,
          work history and tracked device usage stay together.
        </p>
        <div className="auth-points">
          <span>
            <Icon name="monitor" /> Windows app tracking
          </span>
          <span>
            <Icon name="globe" /> Website tracking
          </span>
          <span>
            <Icon name="sync" /> Account sync
          </span>
        </div>
      </section>
      <section className="auth-panel" aria-label="Sign in">
        {native ? (
          <div className="browser-auth">
            <Icon name="user" size={28} />
            <h2>Continue in your browser</h2>
            <p>
              FocusLock opens your default browser to sign in with your existing
              account.
            </p>
            <button
              className="primary-button"
              onClick={openBrowser}
              disabled={opening}
            >
              {opening ? "Opening browser…" : "Sign in in browser"}
            </button>
            {auth.error && <p className="inline-error">{auth.error}</p>}
          </div>
        ) : (
          <SignIn
            routing="hash"
            signUpUrl="#/sign-up"
            appearance={{
              variables: {
                colorPrimary: "var(--fl-primary)",
                colorText: "var(--fl-on-surface)",
                colorTextSecondary: "var(--fl-on-surface-variant)",
                colorBackground: "var(--fl-surface)",
                colorInputBackground: "var(--fl-surface-container-lowest)",
                colorInputText: "var(--fl-on-surface)",
              },
              elements: {
                card: "clerk-card",
                headerTitle: "clerk-heading",
                headerSubtitle: "clerk-subtitle",
                formFieldLabel: "clerk-label",
                formFieldInput: "clerk-input",
                formButtonPrimary: "clerk-primary",
                socialButtonsBlockButton: "clerk-social",
                footerActionLink: "clerk-link",
              },
            }}
          />
        )}
      </section>
    </main>
  );
}

type FocusTimerSnapshot = {
  minutes: number;
  left: number;
  running: boolean;
  saved: boolean;
};

const focusTimerStore = (() => {
  let state: FocusTimerSnapshot = { minutes: 25, left: 25 * 60, running: false, saved: false };
  let endAt: number | null = null;
  let tickId: number | null = null;
  let frogTickId: number | null = null;
  let frogPendingSeconds = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const flushFrogPending = () => {
    if (frogPendingSeconds > 0) {
      addTrackedSeconds(frogPendingSeconds);
      frogPendingSeconds = 0;
    }
  };
  const stopIntervals = () => {
    if (tickId !== null) {
      window.clearInterval(tickId);
      tickId = null;
    }
    if (frogTickId !== null) {
      window.clearInterval(frogTickId);
      frogTickId = null;
    }
    flushFrogPending();
  };
  const startIntervals = () => {
    if (tickId === null) {
      tickId = window.setInterval(() => {
        if (endAt === null) return;
        const next = Math.max(0, Math.ceil((endAt - Date.now()) / 1000));
        if (next !== state.left) {
          state = next === 0
            ? { ...state, left: 0, running: false }
            : { ...state, left: next };
          if (next === 0) {
            endAt = null;
            stopIntervals();
          }
          notify();
        }
      }, 250);
    }
    if (frogTickId === null) {
      frogTickId = window.setInterval(() => {
        frogPendingSeconds += 1;
        if (frogPendingSeconds >= 5) {
          addTrackedSeconds(frogPendingSeconds);
          frogPendingSeconds = 0;
        }
      }, 1000);
    }
  };
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setMinutes: (m: number) => {
      if (state.running) return;
      endAt = null;
      state = { minutes: m, left: m * 60, running: false, saved: false };
      notify();
    },
    toggle: () => {
      if (state.running) {
        const remaining = endAt !== null
          ? Math.max(0, Math.ceil((endAt - Date.now()) / 1000))
          : state.left;
        endAt = null;
        stopIntervals();
        state = { ...state, left: remaining, running: false };
        notify();
        return;
      }
      window.dispatchEvent(
        new CustomEvent("focuslock:exclusive-timer", { detail: { owner: "focus" } }),
      );
      const startingSeconds = state.left === 0 ? state.minutes * 60 : state.left;
      endAt = Date.now() + startingSeconds * 1000;
      state = {
        ...state,
        left: startingSeconds,
        running: true,
        saved: state.left === 0 ? false : state.saved,
      };
      startIntervals();
      notify();
    },
    pauseFromExternal: () => {
      if (!state.running) return;
      const remaining = endAt !== null
        ? Math.max(0, Math.ceil((endAt - Date.now()) / 1000))
        : state.left;
      endAt = null;
      stopIntervals();
      state = { ...state, left: remaining, running: false };
      notify();
    },
    reset: () => {
      endAt = null;
      stopIntervals();
      state = { ...state, running: false, left: state.minutes * 60, saved: false };
      notify();
    },
    markSaved: () => {
      if (state.saved) return;
      state = { ...state, saved: true };
      notify();
    },
  };
})();

function useFocusTimerSnapshot() {
  return useSyncExternalStore(
    focusTimerStore.subscribe,
    focusTimerStore.getSnapshot,
    focusTimerStore.getSnapshot,
  );
}

// Isolated timer completion + exclusive-timer bridge so DesktopApp never
// re-renders on 1Hz countdown ticks.
function FocusTimerController({ workRatio }: { workRatio: number }) {
  const recordTimerWork = useDurableMutation(api.focus.recordWork);
  const { left, saved, minutes } = useFocusTimerSnapshot();
  const ratioRef = useRef(workRatio);
  ratioRef.current = workRatio;

  useEffect(() => {
    const onExclusiveTimer = (event: Event) => {
      const owner = (event as CustomEvent<{ owner?: string }>).detail?.owner;
      if (owner !== "focus") focusTimerStore.pauseFromExternal();
    };
    window.addEventListener("focuslock:exclusive-timer", onExclusiveTimer);
    return () => window.removeEventListener("focuslock:exclusive-timer", onExclusiveTimer);
  }, []);

  useEffect(() => {
    if (left !== 0 || saved) return;
    focusTimerStore.markSaved();
    const ratio = Math.max(1, ratioRef.current || 4);
    const earned = Math.floor(minutes / ratio);
    const now = Date.now();
    recordTimerWork({
      recordId: `windows_${now}`,
      title: "Desktop focus",
      durationMinutes: minutes,
      timestamp: now,
      source: "DESKTOP_TIMER",
      earnedMinutesCredited: earned,
      date: localDate(now),
      tasksCompleted: 0,
    }).catch((err) => console.warn("[focuslock] focus timer saved for retry", err));
  }, [left, saved, minutes, recordTimerWork]);

  return null;
}

function DesktopApp() {
  const auth = useFocusAuth();
  useMutationReplay();
  const [tab, setTab] = useState<Tab>("focus");
  const [settingsSectionRequest, setSettingsSectionRequest] = useState<
    "overview" | "connections" | "routine" | "protection" | "preferences" | null
  >(null);
  const [accountReturnToSettings, setAccountReturnToSettings] = useState(false);
  const { snapshot, status, error: trackerError, refresh } = useNativeTracking();
  const configuration: any = useQuery(syncApi.getConfiguration, EMPTY_ARGS);
  const nuke: any = useQuery(api.nuke.getNuke, EMPTY_ARGS);
  const nativeState: any = useQuery(syncApi.getState, EMPTY_ARGS);
  const history: any = useQuery(
    syncApi.getHistory,
    tab === "focus" || tab === "settings" ? EMPTY_ARGS : "skip",
  );
  // Keep the large configuration subscription separate from frequently changing
  // credit state. History stays active on Focus & Settings for deduping TickTick sync.
  const dashboard: any = useMemo(() => configuration && nativeState !== undefined ? {
    ...configuration,
    state: nativeState?.state ?? null,
    records: history?.records ?? [],
    sessions: history?.sessions ?? [],
  } : undefined, [configuration, nativeState, history]);
  const boundaryDashboard: any = useMemo(
    () => (configuration && nativeState !== undefined ? configuration : undefined),
    [configuration, nativeState !== undefined],
  );
  const stableNativeUsageRef = useRef<{ sig: string; value: NativeUsage[] }>({
    sig: "",
    value: EMPTY_USAGE,
  });
  const stableNativeUsage = useMemo(() => {
    const raw = snapshot?.usage;
    if (!raw?.length) return EMPTY_USAGE;
    const sig = JSON.stringify(raw);
    if (sig === stableNativeUsageRef.current.sig) {
      return stableNativeUsageRef.current.value;
    }
    stableNativeUsageRef.current = { sig, value: raw };
    return raw;
  }, [snapshot]);
  // Device-local permanent blocks (Rust `permanent_targets`). Root state so the
  // Permalock page and the Boundaries page render the same enforcement truth:
  // Rust unions this list back into every set_blocked_targets payload, so the
  // UI must never present a permanent app as removable.
  const [permanentTargets, setPermanentTargets] = useState<string[]>([]);
  const deviceId = snapshot?.device.id || getStoredDeviceId();
  const refreshPermanentTargets = useCallback(async () => {
    if (!tauriAvailable()) return;
    try {
      const ids = await invoke<string[]>("get_permanent_targets");
      setPermanentTargets(Array.isArray(ids) ? ids : []);
    } catch {
      // Tracker unavailable (web preview); enforcement still lives in Rust.
    }
  }, []);
  useEffect(() => {
    void refreshPermanentTargets();
  }, [refreshPermanentTargets]);
  // Focus-page range selector. Lives here (above useQuery) so the query args can
  // depend on it; memoized so a re-render never resubscribes the query.
  const [usageRange, setUsageRange] = useState<UsageRange>("today");
  // Day key that rolls over at midnight without depending on unrelated renders
  // (a memoized `localDate()` would otherwise freeze yesterday's date).
  const [todayKey, setTodayKey] = useState(() => localDate());
  useEffect(() => {
    const id = window.setInterval(() => {
      setTodayKey((current) => {
        const next = localDate();
        return next === current ? current : next;
      });
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);
  const usageArgs = useMemo(() => {
    if (usageRange === "all") return {};
    if (usageRange === "today")
      return { fromDate: todayKey, toDate: todayKey };
    return {
      // 7d = today + the 6 previous days, 30d = today + the 29 previous days.
      fromDate: localDateOffset(usageRange === "7d" ? 6 : 29),
      toDate: todayKey,
    };
  }, [usageRange, todayKey]);
  const usage: any = useQuery(syncApi.getUsageSummary, tab === "focus" ? usageArgs : "skip");
  // Enforcement must NOT follow the range selector: limits are daily, so this
  // stays today-scoped (Convex dedupes it with the "today" range above).
  const todayUsageArgs = useMemo(
    () => ({ fromDate: todayKey, toDate: todayKey }),
    [todayKey],
  );
  const todayUsage: UsageSummary | undefined = useQuery(
    syncApi.getUsageSummary,
    todayUsageArgs,
  ) as any;
  const groups: TargetGroup[] | undefined = useQuery(
    syncApi.listGroups,
    EMPTY_ARGS,
  ) as any;
  // All-time, all-device target enumeration for the group picker. This is the
  // only source that can surface a target tracked solely on another device
  // (phone package or extension domain). Tolerates undefined on older
  // deployments / while signed out — the picker falls back to local sources.
  const knownTargets: KnownTarget[] | undefined = useQuery(
    syncApi.listKnownTargets,
    tab === "focus" || tab === "boundaries" ? EMPTY_ARGS : "skip",
  ) as any;
  const devices: any[] | undefined = useQuery(
    syncApi.listDevices,
    tab === "focus" || tab === "account" ? EMPTY_ARGS : "skip",
  );
  const accountKey = auth.user?.id || null;
  const uninstallGuardError = useStrictUninstallGuard(accountKey, configuration?.prefs);
  const [localTime, setLocalTime] = useState<{ account: string; device: string; buckets: UsageBucket[] } | null>(null);
  useEffect(() => {
    if (!accountKey || !deviceId || !snapshot) { setLocalTime(null); return; }
    try {
      const buckets = accountUsage(accountKey, deviceId, snapshot.usage.map(entry => ({
        date: entry.date, ...usageTargetFor(entry), targetLabel: entry.browserDomain || entry.appName,
        trackedSeconds: entry.activeSeconds, updatedAt: Date.now(),
      })));
      setLocalTime({ account: accountKey, device: deviceId, buckets });
    } catch { setLocalTime(null); }
  }, [accountKey, deviceId, snapshot]);
  const permanentTargetsSignature = useMemo(
    () => [...new Set(permanentTargets.map((target) => targetKeyFor("app", target)).filter(Boolean))]
      .sort()
      .join("\n"),
    [permanentTargets],
  );
  const onPermanentTargetsAdded = useCallback((targets: string[]) => {
    if (!deviceId || !targets.length) return;
    const normalized = targets.map((target) => targetKeyFor("app", target)).filter(Boolean);
    if (accountKey) claimPermanentTargets(window.localStorage, deviceId, normalized, accountKey);
    else discoverPermanentTargets(window.localStorage, deviceId, normalized);
  }, [accountKey, deviceId]);
  // Keep provenance for native targets that existed before account sync. They
  // can be adopted by the first verified account, while targets already claimed
  // by another account remain local and are never copied across account edges.
  useEffect(() => {
    if (deviceId && permanentTargets.length) {
      discoverPermanentTargets(window.localStorage, deviceId, permanentTargets.map((target) => targetKeyFor("app", target)));
    }
  }, [deviceId, permanentTargets]);
  // Account permanence is append-only. Restore this account's Windows targets
  // into Rust, then upload native targets only when their persisted provenance
  // is unclaimed or already includes this account. The token subject is checked
  // by accountClient before any mutation, and failed writes retry on reconnect.
  useEffect(() => {
    const cloudTargets = configuration?.permanentBlocks;
    const accountKeyAtStart = accountKey;
    const deviceKey = deviceId;
    if (!tauriAvailable() || !accountKeyAtStart || !deviceKey || !Array.isArray(cloudTargets)) return;
    let cancelled = false;
    let busy = false;
    let retryNeeded = true;
    const syncPermanentTargets = async () => {
      if (cancelled || busy) return;
      busy = true;
      try {
        const token = await auth.getSyncToken();
        if (!token || cancelled) return;
        const client = accountClient(accountKeyAtStart, token);
        const windowsTargets: string[] = [...new Set<string>(cloudTargets
          .filter((target: any) => target?.targetKind === "windows")
          .map((target: any) => targetKeyFor("app", target.targetKey))
          .filter((target: string) => Boolean(target)))];
        if (windowsTargets.length) {
          if (!claimPermanentTargets(window.localStorage, deviceKey, windowsTargets, accountKeyAtStart)) {
            throw new Error("Could not save permanent-target account ownership locally");
          }
          if (cancelled) return;
          await invoke("add_permanent_targets", { appIds: windowsTargets });
          if (cancelled) return;
          await refreshPermanentTargets();
        }

        const localTargets = await invoke<string[]>("get_permanent_targets");
        if (cancelled) return;
        const normalizedLocal: string[] = [...new Set<string>((Array.isArray(localTargets) ? localTargets : [])
          .map((target) => targetKeyFor("app", target))
          .filter((target) => Boolean(target)))];
        const discoveredOwnership = discoverPermanentTargets(window.localStorage, deviceKey, normalizedLocal);
        if (!discoveredOwnership) throw new Error("Could not read permanent-target account ownership locally");
        const unclaimed = discoveredOwnership.unclaimedTargets.filter((target) => normalizedLocal.includes(target));
        const ownership = unclaimed.length
          ? claimPermanentTargets(window.localStorage, deviceKey, unclaimed, accountKeyAtStart)
          : discoveredOwnership;
        if (!ownership) throw new Error("Could not claim existing permanent targets locally");
        const uploadable = permanentTargetsOwnedByAccount(ownership, normalizedLocal, accountKeyAtStart);
        for (let offset = 0; offset < uploadable.length; offset += 500) {
          if (cancelled) return;
          await client.mutation(api.focus.addPermanentBlocks, {
            targets: uploadable.slice(offset, offset + 500).map((target) => ({
              targetKind: "windows",
              targetKey: target,
              targetLabel: target,
            })),
          });
        }
        retryNeeded = false;
      } catch (error) {
        if (!cancelled) {
          retryNeeded = true;
          console.warn("[focuslock] permanent targets remain pending account sync", error);
        }
      } finally {
        busy = false;
      }
    };
    void syncPermanentTargets();
    const retryId = window.setInterval(() => {
      if (retryNeeded) void syncPermanentTargets();
    }, 30_000);
    const onOnline = () => { void syncPermanentTargets(); };
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      window.clearInterval(retryId);
      window.removeEventListener("online", onOnline);
    };
  }, [accountKey, auth.getSyncToken, configuration?.permanentBlocks, deviceId, permanentTargetsSignature, refreshPermanentTargets]);
  const { workRatio, taskBonus, setWorkRatio, setTaskBonus } =
    useSyncedPrefs(dashboard, accountKey);
  // "Eat the frog" is device-local (localStorage, like Android's DataStore).
  // This instance drives the hard-lock union and Settings; FrogCard owns its own
  // instance, so both re-read through the store's notifications.
  const frog = useFrogState(
    snapshot?.current?.idle ?? true,
    typeof snapshot?.current?.idleMillis === "number"
      ? snapshot.current.capturedAtMs - snapshot.current.idleMillis
      : undefined,
  );
  const frogBoundaryApps = useMemo(() => [...new Set([
    ...(dashboard?.apps || []).filter((app: AppItem) => app.isBlocked).map((app: AppItem) => app.packageName.toLowerCase()),
    ...permanentTargets.map((id: string) => id.toLowerCase()),
    ...(groups || []).flatMap((group: TargetGroup) => group.members.filter((member) => member.targetKind === "app").map((member) => member.targetKey.toLowerCase())),
    ...(dashboard?.limits || []).filter((limit: any) => limit.targetKind === "app").map((limit: any) => String(limit.targetKey).toLowerCase()),
  ])], [dashboard, groups, permanentTargets]);
  const frogBoundaryDomains = useMemo(() => [...new Set<string>([
    ...(dashboard?.sites || []).filter((site: SiteItem) => site.isBlocked).map((site: SiteItem) => normalizeSiteKey(site.domain)),
    ...(dashboard?.permanentBlocks || []).filter((target: any) => target.targetKind === "website").map((target: any) => normalizeSiteKey(target.targetKey)),
    ...(groups || []).flatMap((group: TargetGroup) => group.members.filter((member) => member.targetKind === "website").map((member) => normalizeSiteKey(member.targetKey))),
    ...(dashboard?.limits || []).filter((limit: any) => limit.targetKind === "website").map((limit: any) => normalizeSiteKey(limit.targetKey)),
  ])], [dashboard, groups]);
  const nativeFrog = useNativeFrogPolicy(frog.state, frogBoundaryApps, frogBoundaryDomains);
  const launcherFrog = { ...frog.state,
    essentialAppIds: frog.state.essentialAppIds.filter((id) => !frogBoundaryApps.includes(id.toLowerCase())),
    essentialDomains: frog.state.essentialDomains.filter((host) => !frogBoundaryDomains.some((blocked) => domainBelongsTo(host, blocked) || domainBelongsTo(blocked, host))),
  };
  const [frogSetupOpen, setFrogSetupOpen] = useState(false);
  const [frogSetupPending, setFrogSetupPending] = useState(false);
  const [frogSetupError, setFrogSetupError] = useState<string | null>(null);
  useEffect(() => {
    const setup = () => { setFrogSetupError(null); setFrogSetupOpen(true); };
    window.addEventListener("focuslock:frog-setup", setup);
    return () => window.removeEventListener("focuslock:frog-setup", setup);
  }, []);
  const saveFrogSetup = async (appIds: string[], domains: string[]) => {
    setFrogSetupPending(true);
    setFrogSetupError(null);
    try {
      if (!tauriAvailable()) throw new Error("Enable Eat the Frog in the installed Windows app.");
      if (appIds.some((id) => frogBoundaryApps.includes(id.toLowerCase())) || domains.some((host) => frogBoundaryDomains.some((blocked) => domainBelongsTo(host, blocked) || domainBelongsTo(blocked, host)))) {
        throw new Error("Boundary apps and websites cannot be essential. Review your selection.");
      }
      await configureDesktopFrog(true, appIds, domains);
      setFrogSetupOpen(false);
    } catch (reason) { setFrogSetupError(String(reason)); }
    finally { setFrogSetupPending(false); }
  };
  const signOutStrictActive = useStrictActive(Boolean(configuration?.prefs?.strictMode), configuration?.prefs?.strictEndsAt);
  const signOutPolicy = useMemo(
    () => {
      const policy = signOutProtectionPolicy(configuration, groups, Boolean(frog.state.locked));
      return policy && nuke !== undefined ? { ...policy, restricted: policy.restricted || Boolean(nuke?.isActive) } : null;
    },
    [configuration, groups, frog.state.locked, signOutStrictActive, nuke],
  );
  const signOutPolicyJson = JSON.stringify(signOutPolicy);
  const [savedSignOutPolicy, setSavedSignOutPolicy] = useState("");
  const [signOutPolicyError, setSignOutPolicyError] = useState<string | null>(null);
  useEffect(() => {
    if (!tauriAvailable()) return;
    setSavedSignOutPolicy("");
    if (!accountKey || !signOutPolicy) return;
    let cancelled = false;
    setSignOutPolicyError(null);
    invoke("sync_account_protection", { accountId: accountKey, ...signOutPolicy })
      .then(() => { if (!cancelled) setSavedSignOutPolicy(signOutPolicyJson); })
      .catch((reason) => { if (!cancelled) setSignOutPolicyError(String(reason)); });
    return () => { cancelled = true; };
  }, [accountKey, signOutPolicyJson]);
  const signOutBlockedReason = !signOutPolicy
    ? "Checking your restrictions before sign-out…"
    : signOutPolicy.restricted || signOutPolicy.strictUntilMs !== null || permanentTargets.length > 0
      ? "Sign-out is unavailable while boundaries, Strict Mode, or Nuke are active. Remove editable boundaries or finish your commitment first."
      : signOutPolicyError
        ? `Could not verify sign-out protection: ${signOutPolicyError}`
        : tauriAvailable() && savedSignOutPolicy !== signOutPolicyJson
          ? "Saving sign-out protection…"
          : null;
  const frogLock = useMemo(
    () => ({
      locked: DESKTOP_FROG_ENABLED && frog.state.locked,
      neededAppIds: DESKTOP_FROG_ENABLED ? frog.state.essentialAppIds : [],
      neededDomains: DESKTOP_FROG_ENABLED ? frog.state.essentialDomains : [],
    }),
    [frog.state.locked, frog.state.essentialAppIds, frog.state.essentialDomains],
  );
  const lastHeartbeatRef = useRef(0);
  const lastUsageUploadRef = useRef(0);
  const usageJsonRef = useRef<string | null>(null);
  const uploadOwnerRef = useRef("");
  const uploadInFlightRef = useRef(false);
  // Refs mirror the latest props for the heartbeat interval below (and avoid
  // re-subscribing the effect on every tracker sample).
  const snapshotRef = useRef<NativeSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const trackerErrorRef = useRef<string | null>(trackerError);
  trackerErrorRef.current = trackerError;
  const [lastSyncAt, setLastSyncAt] = useState(0);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncWarning, setSyncWarning] = useState<string | null>(null);
  const pushRef = useRef<((force?: boolean) => Promise<void>) | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [boundariesLock, setBoundariesLock] = useLocalFlag(
    "focuslock.boundariesLock",
  );

  // TickTick sync state: synced with Convex ticktick.ts and Rust reqwest client.
  const ticktickCloud: any = useQuery(
    syncApi.getTickTickConnection,
    accountKey ? EMPTY_ARGS : "skip",
  );
  const saveTickTickConnectionMut = useMutation(syncApi.saveTickTickConnection);
  const recordTickTickWork = useDurableMutation(syncApi.recordWork);
  const [ticktickLocal, setTicktickLocal] = useState(() =>
    loadLocalTickTickState(accountKey),
  );
  const [ticktickOAuthConfig, setTicktickOAuthConfig] = useState<TickTickOAuthConfig>(() =>
    loadTickTickOAuthConfig(accountKey),
  );
  const [ticktickSnapshot, setTicktickSnapshot] = useState<TickTickTasksSnapshot | null>(() =>
    loadCachedTickTickSnapshot(accountKey, todayKey),
  );
  const [ticktickSyncing, setTicktickSyncing] = useState(false);
  const [ticktickError, setTicktickError] = useState<string | null>(null);
  const [ticktickNeedsReauth, setTicktickNeedsReauth] = useState(false);
  const [ticktickLastSyncedAt, setTicktickLastSyncedAt] = useState<number>(0);
  const [ticktickStatusMessage, setTicktickStatusMessage] = useState<string | null>(null);
  const ticktickInFlightRef = useRef<Promise<void> | null>(null);
  const ticktickCloudRef = useRef(ticktickCloud);
  ticktickCloudRef.current = ticktickCloud;
  const ticktickOAuthRef = useRef(ticktickOAuthConfig);
  ticktickOAuthRef.current = ticktickOAuthConfig;
  const ticktickRecordsRef = useRef<any[]>(dashboard?.records || []);
  ticktickRecordsRef.current = dashboard?.records || [];

  const getTickTickConnectionFresh = useCallback(async () => {
    if (!accountKey) return { revision: 0, connection: null };
    const token = await auth.getSyncToken();
    if (!token) throw new Error("Sign in again to sync TickTick.");
    return accountClient(accountKey, token).query(syncApi.getTickTickConnection, {});
  }, [accountKey, auth.getSyncToken]);

  const workRatioRef = useRef(workRatio);
  workRatioRef.current = workRatio;

  const syncTickTickNow = useCallback(
    async (reason: "auto" | "manual" = "manual") => {
      if (!accountKey) return;
      if (ticktickInFlightRef.current) return ticktickInFlightRef.current;
      const job = (async () => {
        setTicktickSyncing(true);
        if (reason === "manual") {
          setTicktickError(null);
          setTicktickStatusMessage(null);
        }
        try {
          const existingIds = new Set<string>(
            (ticktickRecordsRef.current || [])
              .map((r: any) => String(r?.recordId || ""))
              .filter(Boolean),
          );
          const outcome = await runTickTickSync({
            accountId: accountKey,
            cloudState: ticktickCloudRef.current,
            workRatio: Math.max(1, workRatioRef.current || 4),
            existingRecordIds: existingIds,
            tauriReady: tauriAvailable(),
            oauthConfig: ticktickOAuthRef.current,
            saveConnection: (saveArgs) => saveTickTickConnectionMut(saveArgs),
            getConnection: getTickTickConnectionFresh,
            recordWork: (creditArgs) => recordTickTickWork(creditArgs),
          });
          setTicktickLocal((prev) => {
            const next = loadLocalTickTickState(accountKey);
            return localTickTickStatesEqual(prev, next) ? prev : next;
          });
          setTicktickNeedsReauth(outcome.needsReauth);
          setTicktickError(outcome.error);
          if (outcome.snapshot) {
            setTicktickSnapshot(outcome.snapshot);
          }
          if (outcome.ok) {
            setTicktickLastSyncedAt(Date.now());
            if (outcome.sessionsCredited > 0) {
              setTicktickStatusMessage(
                `Synced ${outcome.sessionsCredited} focus session${outcome.sessionsCredited === 1 ? "" : "s"} (+${outcome.earnedMinutesCredited}m break credit).`,
              );
            } else if (reason === "manual" && outcome.updatedConnection) {
              setTicktickStatusMessage(
                outcome.snapshot
                  ? `Synced ${outcome.snapshot.projectsCount} projects · ${outcome.snapshot.completedTodayCount} completed today.`
                  : "TickTick account synced.",
              );
            }
          }
        } catch (err) {
          setTicktickError(err instanceof Error ? err.message : String(err));
        } finally {
          setTicktickSyncing(false);
          ticktickInFlightRef.current = null;
        }
      })();
      ticktickInFlightRef.current = job;
      return job;
    },
    [
      accountKey,
      getTickTickConnectionFresh,
      recordTickTickWork,
      saveTickTickConnectionMut,
    ],
  );

  const ticktickCloudSig = ticktickCloud
    ? `${ticktickCloud.revision ?? 0}:${ticktickCloud.connection?.accessToken ?? ""}:${ticktickCloud.connection?.refreshToken ?? ""}:${ticktickCloud.connection?.expiresAt ?? ""}:${ticktickCloud.connection?.userName ?? ""}`
    : "";
  const lastAutoSyncedTokenRef = useRef<string | null>(null);

  useEffect(() => {
    if (!accountKey || ticktickCloud === undefined) return;
    const currentLocal = loadLocalTickTickState(accountKey);
    const { nextLocal } = reconcileCloudAndLocalConnection(currentLocal, ticktickCloud);
    saveLocalTickTickState(accountKey, nextLocal);
    setTicktickLocal((prev) => (localTickTickStatesEqual(prev, nextLocal) ? prev : nextLocal));
    if (!nextLocal.connection) {
      lastAutoSyncedTokenRef.current = null;
      setTicktickSnapshot((prev) => (prev === null ? prev : null));
      setTicktickNeedsReauth(false);
      setTicktickError(null);
      return;
    }
    const tokenKey = `${accountKey}:${nextLocal.connection.accessToken}`;
    if (lastAutoSyncedTokenRef.current !== tokenKey) {
      lastAutoSyncedTokenRef.current = tokenKey;
      void syncTickTickNow("auto");
    }
  }, [accountKey, ticktickCloudSig, syncTickTickNow]);

  useEffect(() => {
    if (!accountKey || !ticktickLocal.connection || !tauriAvailable()) return;
    const intervalId = window.setInterval(() => {
      void syncTickTickNow("auto");
    }, 5 * 60_000);
    const onFocus = () => {
      if (Date.now() - ticktickLastSyncedAt > 60_000) {
        void syncTickTickNow("auto");
      }
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", onFocus);
    };
  }, [accountKey, ticktickLocal.connection, ticktickLastSyncedAt, syncTickTickNow]);

  const applyNewTickTickConnection = useCallback(
    async (connection: TickTickConnection) => {
      if (!accountKey) throw new Error("Sign in to your FocusLock account first.");
      const baseRevision =
        ticktickCloudRef.current?.revision ?? ticktickLocal.lastCloudRevision ?? 0;
      saveLocalTickTickState(accountKey, {
        connection,
        lastCloudRevision: baseRevision,
        pendingUpload: true,
        pendingDisconnect: false,
      });
      setTicktickLocal(loadLocalTickTickState(accountKey));
      setTicktickNeedsReauth(false);
      setTicktickError(null);
      await pushTickTickConnectionToCloud({
        accountId: accountKey,
        connection,
        expectedRevision: baseRevision,
        saveConnection: (saveArgs) => saveTickTickConnectionMut(saveArgs),
        getConnection: getTickTickConnectionFresh,
      });
      setTicktickLocal(loadLocalTickTickState(accountKey));
      await syncTickTickNow("manual");
    },
    [
      accountKey,
      getTickTickConnectionFresh,
      saveTickTickConnectionMut,
      syncTickTickNow,
      ticktickLocal.lastCloudRevision,
    ],
  );

  const connectTickTickToken = useCallback(
    async (rawToken: string) => {
      const trimmed = rawToken.trim();
      if (!trimmed) throw new Error("Enter your TickTick API token first.");
      const verified = tauriAvailable()
        ? await verifyTickTickPersonalToken(trimmed)
        : { valid: true, userName: "TickTick Personal Token" };
      await applyNewTickTickConnection({
        accessToken: trimmed,
        userName: verified.userName,
      });
    },
    [applyNewTickTickConnection],
  );

  const disconnectTickTick = useCallback(async () => {
    if (!accountKey) return;
    const baseRevision =
      ticktickCloudRef.current?.revision ?? ticktickLocal.lastCloudRevision ?? 0;
    saveLocalTickTickState(accountKey, {
      connection: null,
      lastCloudRevision: baseRevision,
      pendingUpload: false,
      pendingDisconnect: true,
    });
    setTicktickLocal(loadLocalTickTickState(accountKey));
    setTicktickSnapshot(null);
    setTicktickNeedsReauth(false);
    setTicktickError(null);
    setTicktickStatusMessage("Disconnected TickTick from FocusLock.");
    await pushTickTickConnectionToCloud({
      accountId: accountKey,
      connection: null,
      expectedRevision: baseRevision,
      saveConnection: (saveArgs) => saveTickTickConnectionMut(saveArgs),
      getConnection: getTickTickConnectionFresh,
    });
    setTicktickLocal(loadLocalTickTickState(accountKey));
  }, [
    accountKey,
    getTickTickConnectionFresh,
    saveTickTickConnectionMut,
    ticktickLocal.lastCloudRevision,
  ]);

  const updateTickTickOAuthConfig = useCallback(
    (nextCfg: TickTickOAuthConfig) => {
      const saved = saveTickTickOAuthConfig(accountKey, nextCfg);
      setTicktickOAuthConfig(saved);
      return saved;
    },
    [accountKey],
  );

  const ticktickProps = useMemo(
    () => ({
      connection: ticktickLocal.connection,
      snapshot: ticktickSnapshot,
      syncing: ticktickSyncing,
      error: ticktickError,
      needsReauth: ticktickNeedsReauth,
      lastSyncedAt: ticktickLastSyncedAt,
      statusMessage: ticktickStatusMessage,
      oauthConfig: ticktickOAuthConfig,
      syncNow: () => syncTickTickNow("manual"),
      connectToken: connectTickTickToken,
      connectOAuthConnection: applyNewTickTickConnection,
      disconnect: disconnectTickTick,
      saveOAuthConfig: updateTickTickOAuthConfig,
    }),
    [
      ticktickLocal.connection,
      ticktickSnapshot,
      ticktickSyncing,
      ticktickError,
      ticktickNeedsReauth,
      ticktickLastSyncedAt,
      ticktickStatusMessage,
      ticktickOAuthConfig,
      syncTickTickNow,
      connectTickTickToken,
      applyNewTickTickConnection,
      disconnectTickTick,
      updateTickTickOAuthConfig,
    ],
  );
  // "Merge…" handoff from the Focus usage list: the row's target is parked
  // here, the tab switches to Boundaries, and BoundariesPage opens its create
  // dialog pre-filled with it (then clears this via onInitialDraftConsumed).
  const [pendingMerge, setPendingMerge] = useState<{
    members: TargetGroupMember[];
    sourceLabel: string;
  } | null>(null);
  // Queue each account/device payload before uploading. Convex usage writes are
  // absolute counters, so retries are idempotent; the queue survives app and
  // machine restarts and is acknowledged only after both requests succeed.
  useEffect(() => {
    if (!tauriAvailable() || !deviceId || !accountKey) return;
    let cancelled = false;
    if (uploadOwnerRef.current !== `${accountKey}:${deviceId}`) {
      uploadOwnerRef.current = `${accountKey}:${deviceId}`;
      lastHeartbeatRef.current = 0;
      lastUsageUploadRef.current = 0;
      usageJsonRef.current = null;
      setSyncWarning(null);
    }
    const push = async (force = false) => {
      const snap = snapshotRef.current;
      if (!snap || uploadInFlightRef.current) return;
      const now = Date.now();
      // Device and display names can change without changing any tracked
      // seconds. Only usage identity and counters should trigger an upload.
      const usageJson = JSON.stringify(snap.usage.map((entry) => {
        const { targetKind, targetKey } = usageTargetFor(entry);
        return [entry.date, targetKind, targetKey, entry.activeSeconds];
      }));
      const usageChanged = usageJson !== usageJsonRef.current;
      const uploadUsage = force || (usageChanged && now - lastUsageUploadRef.current >= 4 * 60 * 60_000);
      const sendHeartbeat = force || now - lastHeartbeatRef.current >= 4 * 60 * 60_000;
      // A failed upload remains in the durable queue and is retried on the
      // next tick, even if no fresh heartbeat or usage is due.
      let queued;
      try {
        queued = peekSync(accountKey, deviceId);
      } catch (error) {
        if (!cancelled) setSyncError(`Could not read the local sync queue: ${String(error)}`);
        return;
      }
      if (!uploadUsage && !sendHeartbeat && !queued.heartbeat && !queued.usage.length) return;
      const currentBuckets: UsageBucket[] = uploadUsage
        ? snap.usage.map((u) => {
            // Shared with limit enforcement (usageTargetFor) so local keys can
            // never drift from the keys Convex stores — both lowercased there.
            const { targetKind, targetKey } = usageTargetFor(u);
            return {
              date: u.date,
              targetKind,
              targetKey,
              targetLabel: u.browserDomain || u.appName,
              category: u.browserDomain ? "Web" : "Windows",
              trackedSeconds: u.activeSeconds,
              updatedAt: now,
            };
          })
        : [];
      let pending;
      try {
        if (sendHeartbeat || uploadUsage) {
          // The queue requires a heartbeat alongside usage so both writes can
          // be acknowledged together. Usage-only uploads still carry one.
          enqueueSync(accountKey, deviceId, {
            deviceId,
            name: snap.device.name,
            platform: "windows",
            appVersion: "0.7.0",
            trackingStatus: snap.running ? "active" : "paused",
            statusDetail: trackerErrorRef.current || undefined,
            lastSeen: now,
          }, uploadUsage
            ? unacknowledgedUsage(
                accountUsage(accountKey, deviceId, currentBuckets),
                queued.acknowledged,
              )
            : []);
        }
        pending = peekSync(accountKey, deviceId);
      } catch (error) {
        if (!cancelled) setSyncError(`Could not save the local sync queue: ${String(error)}`);
        return;
      }
      if (!pending.heartbeat) return;
      uploadInFlightRef.current = true;
      try {
        const token = await auth.getSyncToken();
        if (!token) throw new Error("Sign in again to sync");
        const pinnedClient = accountClient(accountKey, token);
        let expiredUsage = 0;
        let oldestAcceptedDate = "";
        if (pending.usage.length) {
          for (let offset = 0; offset < pending.usage.length; offset += 500) {
            const { deviceId: _deviceId, ...heartbeat } = pending.heartbeat;
            const result: any = await pinnedClient.mutation(syncApi.recordUsageBatch, {
              deviceId,
              buckets: pending.usage.slice(offset, offset + 500),
              ...(offset === 0 ? { heartbeat } : {}),
            });
            expiredUsage += Math.max(0, Math.floor(Number(result?.expired) || 0));
            if (typeof result?.oldestAcceptedDate === "string") oldestAcceptedDate = result.oldestAcceptedDate;
          }
        } else {
          await pinnedClient.mutation(syncApi.heartbeat, pending.heartbeat);
        }
        acknowledgeSync(accountKey, deviceId, pending);
        if (!cancelled && expiredUsage > 0) {
          const windowLabel = oldestAcceptedDate
            ? `history window (before ${oldestAcceptedDate})`
            : "31-day history window";
          setSyncWarning(`Older usage outside the ${windowLabel} stays on this device and was not uploaded.`);
        }
        // Advance both clocks only after Convex accepts the upload. A failed
        // request must be retried with the same cumulative usage snapshot.
        if (uploadUsage) {
          usageJsonRef.current = usageJson;
          lastUsageUploadRef.current = Date.now();
        }
        lastHeartbeatRef.current = Date.now();
        if (!cancelled) { setLastSyncAt(Date.now()); setSyncError(null); }
      } catch (err) {
        if (!cancelled) setSyncError(`Upload pending: ${String(err)}`);
        console.warn("[focuslock] heartbeat/usage upload failed; retrying", err);
      } finally {
        uploadInFlightRef.current = false;
      }
    };
    pushRef.current = push;
    void push();
    // Upload cumulative usage and heartbeat at most every four hours. Initial
    // sign-in, explicit refresh, reconnect, and durable edits still push at once.
    const id = window.setInterval(push, 4 * 60 * 60_000);
    const onOnline = () => { void push(); };
    window.addEventListener("online", onOnline);
    return () => {
      cancelled = true;
      if (pushRef.current === push) pushRef.current = null;
      window.clearInterval(id);
      window.removeEventListener("online", onOnline);
    };
  }, [accountKey, deviceId, auth.getSyncToken]);
  // Blocked-targets payload: union of dashboard blocks + exhausted daily limits
  // + (while the frog lock is on) the whole Boundaries catalog minus the frog
  // allowlist. Recomputed on dashboard/summary/snapshot/frog changes, but invoked
  // only when the union actually changed and at most once per debounce window.
  const blockedTargetsRef = useRef<{
    targets: { appIds: string[]; domains: string[] };
    reasons: Record<string, string>;
  } | null>(null);
  const blockedInvokedJsonRef = useRef("");
  const browserPolicyJsonRef = useRef("");
  const blockedTimerRef = useRef<number | null>(null);
  const flushBlockedTargets = useCallback(() => {
    blockedTimerRef.current = null;
    const payload = blockedTargetsRef.current;
    if (!payload) return;
    // Prefer Rust's actual current set (part of every tracker snapshot): the
    // Boundaries page also invokes set_blocked_targets with a narrower payload,
    // so "what we last sent" is not a safe enough dedupe key. Falls back to the
    // last-sent JSON when the tracker is unavailable.
    const rustTargets = snapshotRef.current?.blockedTargets;
    const json = JSON.stringify(payload);
    if (rustTargets) {
      // Targets already match Rust; only re-send when the reasons map changed
      // (e.g. a target switched from "blocked" to "frog") since the last send.
      if (
        canonicalBlockedTargets(payload.targets) === canonicalBlockedTargets(rustTargets) &&
        json === blockedInvokedJsonRef.current
      ) {
        return;
      }
    } else if (json === blockedInvokedJsonRef.current) {
      return;
    }
    blockedInvokedJsonRef.current = json;
    invoke("set_blocked_targets", {
      targets: payload.targets,
      reasons: payload.reasons,
    }).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!tauriAvailable() || !dashboard) return;
    const { targets, reasons, exceeded } = evaluateBlockedTargets({
      dashboard,
      groups,
      summary: todayUsage,
      usage: snapshotRef.current?.usage || EMPTY_USAGE,
      frog: undefined,
      permanentAppIds: permanentTargets,
    });
    if (exceeded.length) {
      console.info("[focuslock] daily limit reached; blocking", exceeded);
    }
    blockedTargetsRef.current = { targets, reasons };
    if (blockedTimerRef.current !== null)
      window.clearTimeout(blockedTimerRef.current);
    blockedTimerRef.current = window.setTimeout(flushBlockedTargets, 350);
    // Latest-wins: a re-run replaces the pending timer instead of cleaning up.
  }, [dashboard, groups, todayUsage, todayKey, snapshot, frogLock, permanentTargets, flushBlockedTargets]);
  useEffect(
    () => () => {
      if (blockedTimerRef.current !== null) {
        window.clearTimeout(blockedTimerRef.current);
        blockedTimerRef.current = null;
      }
    },
    [],
  );
  useEffect(() => {
    if (!tauriAvailable()) return;
    // Missing auth/data is not permission to release an existing restriction.
    if (!auth.user || !dashboard || groups === undefined) return;
    const policy = browserProtectionPolicy(dashboard, groups, Boolean(frogLock?.locked));
    const json = JSON.stringify(policy);
    if (json === browserPolicyJsonRef.current) return;
    browserPolicyJsonRef.current = json;
    invoke("set_browser_protection_policy", policy).catch(() => {
      if (browserPolicyJsonRef.current === json) browserPolicyJsonRef.current = "";
    });
  }, [auth.user, dashboard, groups, frogLock]);
  // Return to Focus from either the blocker or the native Frog launcher.
  useEffect(() => {
    if (!tauriAvailable()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    const openFocus = () => setTab("focus");
    window.addEventListener("focuslock:open-main", openFocus);
    listen<{ view?: string }>("focuslock://navigate", (event) => {
      if (event.payload?.view === "home") openFocus();
    })
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      window.removeEventListener("focuslock:open-main", openFocus);
      unlisten?.();
    };
  }, []);
  // Keep the progress state until the real requests finish.
  const syncNow = useCallback(async () => {
    setSyncing(true);
    setSyncError(null);
    try {
      // Force mode: even if the snapshot payload is unchanged, re-apply it so
      // the upload effect re-runs with the cleared throttle.
      await refresh(true);
      if (!accountKey) throw new Error("Account identity is unavailable; sign in again.");
      const token = await auth.getSyncToken();
      if (!token) throw new Error("Sign in again to sync.");
      const replayed = await flushMutations(accountKey, token);
      for (const result of replayed.values()) {
        if (!result.ok) throw result.error;
      }
      await accountClient(accountKey, token).query(api.focus.getAccount, {});
      if (pushRef.current) {
        await pushRef.current(true);
      } else {
        setLastSyncAt(Date.now());
      }
      if (ticktickLocal.connection || ticktickCloudRef.current?.connection) {
        await syncTickTickNow("manual");
      }
    } catch (error) {
      setSyncError(String(error));
    } finally {
      setSyncing(false);
    }
  }, [refresh, accountKey, auth.getSyncToken, syncTickTickNow, ticktickLocal.connection]);
  const openTickTickSettings = useCallback(() => {
    setSettingsSectionRequest("connections");
    setTab("settings");
  }, []);
  const clearSettingsSectionRequest = useCallback(() => {
    setSettingsSectionRequest(null);
  }, []);
  // Stable (setters only) so the memoized FocusPage keeps skipping re-renders
  // on unrelated state updates.
  const handleMergeTarget = useCallback(
    (member: TargetGroupMember, sourceLabel: string) => {
      setPendingMerge({ members: [member], sourceLabel });
      setTab("boundaries");
    },
    [],
  );
  const clearPendingMerge = useCallback(() => setPendingMerge(null), []);
  return (
    <div className="app-frame">
      <FocusTimerController workRatio={workRatio} />
      {frogSetupOpen && <FrogSetup
        initialApps={frog.state.essentialAppIds}
        initialDomains={frog.state.essentialDomains}
        catalog={{ apps: (dashboard?.apps || []).filter((app: AppItem) => app.category === "Windows").map((app: AppItem) => ({ appId: app.packageName, appName: app.appName })) }}
        blockedAppIds={frogBoundaryApps}
        blockedDomains={frogBoundaryDomains}
        pending={frogSetupPending}
        error={frogSetupError}
        onSave={saveFrogSetup}
        onCancel={() => setFrogSetupOpen(false)}
      />}
      {DESKTOP_FROG_ENABLED && (
        <VoidLauncherBridge frog={launcherFrog} actions={frog.actions} workRatio={workRatio} />
      )}
      <aside className="rail">
        <div className="brand">
          <span className="brand-mark">
            <Icon name="lock" />
          </span>
          <span>FocusLock</span>
        </div>
        <nav aria-label="Primary">
          <NavButton
            active={tab === "focus"}
            icon="focus"
            label="Focus"
            onClick={() => setTab("focus")}
          />
          <NavButton
            active={tab === "boundaries"}
            icon="grid"
            label="Boundaries"
            onClick={() => setTab("boundaries")}
          />
          <NavButton
            active={tab === "permalock"}
            icon="shield"
            label="Permalock"
            onClick={() => setTab("permalock")}
          />
          <NavButton
            active={tab === "settings"}
            icon="settings"
            label="Settings"
            onClick={() => setTab("settings")}
          />
          <NavButton
            active={tab === "account"}
            icon="user"
            label="Account"
            onClick={() => { setAccountReturnToSettings(false); setTab("account"); }}
          />
        </nav>
        <div className="rail-footer">
          <div className={`tracker-pill ${snapshot?.running ? "online" : ""}`}>
            <span />
            {snapshot?.running ? "Tracking this PC" : "Tracking paused"}
          </div>
          <div className="rail-user">
            {auth.user?.imageUrl ? (
              <img
                className="rail-avatar"
                src={auth.user.imageUrl}
                alt="Signed-in account"
              />
            ) : (
              <span className="rail-avatar fallback">
                <Icon name="user" size={16} />
              </span>
            )}
            <div className="rail-user-meta">
              <strong>{auth.user?.name || "FocusLock"}</strong>
              <small>{auth.user?.email || "Synced account"}</small>
            </div>
          </div>
        </div>
      </aside>
      <main className="workspace" id="main-content">
        {uninstallGuardError && <p role="alert" className="error-text">{uninstallGuardError}</p>}
        {dashboard === undefined && tab !== "account" ? (
          <DashboardSkeleton />
        ) : tab === "focus" ? (
          <FocusPage
            dashboard={dashboard}
            usage={usage}
            todayUsage={todayUsage}
            todayKey={todayKey}
            localUsage={localTime?.account === accountKey && localTime.device === deviceId ? localTime.buckets : undefined}
            localDeviceId={deviceId}
            syncing={syncing}
            syncError={syncError}
            lastSyncAt={lastSyncAt}
            onSyncNow={syncNow}
            devices={devices || EMPTY_DEVICES}
            historyLoading={history === undefined}
            historyWarning={syncWarning}
            snapshot={snapshot}
            status={status}
            trackerError={trackerError}
            workRatio={workRatio}
            taskBonus={taskBonus}
            knownTargets={knownTargets}
            usageRange={usageRange}
            onUsageRangeChange={setUsageRange}
            onMerge={handleMergeTarget}
            ticktick={ticktickProps}
            onOpenTickTickSettings={openTickTickSettings}
          />
        ) : tab === "boundaries" ? (
          <BoundariesPage
            dashboard={boundaryDashboard}
            nativeUsage={stableNativeUsage}
            usage={usage}
            todayUsage={todayUsage}
            todayKey={todayKey}
            accountKey={accountKey}
            boundariesLock={boundariesLock}
            knownTargets={knownTargets}
            frog={frogLock}
            permanentTargets={permanentTargets}
            initialDraftMembers={pendingMerge?.members || null}
            mergeSourceLabel={pendingMerge?.sourceLabel || null}
            onInitialDraftConsumed={clearPendingMerge}
          />
        ) : tab === "permalock" ? (
          <PermalockPage
            dashboard={dashboard}
            snapshot={snapshot}
            permanentTargets={permanentTargets}
            refreshPermanentTargets={refreshPermanentTargets}
            onPermanentTargetsAdded={onPermanentTargetsAdded}
          />
        ) : tab === "settings" ? (
          <SettingsPage
            dashboard={dashboard}
            snapshot={snapshot}
            status={status}
            trackerError={trackerError}
            refresh={refresh}
            workRatio={workRatio}
            setWorkRatio={setWorkRatio}
            taskBonus={taskBonus}
            setTaskBonus={setTaskBonus}
            frog={frog}
            nativeFrog={nativeFrog}
            boundariesLock={boundariesLock}
            setBoundariesLock={setBoundariesLock}
            lastSyncAt={lastSyncAt}
            syncing={syncing}
            syncError={syncError}
            onSyncNow={syncNow}
            ticktick={ticktickProps}
            requestedSection={settingsSectionRequest}
            onRequestedSectionHandled={clearSettingsSectionRequest}
            onOpenAccount={() => { setAccountReturnToSettings(true); setTab("account"); }}
          />
        ) : (
          <AccountPage
            devices={devices || EMPTY_DEVICES}
            lastSyncAt={lastSyncAt}
            syncing={syncing}
            onSyncNow={syncNow}
            trackerError={trackerError}
            syncError={syncError}
            syncWarning={syncWarning}
            signOutBlockedReason={signOutBlockedReason}
            onBack={accountReturnToSettings ? () => { setAccountReturnToSettings(false); setTab("settings"); } : undefined}
          />
        )}
      </main>
      <NukeOverlay />
    </div>
  );
}

function NavButton({
  active,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  icon: any;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`nav-button ${active ? "active" : ""}`}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
    >
      <Icon name={icon} />
      <span>{label}</span>
    </button>
  );
}

// Permalock: the device-local list of permanently blocked apps. There is no
// remove control anywhere on this page, mirroring Rust (`add_permanent_targets`
// has no inverse) and Android. Candidates reuse the Boundaries row sources
// (synced apps union observed apps), excluding protected shell executables that
// Rust rejects anyway (`PROTECTED_APP_IDS` + FocusLock itself).
const PermalockPage = memo(function PermalockPage({
  dashboard,
  snapshot,
  permanentTargets,
  refreshPermanentTargets,
  onPermanentTargetsAdded,
}: any) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set<string>());
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const permanent = useMemo(
    () => [...(permanentTargets || [])].sort(),
    [permanentTargets],
  );
  const permanentSet = useMemo(() => new Set(permanent), [permanent]);

  // Display-name lookup: synced dashboard names win, observed names fill gaps,
  // and a permanent id with no metadata at all falls back to the raw id.
  const nameByKey = useMemo(() => {
    const map = new Map<string, string>();
    (dashboard?.apps || []).forEach((app: AppItem) => {
      const key = targetKeyFor("app", app.packageName);
      if (key) map.set(key, app.appName);
    });
    (snapshot?.usage || []).forEach((entry: NativeUsage) => {
      const key = targetKeyFor("app", entry.appId);
      if (key && !map.has(key)) map.set(key, entry.appName);
    });
    return map;
  }, [dashboard, snapshot]);

  const candidates = useMemo(() => {
    const rows = new Map<string, { key: string; name: string; detail: string }>();
    (dashboard?.apps || []).forEach((app: AppItem) => {
      const key = targetKeyFor("app", app.packageName);
      if (!key || !isFrogBlockableApp(key, app.category)) return;
      rows.set(key, { key, name: app.appName, detail: app.category || "Apps" });
    });
    (snapshot?.usage || []).forEach((entry: NativeUsage) => {
      if (entry.browserDomain) return;
      const key = targetKeyFor("app", entry.appId);
      if (!key || !isFrogBlockableApp(key, "Windows")) return;
      if (!rows.has(key)) {
        rows.set(key, { key, name: entry.appName, detail: "Observed on this PC" });
      }
    });
    return [...rows.values()]
      .filter((row) => !permanentSet.has(row.key))
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }, [dashboard, snapshot, permanentSet]);

  const selectedNames = useMemo(
    () =>
      [...selected]
        .map((key) => nameByKey.get(key) || key)
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())),
    [selected, nameByKey],
  );

  function toggleCandidate(key: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function confirmPermanent() {
    const ids = [...selected];
    if (!ids.length || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await invoke<{
        added: string[];
        rejected: { id: string; reason: string }[];
      }>("add_permanent_targets", { appIds: ids });
      onPermanentTargetsAdded?.(result?.added || []);
      await refreshPermanentTargets?.();
      setSelected(new Set());
      setConfirming(false);
      const added = result?.added?.length || 0;
      const rejected = result?.rejected || [];
      if (rejected.length) {
        const detail = rejected
          .map(
            (entry) =>
              `${entry.id} (${
                entry.reason === "protected" ? "protected system app" : entry.reason
              })`,
          )
          .join(", ");
        setNotice(
          `${added ? `${added} app${added === 1 ? "" : "s"} blocked permanently. ` : ""}Not added: ${detail}.`,
        );
      } else {
        setNotice(added === 1 ? "App blocked permanently." : `${added} apps blocked permanently.`);
      }
    } catch (error) {
      setNotice(`Couldn't add permanent blocks: ${String(error)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Permanent</p>
          <h1>Permalock</h1>
          <p>
            Windows apps committed here stay blocked on this PC and sync to your FocusLock account
            when you’re signed in. You can add apps here during Strict Mode. No timers, credits,
            emergency passes, or in-app removal.
          </p>
        </div>
      </header>

      {notice && <p className="boundary-notice">{notice}</p>}

      <section className="settings-group group-section">
        <div className="section-heading">
          <div>
            <p className="section-label">On this device</p>
            <h2>Permanently blocked</h2>
          </div>
          <span className="permanent-badge">{permanent.length} permanent</span>
        </div>
        {permanent.length ? (
          <div className="boundary-list">
            {permanent.map((id) => {
              const name = nameByKey.get(id) || id;
              return (
                <article className="boundary-row" key={id}>
                  <span className="letter-icon">{name.charAt(0).toUpperCase()}</span>
                  <div>
                    <strong>{name}</strong>
                    <p>
                      <span className="category-label">{id}</span> · Windows permanent · No expiry
                    </p>
                  </div>
                  <span className="permanent-badge">Permanent</span>
                </article>
              );
            })}
          </div>
        ) : (
          <EmptyState
            title="Nothing is permanent yet"
            body="Choose apps below to block them permanently. Permanent blocks cannot be removed in FocusLock."
          />
        )}
      </section>

      <section className="settings-group">
        <div className="section-heading">
          <div>
            <p className="section-label">Add permanently</p>
            <h2>Choose apps</h2>
          </div>
          <button
            type="button"
            className="primary-button"
            disabled={!selected.size || busy}
            onClick={() => setConfirming(true)}
          >
            Block permanently
          </button>
        </div>
        <p className="group-hint">
          Permanently blocked apps stay blocked indefinitely. FocusLock will not offer credits,
          emergency passes, grace time, or an in-app removal control for them.
        </p>
        {candidates.length ? (
          <div className="boundary-list">
            {candidates.map((row) => {
              const picked = selected.has(row.key);
              return (
                <article className="boundary-row selecting" key={row.key}>
                  <button
                    type="button"
                    className={`pick-box ${picked ? "selected" : ""}`}
                    aria-pressed={picked}
                    aria-label={`Select ${row.name} for permanent blocking`}
                    onClick={() => toggleCandidate(row.key)}
                  >
                    <Icon name="check" size={14} />
                  </button>
                  <span className="letter-icon">{row.name.charAt(0).toUpperCase()}</span>
                  <div>
                    <strong>{row.name}</strong>
                    <p>
                      <span className="category-label">{row.detail}</span> · {row.key}
                    </p>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <EmptyState
            title="No apps to choose"
            body="Every eligible app is already permanent, or only protected system apps have been observed."
          />
        )}
      </section>

      {confirming && (
        <div
          className="boundary-dialog-backdrop"
          role="presentation"
          onClick={() => !busy && setConfirming(false)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) {
              event.preventDefault();
              setConfirming(false);
            }
          }}
        >
          <div
            className="boundary-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Confirm permanent block"
            onClick={(event) => event.stopPropagation()}
          >
            <h2>Permanently block {selectedNames.join(", ")}</h2>
            <p>
              This app will stay blocked indefinitely. FocusLock will not offer credits, emergency
              passes, grace time, or an in-app removal control for it.
            </p>
            <div className="dialog-actions">
              <button
                type="button"
                className="secondary-button"
                autoFocus
                disabled={busy}
                onClick={() => setConfirming(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={busy}
                onClick={() => void confirmPermanent()}
              >
                {busy ? "Blocking…" : "Block permanently"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

// Memoized: all props are stable between tracker polls (snapshot/status are
// change-detected upstream, devices uses a stable EMPTY fallback), so
// unrelated DesktopApp state updates skip re-rendering the whole page.
const FocusPage = memo(function FocusPage({
  dashboard,
  usage: syncedUsage,
  todayUsage,
  todayKey,
  localUsage,
  localDeviceId,
  syncing,
  syncError,
  lastSyncAt,
  onSyncNow,
  devices,
  historyLoading,
  historyWarning,
  snapshot,
  status,
  trackerError,
  workRatio,
  taskBonus,
  knownTargets,
  usageRange = "today",
  onUsageRangeChange,
  onMerge,
  ticktick,
  onOpenTickTickSettings,
}: any) {
  const usage = useMemo(() => usageRange === "today"
    ? mergeLiveTodayUsage(syncedUsage, localUsage, localDeviceId, snapshot?.device.name || "Windows PC", todayKey)
    : syncedUsage, [syncedUsage, localUsage, localDeviceId, snapshot?.device.name, todayKey, usageRange]);
  const state = dashboard?.state || {};
  const records: WorkRecord[] = dashboard?.records || [];
  const total = usage?.totalTrackedSeconds || 0;
  const rangeLabel = usageRangeLabel(usageRange);
  // deviceId -> platform lookup built once per devices change instead of an
  // O(devices) find per usage row per render.
  const devicePlatformById = useMemo(() => {
    const map = new Map<string, string>();
    (devices || []).forEach((device: any) =>
      map.set(device.deviceId, device.platform),
    );
    return map;
  }, [devices]);
  const deviceUsage: any[] = usage?.devices || EMPTY_DEVICES;
  const windowsUsage = deviceUsage.filter(
    (d: any) => devicePlatformById.get(d.deviceId) === "windows",
  );
  const windowsSeconds = windowsUsage.reduce(
    (sum: number, device: any) => sum + device.trackedSeconds,
    0,
  );
  const browserSeconds = deviceUsage
    .filter((d: any) => devicePlatformById.get(d.deviceId) === "browser")
    .reduce((sum: number, device: any) => sum + device.trackedSeconds, 0);
  // Real per-platform totals from listDevices().platform — no subtraction hack.
  const androidSeconds = deviceUsage
    .filter((d: any) => devicePlatformById.get(d.deviceId) === "android")
    .reduce((sum: number, device: any) => sum + device.trackedSeconds, 0);
  const trackedDeviceIds = new Set(
    (usage?.devices || [])
      .filter((device: any) => device.trackedSeconds > 0)
      .map((device: any) => device.deviceId),
  );
  if (snapshot?.device.id) trackedDeviceIds.add(snapshot.device.id);
  const trackedDeviceCount = trackedDeviceIds.size;
  const syncedWindowsDevice = devices.find((device: any) =>
    windowsUsage.some((source: any) => source.deviceId === device.deviceId),
  );
  const windowsLabel =
    snapshot?.device.name || syncedWindowsDevice?.name || "Windows PC";
  const sessions: WorkRecord[] = dashboard?.sessions || [];
  // Picker catalog for the frog allowlist: the same synced sources the Boundaries
  // rows render from — dashboard apps/sites, every known target, plus this PC's
  // observed/running apps from the tracker snapshot.
  const frogCatalog = useMemo(() => {
    const apps = new Map<string, string>();
    (dashboard?.apps || []).forEach((app: AppItem) => {
      const key = String(app.packageName || "").toLowerCase();
      if (key) apps.set(key, app.appName || app.packageName);
    });
    (knownTargets || []).forEach((target: KnownTarget) => {
      if (target.targetKind !== "app") return;
      const key = String(target.targetKey || "").toLowerCase();
      if (key) apps.set(key, target.targetLabel || target.targetKey);
    });
    for (const entry of snapshot?.usage || []) {
      if (entry.browserDomain) continue;
      const key = String(entry.appId || "").toLowerCase();
      if (key) apps.set(key, entry.appName || entry.appId);
    }
    const sites = new Map<string, string>();
    (dashboard?.sites || []).forEach((site: SiteItem) => {
      const key = normalizeSiteKey(site.domain);
      if (key) sites.set(key, site.displayName || site.domain);
    });
    (knownTargets || []).forEach((target: KnownTarget) => {
      if (target.targetKind !== "website") return;
      const key = normalizeSiteKey(target.targetKey);
      if (key) sites.set(key, target.targetLabel || target.targetKey);
    });
    const byLabel = (a: { label: string }, b: { label: string }) =>
      a.label.toLowerCase().localeCompare(b.label.toLowerCase());
    return {
      apps: [...apps.entries()].map(([key, label]) => ({ key, label })).sort(byLabel),
      sites: [...sites.entries()].map(([key, label]) => ({ key, label })).sort(byLabel),
    };
  }, [dashboard?.apps, dashboard?.sites, knownTargets, snapshot?.usage]);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [activeSection, setActiveSection] = useState(0);
  const ringsRef = useRef<HTMLElement | null>(null);
  const graphRef = useRef<HTMLElement | null>(null);
  const historyRef = useRef<HTMLElement | null>(null);
  // Page dots mirror the Android dashboard: overview -> focus graph -> recent work.
  useEffect(() => {
    const nodes = [ringsRef.current, graphRef.current, historyRef.current].filter(
      Boolean,
    ) as HTMLElement[];
    if (!nodes.length || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (!visible) return;
        const index = nodes.indexOf(visible.target as HTMLElement);
        if (index >= 0) setActiveSection(index);
      },
      { rootMargin: "-20% 0px -55% 0px", threshold: [0.15, 0.4, 0.75] },
    );
    nodes.forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, []);
  const focusSeconds = todayWorkSeconds(dashboard?.state, todayKey);
  const focusMinutes = Math.floor(focusSeconds / 60);
  const leisureSeconds = boundaryLeisureSeconds(todayUsage, localUsage, localDeviceId, todayKey, dashboard);
  const manualTasksDone = state.lastResetDate === todayKey ? state.tasksCompletedToday || 0 : 0;
  const ticktickCompletedToday = ticktick?.connection && ticktick?.snapshot
    ? ticktick.snapshot.completedTodayCount
    : 0;
  const tasksDone = manualTasksDone + ticktickCompletedToday;
  const ticktickOpenTasks = ticktick?.connection && ticktick?.snapshot
    ? ticktick.snapshot.openTasks || []
    : [];
  const visibleRecords = showAllHistory ? records : records.slice(0, 3);
  function jumpToSection(index: number) {
    const node = [ringsRef.current, graphRef.current, historyRef.current][index];
    node?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  return (
    <div className="page focus-page">
      <header className="page-header">
        <div>
          <p className="eyebrow">{todayLabel()}</p>
          <h1>Focus</h1>
        </div>
        <div className={`status-badge ${snapshot?.running ? "ok" : "warn"}`}>
          <span />
          {snapshot?.running ? "Protection active" : "Setup needed"}
        </div>
      </header>
      <ProtectionWarning
        trackerError={trackerError}
        snapshot={snapshot}
        status={status}
        devices={devices}
      />
      {DESKTOP_FROG_ENABLED && (
        <FrogCard
          catalog={frogCatalog}
          openTasks={ticktickOpenTasks}
          ticktickConnected={Boolean(ticktick?.connection)}
        />
      )}
      <section className="hero-balance">
        <div>
          <p className="section-label">Available leisure credits</p>
          <div className="balance">{fmt(state.creditBalanceSeconds || 0)}</div>
          <p className="balance-caption">
            {(state.creditBalanceSeconds || 0) > 0
              ? "Ready when you are"
              : "Earn a little breathing room"}
          </p>
          <p>Focused work earns leisure time across Android, Windows, and Chrome.</p>
        </div>
        <FocusTimer workRatio={workRatio} />
      </section>
      <div className="focus-bento-row">
      <section className="today-time" aria-label="Today's time">
        <div className="section-heading">
          <h2>Today's time</h2>
          <button className="secondary-button" onClick={onSyncNow} disabled={syncing}>
            {syncing ? "Syncing…" : "Sync now"}
          </button>
        </div>
        <div className="time-pair">
          <article>
            <p>Focused work</p><strong>{fmt(focusSeconds)}</strong>
            <small>Logged work across devices</small>
          </article>
          <article>
            <p>Leisure</p><strong>{leisureSeconds === null ? "—" : fmt(leisureSeconds)}</strong>
            <small>Time in Boundary apps and websites</small>
          </article>
        </div>
        <p className="time-ratio">{timeRatio(focusSeconds, leisureSeconds, workRatio)}</p>
        <p className={`time-sync ${syncError ? "error" : ""}`} role="status">
          {syncing ? "Syncing your time across devices…" : syncError ? `Sync failed · ${syncError}`
            : todayUsage === undefined ? "Loading synced leisure · Showing available time from this PC"
            : !todayUsage.deviceTargets ? "Available measurements · Leisure is a minimum until all device measurements are available"
            : lastSyncAt ? `Synced time + current PC activity · PC uploaded ${new Date(lastSyncAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
            : "Synced time + current PC activity · Sync now to send the latest PC time"}
        </p>
      </section>
      <ManualWorkLog
        dashboard={dashboard}
        workRatio={workRatio}
        taskBonus={taskBonus}
      />
      </div>
      <div className="focus-bento-row">
      <section className="focus-overview" ref={ringsRef}>
        <div className="rings-panel">
          <ProgressRings focusMinutes={focusMinutes} tasksDone={tasksDone} />
          <div className="rings-cards">
            <TopAppCard usage={snapshot?.usage || EMPTY_USAGE} todayKey={todayKey} />
            <TasksCard
              done={tasksDone}
              goal={DAILY_TASKS_GOAL}
              ticktickConnected={Boolean(ticktick?.connection)}
              ticktickOpenCount={ticktickOpenTasks.length}
              onOpenTickTickSettings={onOpenTickTickSettings}
            />
          </div>
        </div>
        {Boolean(ticktick?.connection) && (
          <div className="tasks-queue">
            <div className="tasks-queue-head">
              <span>
                TickTick · {ticktick?.snapshot ? `${ticktick.snapshot.completedTodayCount} completed today · ${ticktickOpenTasks.length} open` : "Syncing tasks…"}
              </span>
              {ticktick?.syncNow && (
                <button
                  type="button"
                  className="text-link"
                  disabled={ticktick.syncing}
                  onClick={() => void ticktick.syncNow()}
                >
                  {ticktick.syncing ? "Syncing…" : "Refresh TickTick"}
                </button>
              )}
            </div>
            {ticktick?.error && <p className="inline-error" role="alert">{ticktick.error}</p>}
            {ticktickOpenTasks.length > 0 && (
              <div className="tasks-queue-list">
                {ticktickOpenTasks.slice(0, 3).map((task: any) => (
                  <div className="tasks-queue-item" key={task.id}>
                    <span>{task.title}</span>
                    <small>{task.projectName}</small>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        <div className="stats-row">
          <Metric
            label="Tasks finished"
            value={String(tasksDone)}
          />
          <Metric
            label="Credits spent today"
            value={fmt(state.lastResetDate === todayKey ? state.totalScrollSecondsToday || 0 : 0)}
          />
        </div>
        <PageDots active={activeSection} onSelect={jumpToSection} />
        <div className="overview-actions">
          <button className="secondary-button" onClick={() => jumpToSection(1)}>
            <Icon name="clock" /> Focus graph
          </button>
          <button
            className="secondary-button"
            onClick={() => {
              setShowAllHistory((value) => !value);
              jumpToSection(2);
            }}
          >
            <Icon name="clock" />
            {showAllHistory ? "Show less" : "History — show all"}
          </button>
        </div>
      </section>
      <section className="content-section day-graph-section" ref={graphRef}>
        <FocusThroughDay sessions={sessions} records={records} todayKey={todayKey} />
      </section>
      </div>
      <div className="focus-bento-row focus-bento-wide">
      <section className="device-summary">
        <div className="section-heading">
          <div>
            <p className="section-label">Screen time · {rangeLabel}</p>
            <h2>{fmt(total)}</h2>
          </div>
          <p>
            {usageRange === "today" ? "Today" : rangeLabel} across{" "}
            {trackedDeviceCount} tracked device
            {trackedDeviceCount === 1 ? "" : "s"}
          </p>
        </div>
        <div
          className="segment usage-range"
          role="tablist"
          aria-label="Usage range"
        >
          {USAGE_RANGES.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={usageRange === entry.id}
              className={usageRange === entry.id ? "active" : ""}
              onClick={() => onUsageRangeChange?.(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <p className="usage-range-note">
          {usageRange === "today" && usage?.deviceTargets ? "Synced screen time plus current PC activity."
            : "Synced screen time across devices. Sync now to include the latest PC activity."}
        </p>
        <div className="device-split">
          <DeviceMetric
            icon="monitor"
            label={windowsLabel}
            value={fmt(windowsSeconds)}
            detail={
              snapshot?.current?.idle
                ? "Idle"
                : snapshot?.current?.browserDomain ||
                  snapshot?.current?.appName ||
                  (windowsSeconds
                    ? "Synced Windows activity"
                    : "Waiting for activity")
            }
          />
          <DeviceMetric
            icon="phone"
            label="Android"
            value={fmt(androidSeconds)}
            detail={
              androidSeconds
                ? "Synced from phone"
                : `No phone usage in ${rangeLabel.toLowerCase()}`
            }
          />
          <DeviceMetric
            icon="globe"
            label="Chrome"
            value={fmt(browserSeconds)}
            detail={
              browserSeconds
                ? "Synced from extension"
                : `No extension usage in ${rangeLabel.toLowerCase()}`
            }
          />
        </div>
        <UsageBars
          summary={usage}
          devices={devices}
          usageRange={usageRange}
          onMerge={onMerge}
        />
      </section>
      <section className="content-section" ref={historyRef}>
        <div className="section-heading">
          <div>
            <p className="section-label">Recent work</p>
            <h2>What you earned</h2>
          </div>
          {records.length > 0 && <p>{records.length} total</p>}
        </div>
        {historyWarning && <p className="sync-window-warning">{historyWarning}</p>}
        {historyLoading ? (
          <p className="history-loading">Loading synced work history…</p>
        ) : records.length ? (
          <div className="activity-list">
            {visibleRecords.map((r, i) => (
              <div className="activity-row" key={r.recordId || i}>
                <span className="activity-icon">
                  <Icon name="check" />
                </span>
                <div>
                  <strong>{r.title}</strong>
                  <p>
                    {r.durationMinutes} min focus ·{" "}
                    {new Date(r.timestamp).toLocaleString()} ·{" "}
                    {(r.source || "manual").toLowerCase().replaceAll("_", " ")}
                  </p>
                </div>
                <b>+{r.earnedMinutesCredited || 0}m</b>
              </div>
            ))}
          </div>
        ) : (
          <EmptyState
            title="No focused work yet"
            body="Run a focus timer here or finish work on Android. It will appear across your connected devices."
          />
        )}
        {records.length > 3 && (
          <button
            className="secondary-button history-toggle"
            onClick={() => setShowAllHistory((value) => !value)}
          >
            {showAllHistory ? "Show less" : `Show all ${records.length}`}
          </button>
        )}
      </section>
      </div>
      <ScrollBankCaption seconds={state.creditBalanceSeconds || 0} />
    </div>
  );
});

const DAILY_FOCUS_GOAL_MINUTES = 120;
const DAILY_TASKS_GOAL = 7;

function ProgressRings({
  focusMinutes,
  tasksDone,
}: {
  focusMinutes: number;
  tasksDone: number;
}) {
  const focusProgress = Math.min(
    1,
    Math.max(0, focusMinutes / DAILY_FOCUS_GOAL_MINUTES),
  );
  const tasksProgress = Math.min(1, Math.max(0, tasksDone / DAILY_TASKS_GOAL));
  const focusPct = Math.round(focusProgress * 100);
  const size = 136;
  const stroke = 7;
  const gap = 7;
  const center = size / 2;
  const outerR = center - stroke / 2 - 2;
  const innerR = outerR - stroke - gap;
  const outerC = 2 * Math.PI * outerR;
  const innerC = 2 * Math.PI * innerR;
  return (
    <div className="rings-wrap">
      <svg
        className="rings-svg"
        viewBox={`0 0 ${size} ${size}`}
        role="img"
        aria-label={`Focus ${focusPct}% of a ${DAILY_FOCUS_GOAL_MINUTES} minute goal; ${tasksDone} of ${DAILY_TASKS_GOAL} tasks done`}
      >
        <circle
          className="ring-track"
          cx={center}
          cy={center}
          r={outerR}
          strokeWidth={stroke}
          fill="none"
        />
        <circle
          className="ring-track"
          cx={center}
          cy={center}
          r={innerR}
          strokeWidth={stroke}
          fill="none"
        />
        <circle
          className="ring-focus"
          cx={center}
          cy={center}
          r={outerR}
          strokeWidth={stroke}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={outerC}
          strokeDashoffset={outerC * (1 - focusProgress)}
          transform={`rotate(-90 ${center} ${center})`}
        />
        <circle
          className="ring-tasks"
          cx={center}
          cy={center}
          r={innerR}
          strokeWidth={stroke}
          fill="none"
          strokeLinecap="round"
          strokeDasharray={innerC}
          strokeDashoffset={innerC * (1 - tasksProgress)}
          transform={`rotate(-90 ${center} ${center})`}
        />
      </svg>
      <div className="rings-center">
        <strong>{focusPct}%</strong>
        <span>Focus</span>
      </div>
      <span className="rings-badge">+{tasksDone}</span>
    </div>
  );
}

// Memoized + single-pass max over today's app entries: previously this copied
// and sorted the full usage array on every render just to find the top app.
const TopAppCard = memo(function TopAppCard({
  usage,
  todayKey,
}: {
  usage: NativeUsage[];
  todayKey?: string;
}) {
  const today = todayKey || localDate();
  const top = useMemo(() => {
    let best: NativeUsage | null = null;
    for (const entry of usage) {
      if (entry.date !== today || entry.browserDomain) continue;
      if (!best || entry.activeSeconds > best.activeSeconds) best = entry;
    }
    return best;
  }, [usage, today]);
  return (
    <article className="overview-card top-app-card">
      <span className="overview-icon">
        <Icon name="monitor" />
      </span>
      <div>
        <strong>{top ? top.appName : "Top app"}</strong>
        <b>
          {top
            ? formatTimeDuration(top.activeSeconds)
            : tauriAvailable()
              ? "No data"
              : "Desktop app"}
        </b>
      </div>
    </article>
  );
});

function TasksCard({
  done,
  goal,
  ticktickConnected,
  ticktickOpenCount = 0,
  onOpenTickTickSettings,
}: {
  done: number;
  goal: number;
  ticktickConnected?: boolean;
  ticktickOpenCount?: number;
  onOpenTickTickSettings?: () => void;
}) {
  return (
    <article className="overview-card tasks-card">
      <span className="overview-icon">
        <Icon name="check" />
      </span>
      <div>
        <strong>Tasks</strong>
        <b>
          {done}/{goal} done
        </b>
        {ticktickConnected ? (
          <small className="field-help">{ticktickOpenCount} open in TickTick</small>
        ) : onOpenTickTickSettings ? (
          <button type="button" className="text-link" onClick={onOpenTickTickSettings}>
            Connect TickTick
          </button>
        ) : null}
      </div>
    </article>
  );
}

function FocusThroughDay({
  sessions,
  records,
  todayKey,
}: {
  sessions: WorkRecord[];
  records: WorkRecord[];
  todayKey?: string;
}) {
  const source = sessions.length ? sessions : records;
  const today = todayKey || localDate();
  const buckets = useMemo(() => {
    const hours = new Array<number>(24).fill(0);
    for (const entry of source) {
      if (localDate(entry.timestamp) !== today) continue;
      const hour = new Date(entry.timestamp).getHours();
      hours[hour] += entry.durationMinutes || 0;
    }
    return hours;
  }, [source, today]);
  const max = Math.max(0, ...buckets);
  return (
    <>
      <div className="section-heading">
        <div>
          <p className="section-label">Focus through the day</p>
          <h2>{max > 0 ? `max ${max}m` : "Today"}</h2>
        </div>
      </div>
      {max <= 0 ? (
        <EmptyState
          title="No focus yet today"
          body="Log work or finish a focus timer and today's hourly focus will appear here."
        />
      ) : (
        <>
          <div
            className="day-bars"
            role="img"
            aria-label={`Focus by hour, peak ${max} minutes`}
          >
            {buckets.map((minutes, hour) => (
              <div
                className="day-bar-slot"
                key={hour}
                title={`${hour}:00 — ${minutes}m`}
              >
                <span
                  className={`day-bar ${minutes > 0 ? "has-focus" : ""}`}
                  style={{
                    height: `${minutes <= 0 ? 4 : Math.max(6, (minutes / max) * 100)}%`,
                  }}
                />
              </div>
            ))}
          </div>
          <div className="day-bar-labels">
            {["0", "6", "12", "18", "23"].map((label) => (
              <span key={label}>{label}</span>
            ))}
          </div>
        </>
      )}
    </>
  );
}

function PageDots({
  active,
  onSelect,
}: {
  active: number;
  onSelect: (index: number) => void;
}) {
  const labels = ["Overview", "Focus graph", "Recent work"];
  return (
    <div className="page-dots" role="tablist" aria-label="Focus sections">
      {labels.map((label, index) => (
        <button
          key={label}
          type="button"
          role="tab"
          aria-label={label}
          aria-selected={active === index}
          className={`page-dot ${active === index ? "active" : ""}`}
          onClick={() => onSelect(index)}
        />
      ))}
    </div>
  );
}

function ProtectionWarning({ trackerError, snapshot, status, devices }: any) {
  const issues: { key: string; title: string; body: string }[] = [];
  if (trackerError) {
    issues.push({
      key: "tracker",
      title: "Native tracking unavailable",
      body: trackerError,
    });
  }
  if (status?.lastError) {
    issues.push({
      key: "last-error",
      title: "Tracker reported a problem",
      body: String(status.lastError),
    });
  }
  if (snapshot && !snapshot.running) {
    issues.push({
      key: "paused",
      title: "Windows tracking is paused",
      body: "Turn App activity back on in Settings so today's screen time and blocks stay accurate.",
    });
  }
  const enforcement =
    status?.enforcementActive ??
    Boolean(
      snapshot?.blockedTargets &&
        ((snapshot.blockedTargets.appIds?.length || 0) > 0 ||
          (snapshot.blockedTargets.domains?.length || 0) > 0),
    );
  if (snapshot?.running && !enforcement) {
    issues.push({
      key: "enforcement",
      title: "No blocked targets enforced",
      body: "Block at least one app or website in Boundaries so Windows protection is active.",
    });
  }
  if (snapshot && !(devices?.length > 0)) {
    issues.push({
      key: "sync",
      title: "No devices synced yet",
      body: "Keep this window open while signed in to register this PC, or sign in on Android to sync.",
    });
  }
  if (!issues.length) return null;
  return (
    <section className="protection-warning" aria-live="polite">
      <span className="warning-icon">
        <Icon name="monitor" />
      </span>
      <div>
        <strong>Finish setting up protection</strong>
        <ul>
          {issues.map((issue) => (
            <li key={issue.key}>
              <b>{issue.title}.</b> {issue.body}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function ScrollBankCaption({ seconds }: { seconds: number }) {
  return (
    <div className="scroll-bank-caption">
      <Icon name="clock" size={16} />
      <span>Scroll bank (from focus): {formatBank(seconds)}</span>
    </div>
  );
}

function FocusTimer({
  workRatio,
}: {
  workRatio: number;
}) {
  const { minutes, left, running } = useFocusTimerSnapshot();
  const mm = Math.floor(left / 60),
    ss = left % 60;
  const canReset = !running && left > 0 && left < minutes * 60;
  const previewEarned = computeEarnedMinutesCredited(minutes, workRatio || 4);
  return (
    <div className="timer-panel">
      <div className="timer-presets">
        {[15, 25, 50].map((m) => (
          <button
            key={m}
            type="button"
            className={minutes === m ? "active" : ""}
            disabled={running}
            onClick={() => focusTimerStore.setMinutes(m)}
          >
            {m}m
          </button>
        ))}
      </div>
      <div className="timer-value">
        {String(mm).padStart(2, "0")}:{String(ss).padStart(2, "0")}
      </div>
      <p className="timer-earn-hint">Earns +{previewEarned}m break credit at {Math.max(1, workRatio || 4)}:1</p>
      <div className="timer-actions">
        <button
          type="button"
          className="primary-button"
          onClick={focusTimerStore.toggle}
        >
          <Icon name={running ? "pause" : "play"} />
          {running ? "Pause" : left === 0 ? "Start again" : canReset ? "Resume" : "Start focus"}
        </button>
        {canReset && (
          <button type="button" className="secondary-button" onClick={focusTimerStore.reset}>
            Reset
          </button>
        )}
      </div>
    </div>
  );
}

function ManualWorkLog({
  dashboard,
  workRatio,
  taskBonus,
}: {
  dashboard: any;
  workRatio: number;
  taskBonus: number;
}) {
  const recordWork = useDurableMutation(api.focus.recordWork);
  const [minsText, setMinsText] = useState("25");
  const [tasksText, setTasksText] = useState("0");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dashRef = useRef(dashboard);
  dashRef.current = dashboard;
  async function submit() {
    const trimmedMins = minsText.trim();
    const rawMins = trimmedMins ? Number(trimmedMins) : NaN;
    if (!Number.isFinite(rawMins) || Math.floor(rawMins) < 1 || Math.floor(rawMins) > 480) {
      setError("Enter work minutes between 1 and 480.");
      setDone(null);
      return;
    }
    const trimmedTasks = tasksText.trim();
    const rawTasks = trimmedTasks ? Number(trimmedTasks) : 0;
    if (!Number.isFinite(rawTasks) || Math.floor(rawTasks) < 0 || Math.floor(rawTasks) > 100) {
      setError("Completed tasks must be between 0 and 100.");
      setDone(null);
      return;
    }
    const mins = Math.floor(rawMins);
    const taskCount = Math.floor(rawTasks);
    setBusy(true);
    setDone(null);
    setError(null);
    try {
      const now = Date.now();
      const id = `windows_manual_${now}`;
      const earned =
        Math.floor(mins / Math.max(1, workRatio || 4)) +
        taskCount * Math.max(0, taskBonus || 0);
      const label = title.trim() || "Manual work log";
      await recordWork({
        recordId: id, title: label, durationMinutes: mins,
        timestamp: now, source: "DESKTOP_MANUAL", earnedMinutesCredited: earned,
        date: localDate(now), tasksCompleted: taskCount,
      });
      addTrackedSeconds(mins * 60);
      setDone(
        `Logged ${mins}m${taskCount ? ` + ${taskCount} task${taskCount === 1 ? "" : "s"}` : ""} → +${earned}m earned.`,
      );
    } catch (err) {
      setError(String(err));
      console.warn("[focuslock] manual work log saved for retry", err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="content-section" id="manual-log">
      <div className="section-heading">
        <div>
          <p className="section-label">Manual log</p>
          <h2>Log work directly</h2>
        </div>
        <p>Record offline work or study sessions directly to your credit balance.</p>
      </div>
      <form className="manual-log-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <div className="manual-log-fields">
          <label className="manual-field">
            <span>Minutes</span>
            <div className="search">
              <Icon name="clock" />
              <input
                value={minsText}
                onChange={(e) => {
                  setMinsText(e.target.value);
                  setError(null);
                }}
                inputMode="numeric"
                placeholder="25"
                aria-label="Work minutes"
              />
            </div>
          </label>
          <label className="manual-field">
            <span>Tasks</span>
            <div className="search">
              <Icon name="check" />
              <input
                value={tasksText}
                onChange={(e) => {
                  setTasksText(e.target.value);
                  setError(null);
                }}
                inputMode="numeric"
                placeholder="0"
                aria-label="Tasks finished"
              />
            </div>
          </label>
        </div>
        <div className="manual-log-submit">
          <label className="search">
            <Icon name="plus" />
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Task or note (optional)"
              aria-label="Work title"
            />
          </label>
          <button type="submit" className="primary-button" disabled={busy}>
            {busy ? "Logging…" : "Log work"}
          </button>
        </div>
      </form>
      {error && <p className="inline-error" role="alert">{error}</p>}
      {done && <p className="balance-caption" role="status">{done}</p>}
    </section>
  );
}

function DeviceMetric({ icon, label, value, detail }: any) {
  return (
    <article className="device-card">
      <span className="device-icon">
        <Icon name={icon} />
      </span>
      <div>
        <p>{label}</p>
        <strong>{value}</strong>
        <small>{detail}</small>
      </div>
    </article>
  );
}
function Metric({ label, value }: { label: string; value: string }) {
  return (
    <article>
      <p>{label}</p>
      <strong>{value}</strong>
    </article>
  );
}
function UsageBars({ summary, devices, usageRange = "today", onMerge }: any) {
  // deviceId -> name lookup built once per devices/summary change instead of
  // a devices.find per deviceIds entry per render.
  const deviceNameById = useMemo(() => {
    const map = new Map<string, string>();
    (summary?.devices || []).forEach((device: any) => {
      if (device?.deviceId && device?.name) map.set(device.deviceId, device.name);
    });
    (devices || []).forEach((device: any) =>
      map.set(device.deviceId, device.name),
    );
    return map;
  }, [devices, summary?.devices]);
  // groupedTargets is the merge-aware view (groups first, then ungrouped
  // targets). Fall back to `targets` so the app still works against an older
  // deployment that predates groups.
  const rows: any[] = useMemo(() => {
    const grouped = summary?.groupedTargets;
    if (Array.isArray(grouped) && grouped.length) return grouped;
    return summary?.targets || EMPTY_TARGETS;
  }, [summary]);
  const groupById = useMemo(() => {
    const map = new Map<string, any>();
    (summary?.groups || []).forEach((group: any) => map.set(group.groupId, group));
    return map;
  }, [summary]);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const top = useMemo(() => rows.slice(0, 6), [rows]);
  const max = Math.max(1, ...top.map((t: any) => t.trackedSeconds || 0));
  const rangeIsToday = usageRange === "today";
  function deviceNames(ids: string[] | undefined): string {
    const names = (ids || []).map(
      (id) => deviceNameById.get(id) || "Unknown device",
    );
    return names.length ? names.join(" + ") : "No device data";
  }
  return (
    <div className="usage-list">
      {top.map((t: any) => {
        const rowKey = `${t.targetKind}:${t.targetKey}`;
        const isGroup = t.targetKind === "group";
        const group = isGroup ? groupById.get(t.groupId) : undefined;
        const limitMinutes = Number(t.dailyLimitMinutes) || 0;
        const hasLimit = limitMinutes > 0 && t.limitEnabled !== false;
        const usedMinutes = Math.round((t.trackedSeconds || 0) / 60);
        const exceeded =
          rangeIsToday && hasLimit && (t.trackedSeconds || 0) >= limitMinutes * 60;
        const isOpen = Boolean(expanded[rowKey]);
        return (
          <div
            className={`usage-row ${exceeded ? "limit-exceeded" : ""}`}
            key={rowKey}
          >
            <span className="target-icon">
              <Icon
                name={
                  isGroup
                    ? "grid"
                    : t.targetKind === "website"
                      ? "globe"
                      : "monitor"
                }
              />
            </span>
            <div>
              <div className="usage-copy">
                <strong>
                  {isGroup ? (
                    <button
                      type="button"
                      className="group-toggle"
                      aria-expanded={isOpen}
                      onClick={() =>
                        setExpanded((value) => ({
                          ...value,
                          [rowKey]: !value[rowKey],
                        }))
                      }
                    >
                      {t.targetLabel}
                      <span className="merge-badge">
                        merged · {t.memberCount || (t.memberKeys || []).length}
                      </span>
                    </button>
                  ) : (
                    <span className="usage-label">{t.targetLabel}</span>
                  )}
                  {/* Groups cannot be members of another group, so the merge
                      entry point exists on app/website rows only. */}
                  {!isGroup && onMerge && (
                    <button
                      type="button"
                      className="merge-row-button"
                      title={`Merge ${t.targetLabel} into a new bucket in Boundaries`}
                      aria-label={`Merge ${t.targetLabel} into a new bucket in Boundaries`}
                      onClick={() =>
                        onMerge(
                          mergeMemberFromUsageRow(t),
                          usageRangeLabel(usageRange),
                        )
                      }
                    >
                      Merge…
                    </button>
                  )}
                  {hasLimit && (
                    <span className={`limit-pill ${exceeded ? "exceeded" : ""}`}>
                      {rangeIsToday
                        ? `${usedMinutes}m / ${limitMinutes}m`
                        : `limit ${limitMinutes}m/day`}
                    </span>
                  )}
                </strong>
                <span>{fmt(t.trackedSeconds)}</span>
              </div>
              <div className="bar">
                <i
                  style={{
                    width: `${((t.trackedSeconds || 0) / max) * 100}%`,
                  }}
                />
              </div>
              <small className="device-chips">
                {(t.deviceIds || []).map((id: string) => (
                  <span className="device-chip" key={id}>
                    {deviceNameById.get(id) || "Unknown device"}
                  </span>
                ))}
                {!(t.deviceIds || []).length && (
                  <span className="device-chip">No device data</span>
                )}
              </small>
              {isGroup && isOpen && (
                <div className="usage-members">
                  {(group?.members || []).map((member: any) => (
                    <div
                      className="usage-member"
                      key={`${member.targetKind}:${member.targetKey}`}
                    >
                      <span className="usage-member-name">
                        <Icon
                          name={member.targetKind === "website" ? "globe" : "monitor"}
                          size={14}
                        />
                        {member.targetLabel}
                      </span>
                      <span>
                        {fmt(member.trackedSeconds)} · {deviceNames(member.deviceIds)}
                      </span>
                    </div>
                  ))}
                  {!group?.members?.length && (
                    <div className="usage-member">
                      <span className="usage-member-name">No members</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })}
      {!top.length && (
        <EmptyState
          title="No tracked activity yet"
          body="Use another app for a minute. FocusLock will list it here with its device and source."
        />
      )}
    </div>
  );
}

// Server replace semantics (delete+insert): upload the server-known list with the
// toggle applied. Pure-observed, never-synced, unblocked entries stay local-only so
// every Windows-observed app is not persisted as isBlocked:false (list pollution).
function serverAppsForUpload(known: AppItem[], toggled: AppItem[]) {
  const map = new Map(known.map((a) => [a.packageName, a]));
  for (const t of toggled) map.set(t.packageName, t);
  return [...map.values()].map(
    ({ packageName, appName, isBlocked, category, specificShortsOnly }) => ({
      packageName,
      appName,
      isBlocked,
      category,
      specificShortsOnly,
    }),
  );
}

type BoundaryAppRow = {
  key: string;
  name: string;
  category: string;
  isBlocked: boolean;
  minutes: number;
  source: "windows" | "android";
  native: boolean;
  // Desktop has no Android-style system flag. "system" means an app seen only by
  // the Windows tracker with no tracked time today; it is hidden unless the
  // System toggle is on or the app is blocked, mirroring Android's system filter.
  system: boolean;
  // Device-local permanent block (Rust `permanent_targets`): always blocked and
  // never removable from this page.
  permanent: boolean;
};

const BOUNDARY_DOMAIN_REGEX =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** Trim a pasted URL/domain down to a bare hostname, or null when invalid. */
function normalizeDomainInput(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  if (value.includes("://")) value = value.split("://")[1] || value;
  value = value.split("/")[0].split("?")[0].split("#")[0];
  if (value.includes("@")) value = value.split("@").pop() || value;
  value = value.split(":")[0];
  // www-stripping goes through the shared helper; `m.` is an input nicety only.
  value = normalizeSiteKey(value).replace(/^m\./, "");
  value = value.replace(/^[.\-_ ]+|[.\-_ ]+$/g, "");
  return BOUNDARY_DOMAIN_REGEX.test(value) ? value : null;
}

function stripSite(site: SiteItem): SiteItem {
  return {
    domain: site.domain,
    displayName: site.displayName,
    isBlocked: site.isBlocked,
    category: site.category,
    isCustom: site.isCustom,
  };
}

// --- Merged buckets (groups) -------------------------------------------------

type GroupDraft = {
  groupId: string | null; // null = creating
  name: string;
  limitMinutes: string; // free text; "" = no daily limit
  // Parked-limit state: false keeps dailyLimitMinutes but disables it until
  // re-enabled. Undefined means enabled (the default when a limit is set).
  limitEnabled?: boolean;
  members: TargetGroupMember[];
};

/** `"kind:key"` — the identity Convex stores for group members (website keys
 * canonicalized via normalizeSiteKey, app keys only lowercased). */
export function memberKeyOf(member: { targetKind: string; targetKey: string }): string {
  return `${member.targetKind}:${targetKeyFor(member.targetKind, member.targetKey)}`;
}

function groupMemberFromApp(row: { key: string; name: string }): TargetGroupMember {
  return {
    targetKind: "app",
    targetKey: row.key.toLowerCase(),
    targetLabel: row.name,
  };
}

function groupMemberFromSite(site: SiteItem): TargetGroupMember {
  return {
    targetKind: "website",
    targetKey: normalizeSiteKey(site.domain),
    targetLabel: site.displayName || site.domain,
  };
}

// A picker candidate is a group member plus optional device provenance (only
// the server's listKnownTargets carries it, so local-only rows omit it).
type GroupCandidate = TargetGroupMember & { devices?: KnownTargetDevice[] };

/**
 * Picker candidates from every source, deduped by memberKeyOf.
 *
 * Priority: remote `knownTargets` first (all-time, every device), so a target
 * that only ever existed on another device is a first-class candidate and the
 * version carrying device provenance wins the dedupe. Local sources only fill
 * gaps afterwards; draft members go last so a manually typed key that matches
 * nothing else still appears in the list as picked.
 */
export function buildGroupCandidates({
  knownTargets,
  appRows,
  sites,
  usageTargets,
  draftMembers,
}: {
  knownTargets?: KnownTarget[] | null;
  appRows: { key: string; name: string }[];
  sites: SiteItem[];
  usageTargets?:
    | { targetKind: string; targetKey: string; targetLabel: string }[]
    | null;
  draftMembers?: TargetGroupMember[] | null;
}): GroupCandidate[] {
  const map = new Map<string, GroupCandidate>();
  (knownTargets || []).forEach((target) => {
    const member: GroupCandidate = {
      targetKind: target.targetKind,
      targetKey: targetKeyFor(target.targetKind, target.targetKey),
      targetLabel: target.targetLabel,
      devices: target.devices || [],
    };
    map.set(memberKeyOf(member), member);
  });
  const addIfAbsent = (member: GroupCandidate) => {
    const key = memberKeyOf(member);
    if (!map.has(key)) map.set(key, member);
  };
  appRows.forEach((row) => addIfAbsent(groupMemberFromApp(row)));
  sites.forEach((site) => addIfAbsent(groupMemberFromSite(site)));
  (usageTargets || []).forEach((target) => {
    if (target.targetKind === "group") return;
    addIfAbsent({
      targetKind: target.targetKind as "app" | "website",
      targetKey: targetKeyFor(target.targetKind, target.targetKey),
      targetLabel: target.targetLabel,
    });
  });
  (draftMembers || []).forEach((member) => addIfAbsent(member));
  return [...map.values()].sort((a, b) =>
    a.targetLabel.toLowerCase().localeCompare(b.targetLabel.toLowerCase()),
  );
}

/**
 * Manual "add any key by hand" entry. Normalizes exactly like the server
 * (websites drop a leading `www.` and lowercase; apps lowercase) and returns
 * null when nothing usable remains, so whitespace-only input cannot be added.
 */
export function manualMemberFor(
  kind: "app" | "website",
  typed: string,
): TargetGroupMember | null {
  const raw = String(typed || "").trim();
  const targetKey = targetKeyFor(kind, raw);
  if (!targetKey) return null;
  return { targetKind: kind, targetKey, targetLabel: raw || targetKey };
}

/**
 * Add/remove by memberKeyOf identity — the same dedupe the picker and the chip
 * row use, so a manually typed key can never duplicate an existing candidate.
 */
export function toggleMemberInList(
  members: TargetGroupMember[],
  member: TargetGroupMember,
): TargetGroupMember[] {
  const key = memberKeyOf(member);
  return members.some((entry) => memberKeyOf(entry) === key)
    ? members.filter((entry) => memberKeyOf(entry) !== key)
    : [...members, member];
}

/**
 * Maps a usage row to the member handed to `onMerge`. Canonical rows pass
 * through unchanged; the normalization is only a defensive no-op.
 */
export function mergeMemberFromUsageRow(row: {
  targetKind: string;
  targetKey: string;
  targetLabel: string;
}): TargetGroupMember {
  return {
    targetKind: row.targetKind === "website" ? "website" : "app",
    targetKey: targetKeyFor(row.targetKind, row.targetKey),
    targetLabel: row.targetLabel,
  };
}

/** Exact saveGroups validator shape (drops `updatedAt` and unknown fields). */
function groupForSave(group: TargetGroup) {
  return {
    groupId: group.groupId,
    name: group.name,
    category: group.category,
    members: group.members.map((member) => ({
      targetKind: member.targetKind,
      targetKey: member.targetKey,
      targetLabel: member.targetLabel,
    })),
    dailyLimitMinutes: group.dailyLimitMinutes,
    limitEnabled: group.limitEnabled,
  };
}

function loadAutoMergeEnabled(storageKey: string): boolean {
  try {
    return window.localStorage.getItem(storageKey) === "1";
  } catch {
    return false;
  }
}

function loadDismissedAutoMerges(storageKey: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.map(String)) : new Set();
  } catch {
    return new Set();
  }
}

// Real target icons, in resolution order: (1) the curated local pack
// (`packIconFor` over the bundled manifest — exact package/domain/name, then
// brand-token containment), (2) websites fall back to the Google favicon
// service at sz=128, (3) Windows apps fall back to the native `get_app_icon`
// command (resolved by executable basename; Android-synced package names
// simply miss), (4) the letter. All render inside the existing .letter-icon
// box so row layout never shifts; the letter sits behind the <img> and hides
// once it loads (transparent SVG artwork would otherwise let it peek
// through), and a failed <img> hides itself (is-failed) and leaves the
// letter visible.
const appIconCache = new Map<string, string | null>();
const appIconInFlight = new Map<string, Promise<string | null>>();

function loadAppIcon(key: string): Promise<string | null> {
  const cached = appIconCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = appIconInFlight.get(key);
  if (pending) return pending;
  const promise = (async (): Promise<string | null> => {
    try {
      const value: unknown = await invoke("get_app_icon", { appId: key });
      const url =
        typeof value === "string" && value.startsWith("data:") ? value : null;
      appIconCache.set(key, url);
      return url;
    } catch {
      appIconCache.set(key, null);
      return null;
    } finally {
      appIconInFlight.delete(key);
    }
  })();
  appIconInFlight.set(key, promise);
  return promise;
}

function useAppIcon(key: string | null | undefined): string | null {
  const normalized = key ? key.toLowerCase() : null;
  const [iconUrl, setIconUrl] = useState<string | null>(() =>
    normalized ? appIconCache.get(normalized) ?? null : null,
  );
  useEffect(() => {
    if (!normalized) {
      setIconUrl(null);
      return;
    }
    setIconUrl(appIconCache.get(normalized) ?? null);
    if (appIconCache.has(normalized)) return;
    let alive = true;
    loadAppIcon(normalized)
      .then((url) => {
        if (alive) setIconUrl(url);
      })
      .catch(() => {
        if (alive) setIconUrl(null);
      });
    return () => {
      alive = false;
    };
  }, [normalized]);
  return iconUrl;
}

function TargetIcon({
  kind,
  iconKey,
  label,
  groupName,
  memberIcons,
}: {
  kind: "app" | "website";
  iconKey: string;
  label: string;
  /** Group rows only: pack lookup tries the group name first… */
  groupName?: string;
  /** …then each member in order (first pack hit wins). */
  memberIcons?: Array<{ kind: "app" | "website"; iconKey: string; label: string }>;
}) {
  let packFile: string | null = null;
  if (groupName) {
    packFile = packIconFor({ kind: "app", key: "", name: groupName });
    if (!packFile && memberIcons) {
      for (const member of memberIcons) {
        packFile = packIconFor({
          kind: member.kind,
          key: member.iconKey,
          name: member.label,
          domain: member.kind === "website" ? member.iconKey : undefined,
        });
        if (packFile) break;
      }
    }
  }
  if (!packFile) {
    packFile = packIconFor({
      kind,
      key: iconKey,
      name: label,
      domain: kind === "website" ? iconKey : undefined,
    });
  }
  // The native exe-icon hook only runs when the pack missed, so pack-hit
  // apps never pay an invoke round-trip.
  const appIconUrl = useAppIcon(kind === "app" && !packFile ? iconKey : null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const domain = kind === "website" ? normalizeSiteKey(iconKey) : "";
  const packSrc = packFile ? packIconUrlFor(packFile) : null;
  const src =
    packSrc ??
    (kind === "website"
      ? domain
        ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`
        : null
      : appIconUrl);
  const srcKey = src !== null ? `${kind}:${src}` : null;
  const failed = src !== null && failedKey === srcKey;
  // The letter sits behind the <img> only until the image actually loads:
  // pack SVGs are transparent outside the glyph, so a still-visible letter
  // would peek through/beside the artwork. Keyed by src like `failed`, so a
  // new source (e.g. the exe icon arriving after the pack miss) re-shows the
  // letter until that source loads too.
  const loaded = src !== null && !failed && loadedKey === srcKey;
  return (
    <span className="letter-icon target-icon" aria-hidden="true">
      <span className={`target-icon-letter${loaded ? " is-hidden" : ""}`}>
        {(label || iconKey || "?").charAt(0).toUpperCase()}
      </span>
      {src && (
        <img
          className={`target-icon-img${failed ? " is-failed" : ""}`}
          src={src}
          alt=""
          width={30}
          height={30}
          draggable={false}
          onLoad={() => setLoadedKey(srcKey)}
          onError={() => setFailedKey(srcKey)}
        />
      )}
    </span>
  );
}

const BoundaryAppRowItem = memo(function BoundaryAppRowItem({
  row,
  selectMode,
  picked,
  ownerName,
  strictActive,
  onToggleSelect,
  onToggleApp,
}: {
  row: BoundaryAppRow;
  selectMode: boolean;
  picked: boolean;
  ownerName?: string;
  strictActive: boolean;
  onToggleSelect: (row: BoundaryAppRow) => void;
  onToggleApp: (row: BoundaryAppRow) => void;
}) {
  return (
    <article className={`boundary-row ${selectMode ? "selecting" : ""}`}>
      {selectMode && (
        <button
          type="button"
          className={`pick-box ${picked ? "selected" : ""}`}
          aria-pressed={picked}
          disabled={Boolean(ownerName)}
          title={
            ownerName
              ? `Already in ${ownerName} — remove it there first`
              : `Select ${row.name} for merging`
          }
          aria-label={`Select ${row.name} for merging`}
          onClick={() => onToggleSelect(row)}
        >
          <Icon name="check" size={14} />
        </button>
      )}
      <TargetIcon kind="app" iconKey={row.key} label={row.name} />
      <div>
        <strong>{row.name}</strong>
        <p>
          <span className="category-label">{row.category}</span> ·{" "}
          {row.source === "windows"
            ? "Observed on this PC"
            : "Synced from Android"}
        </p>
      </div>
      {row.permanent && <span className="permanent-badge">Permanent</span>}
      <span className="boundary-row-usage">{fmt(row.minutes * 60)}</span>
      <button
        type="button"
        className={`switch ${row.isBlocked ? "on" : ""} ${row.permanent ? "permanent" : ""}`}
        disabled={strictActive && row.isBlocked}
        aria-disabled={row.permanent || undefined}
        title={
          row.permanent
            ? "Permanent blocks cannot be removed in FocusLock."
            : undefined
        }
        onClick={() => onToggleApp(row)}
        aria-label={
          row.permanent
            ? `${row.name} is permanently blocked`
            : `${row.isBlocked ? "Allow" : "Block"} ${row.name}`
        }
      >
        <span />
      </button>
    </article>
  );
});

const BoundarySiteRowItem = memo(function BoundarySiteRowItem({
  site,
  minutesSeconds,
  selectMode,
  picked,
  ownerName,
  strictActive,
  onToggleSelect,
  onDeleteSite,
  onToggleSite,
}: {
  site: SiteItem;
  minutesSeconds: number;
  selectMode: boolean;
  picked: boolean;
  ownerName?: string;
  strictActive: boolean;
  onToggleSelect: (site: SiteItem) => void;
  onDeleteSite: (site: SiteItem) => void;
  onToggleSite: (site: SiteItem) => void;
}) {
  return (
    <article className={`boundary-row ${selectMode ? "selecting" : ""}`}>
      {selectMode && (
        <button
          type="button"
          className={`pick-box ${picked ? "selected" : ""}`}
          aria-pressed={picked}
          disabled={Boolean(ownerName)}
          title={
            ownerName
              ? `Already in ${ownerName} — remove it there first`
              : `Select ${site.domain} for merging`
          }
          aria-label={`Select ${site.domain} for merging`}
          onClick={() => onToggleSelect(site)}
        >
          <Icon name="check" size={14} />
        </button>
      )}
      <TargetIcon
        kind="website"
        iconKey={site.domain}
        label={site.displayName || site.domain}
      />
      <div>
        <strong>{site.displayName || site.domain}</strong>
        <p>
          <span className="category-label">{site.permanent ? "Permanent" : site.category}</span> ·{" "}
          {site.domain}
        </p>
      </div>
      {site.isCustom && !site.permanent && (
        <button
          type="button"
          className="site-delete"
          disabled={strictActive}
          onClick={() => onDeleteSite(site)}
          aria-label={`Remove ${site.domain}`}
        >
          ×
        </button>
      )}
      <span className="boundary-row-usage">{fmt(minutesSeconds)}</span>
      <button
        type="button"
        className={`switch ${site.isBlocked ? "on" : ""} ${site.permanent ? "permanent" : ""}`}
        disabled={(strictActive && site.isBlocked) || site.permanent}
        onClick={() => onToggleSite(site)}
        aria-label={`${site.isBlocked ? "Allow" : "Block"} ${site.domain}`}
      >
        <span />
      </button>
    </article>
  );
});

const BoundariesPage = memo(function BoundariesPage({
  dashboard,
  snapshot,
  nativeUsage: nativeUsageProp,
  usage,
  todayUsage,
  todayKey,
  accountKey,
  boundariesLock = false,
  knownTargets,
  frog,
  permanentTargets = [],
  initialDraftMembers,
  mergeSourceLabel,
  onInitialDraftConsumed,
}: any) {
  const saveApps = useDurableMutation(api.focus.saveBlockedApps);
  const saveSites = useDurableMutation(api.focus.saveBlockedWebsites);
  const saveSite = useDurableMutation(api.focus.setBlockedWebsite);
  const saveGroups = useDurableMutation(syncApi.saveGroups);
  const apps: AppItem[] = dashboard?.apps || [];
  const permanentWebsites = useMemo(() => new Map<string, string>(
    (dashboard?.permanentBlocks || [])
      .filter((target: any) => target?.targetKind === "website")
      .map((target: any) => [normalizeSiteKey(target.targetKey), String(target.targetLabel || target.targetKey)] as const)
      .filter(([key]: [string, string]) => Boolean(key)),
  ), [dashboard?.permanentBlocks]);

  // Optimistic overrides eliminate global row dimming and wait-before-flip jank
  // when toggling switches or deleting sites.
  const [optimisticApps, setOptimisticApps] = useState<Record<string, boolean>>({});
  const optimisticAppsRef = useRef(optimisticApps);
  optimisticAppsRef.current = optimisticApps;
  const inFlightAppKeysRef = useRef(new Map<string, number>());
  const appWriteQueueRef = useRef(Promise.resolve());

  const [optimisticSites, setOptimisticSites] = useState<Record<string, boolean>>({});
  const optimisticSitesRef = useRef(optimisticSites);
  optimisticSitesRef.current = optimisticSites;
  const [optimisticDeletedSites, setOptimisticDeletedSites] = useState<Record<string, boolean>>({});
  const inFlightSiteKeysRef = useRef(new Map<string, number>());
  const siteWriteQueueRef = useRef(Promise.resolve());

  const serverAppsRef = useRef(apps);
  serverAppsRef.current = apps;

  const sites: SiteItem[] = useMemo(() => {
    const rows = new Map<string, SiteItem>();
    (dashboard?.sites || []).forEach((site: SiteItem) => {
      const key = normalizeSiteKey(site.domain);
      if (optimisticDeletedSites[key]) return;
      const accountLabel = permanentWebsites.get(key);
      const base = accountLabel
        ? { ...site, displayName: site.displayName || accountLabel, isBlocked: true, permanent: true }
        : site;
      const hasOverride = !base.permanent && Object.prototype.hasOwnProperty.call(optimisticSites, key);
      rows.set(key, hasOverride ? { ...base, isBlocked: optimisticSites[key] } : base);
    });
    for (const [domain, displayName] of permanentWebsites) {
      if (!rows.has(domain)) {
        rows.set(domain, {
          domain,
          displayName,
          isBlocked: true,
          category: "Permanent",
          permanent: true,
          accountPermanent: true,
        });
      }
    }
    return [...rows.values()].sort((a, b) => {
      const left = (a.displayName || a.domain).toLowerCase();
      const right = (b.displayName || b.domain).toLowerCase();
      return left.localeCompare(right) || a.domain.localeCompare(b.domain);
    });
  }, [dashboard?.sites, permanentWebsites, optimisticSites, optimisticDeletedSites]);
  const strictActive = useStrictActive(Boolean(dashboard?.prefs?.strictMode), dashboard?.prefs?.strictEndsAt);
  // Full group list (editable source of truth). The range summary below only
  // supplies tracked seconds; listGroups keeps groups that have zero usage.
  const remoteGroups: TargetGroup[] | undefined = useQuery(
    syncApi.listGroups,
    EMPTY_ARGS,
  ) as any;
  const groups: TargetGroup[] = remoteGroups || EMPTY_GROUPS;

  // Boundaries columns: Groups first, then Applications and Websites. At wide
  // widths all three columns show side by side and this only picks the narrow
  // active column (merge-select mode overrides it, see .boundaries-columns).
  const [kind, setKind] = useState<"groups" | "apps" | "sites">("groups");
  const [appQ, setAppQ] = useState("");
  const [appDebouncedQ, setAppDebouncedQ] = useState("");
  const [appCategory, setAppCategory] = useState("All");
  const [siteQ, setSiteQ] = useState("");
  const [siteDebouncedQ, setSiteDebouncedQ] = useState("");
  const [siteCategory, setSiteCategory] = useState("All");
  const [detailGroupId, setDetailGroupId] = useState<string | null>(null);
  const [showSystem, setShowSystem] = useState(false);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [groupBusy, setGroupBusy] = useState(false);
  const [toast, setToast] = useState<{ text: string; tone?: "info" | "warn" } | null>(null);
  const [showAddSite, setShowAddSite] = useState(false);
  const [siteInput, setSiteInput] = useState("");
  const [siteError, setSiteError] = useState<string | null>(null);
  // Groups: draft dialog (create when groupId is null) and merge multi-select.
  const [groupDraft, setGroupDraft] = useState<GroupDraft | null>(null);
  const [groupError, setGroupError] = useState<string | null>(null);
  const [pickerQuery, setPickerQuery] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [selectedMembers, setSelectedMembers] = useState<TargetGroupMember[]>([]);
  // Manual "add any key" entry inside the picker area (kind + raw key).
  const [manualKind, setManualKind] = useState<"app" | "website">("app");
  const [manualKey, setManualKey] = useState("");
  // Context line for a draft opened via the Focus page's "Merge…" action.
  const [mergeNote, setMergeNote] = useState<string | null>(null);

  const autoMergePrefKey = accountKey
    ? `focuslock.automerge.enabled:${accountKey}`
    : "focuslock.automerge.enabled";
  const dismissedStorageKey = accountKey
    ? `focuslock.automerge.dismissed:${accountKey}`
    : "focuslock.automerge.dismissed";
  const [autoMergeEnabled, setAutoMergeEnabled] = useState(() =>
    loadAutoMergeEnabled(autoMergePrefKey),
  );
  const [dismissedSignatures, setDismissedSignatures] = useState<Set<string>>(() =>
    loadDismissedAutoMerges(dismissedStorageKey),
  );
  const lastAutoMergedSigRef = useRef("");

  useEffect(() => {
    setAutoMergeEnabled(loadAutoMergeEnabled(autoMergePrefKey));
  }, [autoMergePrefKey]);

  useEffect(() => {
    setDismissedSignatures(loadDismissedAutoMerges(dismissedStorageKey));
  }, [dismissedStorageKey]);

  const showNotice = useCallback((text: string, tone: "info" | "warn" = "info") => {
    setToast({ text, tone });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(id);
  }, [toast]);

  // Clear optimistic app overrides once Convex pushes the matching state.
  useEffect(() => {
    setOptimisticApps((current) => {
      const keys = Object.keys(current);
      if (!keys.length) return current;
      const serverByKey = new Map(
        apps.map((a) => [a.packageName, a.isBlocked] as const),
      );
      let changed = false;
      const next = { ...current };
      for (const key of keys) {
        if ((inFlightAppKeysRef.current.get(key) || 0) > 0) continue;
        if (serverByKey.get(key) === next[key]) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [apps]);

  // Clear optimistic site overrides once Convex pushes the matching state.
  useEffect(() => {
    const rawSites: SiteItem[] = dashboard?.sites || [];
    setOptimisticSites((current) => {
      const keys = Object.keys(current);
      if (!keys.length) return current;
      const serverByKey = new Map(
        rawSites.map((s) => [normalizeSiteKey(s.domain), s.isBlocked] as const),
      );
      let changed = false;
      const next = { ...current };
      for (const key of keys) {
        if ((inFlightSiteKeysRef.current.get(key) || 0) > 0) continue;
        if (serverByKey.get(key) === next[key]) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : current;
    });
    setOptimisticDeletedSites((current) => {
      const keys = Object.keys(current);
      if (!keys.length) return current;
      const serverKeys = new Set(rawSites.map((s) => normalizeSiteKey(s.domain)));
      let changed = false;
      const next = { ...current };
      for (const key of keys) {
        if ((inFlightSiteKeysRef.current.get(key) || 0) > 0) continue;
        if (!serverKeys.has(key)) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, [dashboard?.sites]);

  const selectionKeys = useMemo(
    () => new Set(selectedMembers.map(memberKeyOf)),
    [selectedMembers],
  );

  function toggleMemberSelection(member: TargetGroupMember) {
    const key = memberKeyOf(member);
    setSelectedMembers((current) =>
      current.some((entry) => memberKeyOf(entry) === key)
        ? current.filter((entry) => memberKeyOf(entry) !== key)
        : [...current, member],
    );
  }

  function openCreateGroup(members: TargetGroupMember[] = []) {
    setGroupError(null);
    setPickerQuery("");
    setMergeNote(null);
    setGroupDraft({
      groupId: null,
      name: "",
      limitMinutes: "",
      limitEnabled: true,
      members: members.map((member) => ({ ...member })),
    });
  }

  function openEditGroup(group: TargetGroup) {
    if (!guardUnlock(false)) return;
    setGroupError(null);
    setPickerQuery("");
    setMergeNote(null);
    setGroupDraft({
      groupId: group.groupId,
      name: group.name,
      limitMinutes: group.dailyLimitMinutes
        ? String(group.dailyLimitMinutes)
        : "",
      // Seed the parked state so editing a group never silently re-enables a
      // paused limit; a stored limit defaults to enabled when unset.
      limitEnabled: group.dailyLimitMinutes
        ? group.limitEnabled !== false
        : group.limitEnabled,
      members: group.members.map((member) => ({ ...member })),
    });
  }

  function toggleDraftMember(member: TargetGroupMember) {
    setGroupDraft((draft) =>
      draft
        ? { ...draft, members: toggleMemberInList(draft.members, member) }
        : draft,
    );
    setGroupError(null);
  }

  // Manual entry: normalize the typed key and toggle it in like any candidate,
  // so a target that is only visible on another device can still be merged.
  function submitManualMember() {
    const member = manualMemberFor(manualKind, manualKey);
    if (!member) return;
    toggleDraftMember(member);
    setManualKey("");
  }

  // The Focus page's "Merge…" action parks one target in DesktopApp and
  // switches here. Open the create dialog pre-filled with it, show which view
  // it came from, and clear the handoff immediately so closing the dialog
  // never re-opens it. openCreateGroup is recreated per render and must not be
  // a dependency.
  useEffect(() => {
    if (!initialDraftMembers?.length) return;
    openCreateGroup(initialDraftMembers);
    setMergeNote(mergeSourceLabel || null);
    onInitialDraftConsumed?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDraftMembers, mergeSourceLabel, onInitialDraftConsumed]);

  function rememberDismissedSignatures(signatures: string[]) {
    if (!signatures.length) return;
    setDismissedSignatures((current) => {
      const next = new Set(current);
      signatures.forEach((sig) => next.add(sig));
      try {
        window.localStorage.setItem(
          dismissedStorageKey,
          JSON.stringify([...next]),
        );
      } catch {
        // Ignore localStorage quota/private mode errors.
      }
      return next;
    });
  }

  function dismissAutoMerge(suggestion: AutoMergeSuggestion) {
    rememberDismissedSignatures([suggestion.signature]);
    showNotice(`Dismissed ${suggestion.name} auto-merge suggestion.`);
  }

  function toggleAutoMergeEnabled() {
    setAutoMergeEnabled((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(autoMergePrefKey, next ? "1" : "0");
      } catch {
        // Ignore storage failures.
      }
      if (!next) {
        showNotice("Automatic matching paused.");
      } else if (!autoMergeSuggestions.length) {
        showNotice("Auto-merge enabled — new matching apps and sites will merge automatically.");
      }
      return next;
    });
  }

  // Full-replace save: always send the whole list with a fresh updatedAt.
  async function persistGroups(next: TargetGroup[], message: string) {
    if (!guardUnlock(false)) return;
    setGroupBusy(true);
    setGroupError(null);
    try {
      const result = (await saveGroups({
        groups: next.map(groupForSave),
        updatedAt: Date.now(),
      })) as { applied?: boolean } | undefined;
      if (result && result.applied === false) {
        // Another device wrote newer data. listGroups is reactive, so the list
        // has already reloaded — surface it without blocking.
        showNotice("Updated on another device — reloaded.", "warn");
        setGroupDraft(null);
        return;
      }
      showNotice(message);
      setGroupDraft(null);
      setSelectedMembers([]);
    } catch (e) {
      setGroupError(`Couldn't save groups: ${String(e)}`);
      showNotice(`Couldn't save groups: ${String(e)}`, "warn");
    } finally {
      setGroupBusy(false);
    }
  }

  async function applyAutoMerges(targets: AutoMergeSuggestion[]) {
    if (!targets.length || groupBusy || strictActive) return;
    const next = applyAutoMergeToGroups(groups, targets);
    if (next.length === groups.length && next.every((g, i) => g.members.length === groups[i].members.length)) {
      return;
    }
    const label =
      targets.length === 1
        ? `Auto-merged ${targets[0].name}.`
        : `Auto-merged ${targets.length} matching groups.`;
    await persistGroups(next, label);
  }

  async function submitGroup() {
    if (!groupDraft) return;
    const name = groupDraft.name.trim();
    if (!name) {
      setGroupError("Give the group a name.");
      return;
    }
    // A target may live in only one group, so drop members already claimed by
    // another group (they were disabled in the picker; this is a stale-data
    // guard). Mirrors the server canonicalization.
    const available = groupDraft.members.filter((member) => {
      const owner = memberOwnerByKey.get(memberKeyOf(member));
      return !owner || owner.groupId === groupDraft.groupId;
    });
    if (available.length < 2) {
      setGroupError(
        available.length < groupDraft.members.length
          ? "Some members already belong to another group — pick at least 2 available members."
          : "Pick at least 2 members to merge.",
      );
      return;
    }
    const rawLimit = groupDraft.limitMinutes.trim();
    let dailyLimitMinutes: number | undefined;
    if (rawLimit) {
      const parsed = Number(rawLimit);
      if (!Number.isFinite(parsed) || Math.floor(parsed) !== parsed || parsed < 1 || parsed > 1440) {
        setGroupError("Daily limit must be a whole number of minutes between 1 and 1440 (or leave blank).");
        return;
      }
      dailyLimitMinutes = parsed;
    }
    const entry: TargetGroup = {
      groupId:
        groupDraft.groupId ||
        (window.crypto?.randomUUID
          ? `group-${window.crypto.randomUUID()}`
          : `group-${Date.now().toString(36)}`),
      name,
      members: available,
      dailyLimitMinutes,
      limitEnabled:
        dailyLimitMinutes !== undefined
          ? groupDraft.limitEnabled !== false
          : undefined,
    };
    const editing = Boolean(groupDraft.groupId);
    const next = editing
      ? groups.map((group) =>
          group.groupId === groupDraft.groupId ? entry : group,
        )
      : [...groups, entry];
    await persistGroups(next, editing ? `Updated ${name}.` : `Created ${name}.`);
  }

  function deleteGroup(group: TargetGroup) {
    // Remember if this deleted group matched a service so Auto-merge won't resurrect it.
    const matchingSuggestions = findAutoMergeSuggestions({
      candidates: group.members || [],
      groups: [],
    });
    if (matchingSuggestions.length) {
      rememberDismissedSignatures(matchingSuggestions.map((s) => s.signature));
    }
    void persistGroups(
      groups.filter((item) => item.groupId !== group.groupId),
      `Deleted ${group.name}.`,
    );
  }

  // Group stats and limit badges follow today (daily limits are daily), not the
  // Focus range selector; the range summary is the fallback while today's
  // summary is still loading.
  const statsSummary = todayUsage?.groups?.length ? todayUsage : usage;

  // Tracked seconds per member, from today's (or range) usage summary.
  const trackedSecondsByMember = useMemo(() => {
    const map = new Map<string, number>();
    (statsSummary?.groups || []).forEach((group: any) => {
      (group.members || []).forEach((member: any) =>
        map.set(memberKeyOf(member), member.trackedSeconds || 0),
      );
    });
    (statsSummary?.groupedTargets || []).forEach((target: any) => {
      if (target.targetKind === "group") return;
      const key = memberKeyOf(target);
      if (!map.has(key)) map.set(key, target.trackedSeconds || 0);
    });
    return map;
  }, [statsSummary]);

  const groupSummaryById = useMemo(() => {
    const map = new Map<string, any>();
    (statsSummary?.groups || []).forEach((group: any) =>
      map.set(group.groupId, group),
    );
    return map;
  }, [statsSummary]);

  // Which group already owns a target — the server allows at most one.
  const memberOwnerByKey = useMemo(() => {
    const map = new Map<string, { groupId: string; name: string }>();
    groups.forEach((group) => {
      (group.members || []).forEach((member) =>
        map.set(memberKeyOf(member), {
          groupId: group.groupId,
          name: group.name,
        }),
      );
    });
    return map;
  }, [groups]);

  // Debounced (250ms) searches so typing never re-filters a list per keystroke.
  useEffect(() => {
    const id = window.setTimeout(() => setAppDebouncedQ(appQ), 250);
    return () => window.clearTimeout(id);
  }, [appQ]);

  useEffect(() => {
    const id = window.setTimeout(() => setSiteDebouncedQ(siteQ), 250);
    return () => window.clearTimeout(id);
  }, [siteQ]);

  const nativeUsage: NativeUsage[] = nativeUsageProp ?? snapshot?.usage ?? EMPTY_USAGE;

  const permanentSet = useMemo(
    () =>
      new Set(
        (permanentTargets || [])
          .map((id: string) => targetKeyFor("app", id))
          .filter(Boolean),
      ),
    [permanentTargets],
  );

  const appRows: BoundaryAppRow[] = useMemo(() => {
    const today = todayKey || localDate();
    const minutes = new Map<string, number>();
    nativeUsage
      .filter((u: NativeUsage) => !u.browserDomain)
      .forEach((u: NativeUsage) => {
        if (u.date !== today) return;
        const normKey = targetKeyFor("app", u.appId);
        if (!normKey) return;
        minutes.set(normKey, (minutes.get(normKey) || 0) + u.activeSeconds);
      });
    const byKey = new Map<string, BoundaryAppRow>();
    // 1. Apps the Windows tracker actually observed, with real minutes today.
    nativeUsage
      .filter((u: NativeUsage) => !u.browserDomain)
      .forEach((u: NativeUsage) => {
        const normKey = targetKeyFor("app", u.appId);
        if (!normKey) return;
        byKey.set(normKey, {
          key: u.appId,
          name: u.appName,
          category: "Windows",
          isBlocked: false,
          minutes: Math.round((minutes.get(normKey) || 0) / 60),
          source: "windows",
          native: true,
          system: false,
          permanent: false,
        });
      });
    // 2. Synced selections from Android/Convex override observation metadata.
    apps.forEach((a) => {
      const normKey = targetKeyFor("app", a.packageName);
      if (!normKey) return;
      const existing = byKey.get(normKey);
      byKey.set(normKey, {
        key: a.packageName,
        name: a.appName,
        category: a.category || existing?.category || "Apps",
        isBlocked: a.isBlocked,
        minutes: existing?.minutes ?? 0,
        source: existing ? "windows" : "android",
        native: Boolean(existing),
        system: false,
        permanent: false,
      });
    });
    // Anything seen only once on Windows with no time today is system/idle noise.
    const known = new Set(apps.map((a) => targetKeyFor("app", a.packageName)).filter(Boolean));
    byKey.forEach((row, normKey) => {
      if (!known.has(normKey) && row.minutes === 0) row.system = true;
    });
    const rows = [...byKey.values()];
    rows.forEach((row) => {
      const normKey = targetKeyFor("app", row.key);
      if (normKey && permanentSet.has(normKey)) {
        // Rust unions permanent ids back into every payload, so the row must
        // never render as removable: that would contradict enforcement.
        row.isBlocked = true;
        row.permanent = true;
        return;
      }
      if (Object.prototype.hasOwnProperty.call(optimisticApps, row.key)) {
        row.isBlocked = optimisticApps[row.key];
      }
    });
    return rows.sort((a, b) =>
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
    );
  }, [apps, nativeUsage, permanentSet, todayKey, optimisticApps]);

  const siteMinutes = useMemo(() => {
    const today = todayKey || localDate();
    const map = new Map<string, number>();
    nativeUsage
      .filter((u: NativeUsage) => Boolean(u.browserDomain))
      .forEach((u: NativeUsage) => {
        if (u.date !== today || !u.browserDomain) return;
        const key = normalizeSiteKey(u.browserDomain);
        map.set(key, (map.get(key) || 0) + u.activeSeconds);
      });
    return map;
  }, [nativeUsage, todayKey]);

  const appCategories = useMemo(() => {
    const distinct = [...new Set(appRows.map((row) => row.category).filter(Boolean))].sort();
    return ["All", "Blocked", ...distinct];
  }, [appRows]);

  const siteCategories = useMemo(() => {
    const distinct = [...new Set(sites.map((site) => site.category).filter(Boolean))].sort();
    return ["All", "Blocked", ...distinct];
  }, [sites]);

  // Boundaries order: blocked first, then most usage today, then name.
  // Applied only to these filtered lists — the shared appRows/sites memos
  // keep their alphabetical order for other consumers.
  const filteredApps = useMemo(() => {
    const needle = appDebouncedQ.toLowerCase();
    return appRows
      .filter((row) => {
        const matchesSearch =
          !needle ||
          row.name.toLowerCase().includes(needle) ||
          row.key.toLowerCase().includes(needle);
        const matchesCategory =
          appCategory === "All" ||
          (appCategory === "Blocked" ? row.isBlocked : row.category === appCategory);
        const matchesSystem = showSystem || !row.system || row.isBlocked;
        return matchesSearch && matchesCategory && matchesSystem;
      })
      .sort(
        (a, b) =>
          Number(b.isBlocked) - Number(a.isBlocked) ||
          b.minutes - a.minutes ||
          a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
          a.key.toLowerCase().localeCompare(b.key.toLowerCase()),
      );
  }, [appRows, appDebouncedQ, appCategory, showSystem]);

  const filteredSites = useMemo(() => {
    const needle = siteDebouncedQ.toLowerCase();
    return sites
      .filter((site) => {
        const matchesSearch =
          !needle ||
          site.domain.toLowerCase().includes(needle) ||
          site.displayName.toLowerCase().includes(needle);
        const matchesCategory =
          siteCategory === "All" ||
          (siteCategory === "Blocked" ? site.isBlocked : site.category === siteCategory);
        return matchesSearch && matchesCategory;
      })
      .sort(
        (a, b) =>
          Number(b.isBlocked) - Number(a.isBlocked) ||
          (siteMinutes.get(normalizeSiteKey(b.domain)) || 0) -
            (siteMinutes.get(normalizeSiteKey(a.domain)) || 0) ||
          (a.displayName || a.domain)
            .toLowerCase()
            .localeCompare((b.displayName || b.domain).toLowerCase()) ||
          a.domain.localeCompare(b.domain),
      );
  }, [sites, siteDebouncedQ, siteCategory, siteMinutes]);

  const blockedAppCount = useMemo(
    () => appRows.filter((row) => row.isBlocked).length,
    [appRows],
  );
  const blockedSiteCount = useMemo(
    () => sites.filter((site) => site.isBlocked).length,
    [sites],
  );

  // Picker candidates: every known target from every device (server, all-time)
  // seeded first so remote-only targets carry device provenance, then
  // boundaries apps/sites and the current range summary as local fallbacks.
  const groupCandidates = useMemo(
    () =>
      buildGroupCandidates({
        knownTargets,
        appRows,
        sites,
        usageTargets: usage?.groupedTargets,
        draftMembers: groupDraft?.members,
      }),
    [knownTargets, appRows, sites, usage, groupDraft?.members],
  );

  const autoMergeSuggestions = useMemo(
    () =>
      findAutoMergeSuggestions({
        candidates: groupCandidates,
        groups,
        dismissedSignatures,
      }),
    [groupCandidates, groups, dismissedSignatures],
  );

  useEffect(() => {
    if (!autoMergeEnabled || strictActive || groupBusy || !autoMergeSuggestions.length) {
      return;
    }
    const batchSig = autoMergeSuggestions.map((s) => s.signature).join("|");
    if (batchSig === lastAutoMergedSigRef.current) return;
    lastAutoMergedSigRef.current = batchSig;
    void applyAutoMerges(autoMergeSuggestions);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoMergeEnabled, strictActive, groupBusy, autoMergeSuggestions]);

  const pickerCandidates = useMemo(() => {
    const needle = pickerQuery.trim().toLowerCase();
    if (!needle) return groupCandidates;
    return groupCandidates.filter(
      (member) =>
        member.targetLabel.toLowerCase().includes(needle) ||
        member.targetKey.toLowerCase().includes(needle) ||
        (member.devices || []).some((device) =>
          device.name.toLowerCase().includes(needle),
        ),
    );
  }, [groupCandidates, pickerQuery]);

  function toAppItems(rows: BoundaryAppRow[]): AppItem[] {
    return rows.map((row) => ({
      packageName: row.key,
      appName: row.name,
      isBlocked: row.isBlocked,
      category: row.category,
    }));
  }

  function changeKind(next: "groups" | "apps" | "sites") {
    setKind(next);
    setToast(null);
  }

  // Strict Mode freezes boundary weakening, while still allowing new protections.
  // Boundaries Lock has the same removal/unblocking restriction when ON.
  function guardUnlock(isUnblocking: boolean): boolean {
    if ((strictActive || boundariesLock) && isUnblocking) {
      showNotice(
        strictActive
          ? "Strict Mode lets you add protections, but existing boundaries stay blocked until the commitment ends."
          : "Boundaries Lock is ON — turn it off in Settings to change this.",
        "warn",
      );
      return false;
    }
    return true;
  }
  async function applyNative(nextApps: BoundaryAppRow[], nextSites: SiteItem[]) {
    if (!tauriAvailable()) return;
    // Send the SAME union the enforcement effect sends (dashboard blocks +
    // exhausted limits/groups + the frog hard lock), with the in-flight toggle
    // folded into the dashboard shape. A base-only payload here replaced Rust's
    // blocked-target set and transiently dropped over-limit groups/frog targets
    // until the next snapshot tick (~5s).
    const { targets, reasons } = evaluateBlockedTargets({
      dashboard: {
        ...(dashboard || {}),
        apps: toAppItems(nextApps),
        sites: nextSites.map(stripSite),
      },
      groups,
      summary: todayUsage,
      usage: nativeUsage,
      frog,
      permanentAppIds: permanentTargets,
    });
    await invoke("set_blocked_targets", { targets, reasons }).catch(() => undefined);
  }

  function persistApps(toggled: BoundaryAppRow[], nextApps: BoundaryAppRow[], message: string) {
    if (!guardUnlock(false)) return Promise.resolve();
    const touchedKeys = toggled.map((row) => row.key);
    setOptimisticApps((current) => {
      const next = { ...current };
      toggled.forEach((row) => {
        next[row.key] = row.isBlocked;
      });
      return next;
    });
    touchedKeys.forEach((key) => {
      inFlightAppKeysRef.current.set(
        key,
        (inFlightAppKeysRef.current.get(key) || 0) + 1,
      );
    });
    showNotice(message);

    const job = appWriteQueueRef.current.then(async () => {
      try {
        // Merge any concurrent optimistic overrides into the upload payload so
        // rapid clicks on different apps never clobber an earlier pending click.
        const latestOverrides = optimisticAppsRef.current;
        const effectiveToggled = toggled.map((row) => ({
          ...row,
          isBlocked: Object.prototype.hasOwnProperty.call(latestOverrides, row.key)
            ? latestOverrides[row.key]
            : row.isBlocked,
        }));
        const extraPending = nextApps
          .filter(
            (row) =>
              !row.permanent &&
              Object.prototype.hasOwnProperty.call(latestOverrides, row.key) &&
              !toggled.some((item) => item.key === row.key),
          )
          .map((row) => ({ ...row, isBlocked: latestOverrides[row.key] }));
        const result = await saveApps({
          apps: serverAppsForUpload(serverAppsRef.current, [
            ...toAppItems(extraPending),
            ...toAppItems(effectiveToggled),
          ]),
          updatedAt: Date.now(),
        });
        if (result?.applied === false) {
          throw new Error("Another device updated your app boundaries. Reload and retry.");
        }
        await applyNative(nextApps, sites);
      } catch (e) {
        setOptimisticApps((current) => {
          const next = { ...current };
          touchedKeys.forEach((key) => {
            if ((inFlightAppKeysRef.current.get(key) || 0) <= 1) {
              delete next[key];
            }
          });
          return next;
        });
        showNotice(`Couldn't save changes: ${String(e)}`, "warn");
      } finally {
        touchedKeys.forEach((key) => {
          const count = (inFlightAppKeysRef.current.get(key) || 1) - 1;
          if (count <= 0) inFlightAppKeysRef.current.delete(key);
          else inFlightAppKeysRef.current.set(key, count);
        });
      }
    });
    appWriteQueueRef.current = job;
    return job;
  }

  function persistSites(
    changedSites: SiteItem[],
    nextSites: SiteItem[],
    message: string,
    removedDomains: string[] = [],
  ) {
    if (!guardUnlock(false)) return Promise.resolve();
    const touchedKeys = [
      ...changedSites.map((s) => normalizeSiteKey(s.domain)),
      ...removedDomains.map(normalizeSiteKey),
    ];
    if (changedSites.length) {
      setOptimisticSites((current) => {
        const next = { ...current };
        changedSites.forEach((site) => {
          next[normalizeSiteKey(site.domain)] = site.isBlocked;
        });
        return next;
      });
    }
    if (removedDomains.length) {
      setOptimisticDeletedSites((current) => {
        const next = { ...current };
        removedDomains.forEach((domain) => {
          next[normalizeSiteKey(domain)] = true;
        });
        return next;
      });
    }
    touchedKeys.forEach((key) => {
      inFlightSiteKeysRef.current.set(
        key,
        (inFlightSiteKeysRef.current.get(key) || 0) + 1,
      );
    });
    showNotice(message);

    const job = siteWriteQueueRef.current.then(async () => {
      try {
        const saveableSites = nextSites.filter((site) => !site.accountPermanent);
        const results = removedDomains.length
          ? [await saveSites({ sites: saveableSites.map(stripSite), updatedAt: Date.now() })]
          : await Promise.all(
              changedSites
                .filter((site) => !site.accountPermanent)
                .map((site) =>
                  saveSite({
                    domain: site.domain,
                    displayName: site.displayName,
                    category: site.category,
                    isBlocked: site.isBlocked,
                    updatedAt: Date.now(),
                  }),
                ),
            );
        if (results.some((result) => result?.applied === false)) {
          throw new Error("Another device updated your websites. Reload and retry.");
        }
        await applyNative(appRows, nextSites);
      } catch (e) {
        if (changedSites.length) {
          setOptimisticSites((current) => {
            const next = { ...current };
            changedSites.forEach((site) => {
              const key = normalizeSiteKey(site.domain);
              if ((inFlightSiteKeysRef.current.get(key) || 0) <= 1) delete next[key];
            });
            return next;
          });
        }
        if (removedDomains.length) {
          setOptimisticDeletedSites((current) => {
            const next = { ...current };
            removedDomains.forEach((domain) => {
              const key = normalizeSiteKey(domain);
              if ((inFlightSiteKeysRef.current.get(key) || 0) <= 1) delete next[key];
            });
            return next;
          });
        }
        showNotice(`Couldn't save changes: ${String(e)}`, "warn");
      } finally {
        touchedKeys.forEach((key) => {
          const count = (inFlightSiteKeysRef.current.get(key) || 1) - 1;
          if (count <= 0) inFlightSiteKeysRef.current.delete(key);
          else inFlightSiteKeysRef.current.set(key, count);
        });
      }
    });
    siteWriteQueueRef.current = job;
    return job;
  }

  // Shared merged-group (bucket) block state, derived from the non-permanent
  // members that resolve to a local row on this desktop. ON iff every
  // resolvable member is blocked; OFF iff none is; MIXED otherwise.
  function groupBlockState(group: TargetGroup) {
    const memberKeys = new Set(
      (group.members || []).map((member) => memberKeyOf(member)),
    );
    const flags: boolean[] = [];
    appRows.forEach((row) => {
      if (!row.permanent && memberKeys.has(memberKeyOf(groupMemberFromApp(row)))) {
        flags.push(row.isBlocked);
      }
    });
    sites.forEach((site) => {
      if (!site.permanent && memberKeys.has(memberKeyOf(groupMemberFromSite(site)))) {
        flags.push(site.isBlocked);
      }
    });
    const allBlocked = flags.length > 0 && flags.every(Boolean);
    const mixed = !allBlocked && flags.some(Boolean);
    return { allBlocked, mixed, resolvable: flags.length };
  }

  // Flip every resolvable non-permanent member of a merged group together,
  // exactly like the category bulk templates below. Blocking is always
  // allowed; unblocking goes through guardUnlock(true) once here (the
  // persist* helpers only re-check guardUnlock(false), so no double guard).
  function toggleGroupBlock(group: TargetGroup, nextBlocked: boolean) {
    if (!nextBlocked && !guardUnlock(true)) return;
    const memberKeys = new Set(
      (group.members || []).map((member) => memberKeyOf(member)),
    );
    const message = nextBlocked
      ? `Blocked merged group "${group.name}".`
      : `Allowed merged group "${group.name}".`;
    // Members with no local row are skipped silently — they are synced from
    // other devices and have no local boundary row to flip on this desktop.
    const appTargets = appRows.filter(
      (row) =>
        !row.permanent &&
        row.isBlocked !== nextBlocked &&
        memberKeys.has(memberKeyOf(groupMemberFromApp(row))),
    );
    const siteTargets = sites.filter(
      (site) =>
        !site.permanent &&
        site.isBlocked !== nextBlocked &&
        memberKeys.has(memberKeyOf(groupMemberFromSite(site))),
    );
    if (!appTargets.length && !siteTargets.length) return;
    if (appTargets.length) {
      const toggled = appTargets.map((row) => ({ ...row, isBlocked: nextBlocked }));
      const toggledKeys = new Set(toggled.map((row) => row.key));
      const nextApps = appRows.map((row) =>
        toggledKeys.has(row.key) ? { ...row, isBlocked: nextBlocked } : row,
      );
      void persistApps(toggled, nextApps, message);
    }
    if (siteTargets.length) {
      const changed = siteTargets.map((site) => ({ ...site, isBlocked: nextBlocked }));
      const changedKeys = new Set(
        changed.map((site) => normalizeSiteKey(site.domain)),
      );
      const nextSites = sites.map((site) =>
        !site.permanent && changedKeys.has(normalizeSiteKey(site.domain))
          ? { ...site, isBlocked: nextBlocked }
          : site,
      );
      void persistSites(changed, nextSites, message);
    }
  }

  const toggleApp = useCallback((row: BoundaryAppRow) => {
    if (row.permanent) {
      // Rust would union the id straight back in; never pretend it can be
      // removed. Mirrors Android's removal feedback.
      showNotice("Permanent blocks cannot be removed in FocusLock.", "warn");
      return;
    }
    // A grouped member's switch drives the whole merged group. The helper
    // owns the guardUnlock(true) check for unblocks, so do not guard here.
    const owner = memberOwnerByKey.get(memberKeyOf(groupMemberFromApp(row)));
    if (owner) {
      const group = groups.find((item) => item.groupId === owner.groupId);
      if (group) {
        toggleGroupBlock(group, !row.isBlocked);
        return;
      }
    }
    if (!guardUnlock(row.isBlocked)) return;
    const toggled = { ...row, isBlocked: !row.isBlocked };
    const nextApps = appRows.map((item) => (item.key === row.key ? toggled : item));
    void persistApps(
      [toggled],
      nextApps,
      `${toggled.isBlocked ? "Blocked" : "Allowed"} ${row.name}.`,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appRows, strictActive, boundariesLock, sites, groups, memberOwnerByKey]);

  const toggleSite = useCallback((site: SiteItem) => {
    if (site.permanent) {
      showNotice("Permanent website blocks cannot be removed in FocusLock.", "warn");
      return;
    }
    // A grouped member's switch drives the whole merged group (see toggleApp).
    const owner = memberOwnerByKey.get(memberKeyOf(groupMemberFromSite(site)));
    if (owner) {
      const group = groups.find((item) => item.groupId === owner.groupId);
      if (group) {
        toggleGroupBlock(group, !site.isBlocked);
        return;
      }
    }
    if (!guardUnlock(site.isBlocked)) return;
    const updated = { ...site, isBlocked: !site.isBlocked };
    const nextSites = sites.map((item) =>
      item.domain === site.domain ? updated : item,
    );
    void persistSites(
      [updated],
      nextSites,
      `${updated.isBlocked ? "Blocked" : "Allowed"} ${site.domain}.`,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sites, strictActive, boundariesLock, appRows, groups, memberOwnerByKey]);

  const handleSelectAppRow = useCallback((row: BoundaryAppRow) => {
    toggleMemberSelection(groupMemberFromApp(row));
  }, []);

  const handleSelectSiteRow = useCallback((site: SiteItem) => {
    toggleMemberSelection(groupMemberFromSite(site));
  }, []);

  async function blockAppsInCategories(cats: string[], label: string) {
    const targets = appRows.filter(
      (row) => cats.includes(row.category) && !row.isBlocked,
    );
    if (!targets.length) {
      showNotice(`No ${label} apps to block.`);
      return;
    }
    const toggled = targets.map((row) => ({ ...row, isBlocked: true }));
    const toggledKeys = new Set(toggled.map((row) => row.key));
    const nextApps = appRows.map((row) =>
      toggledKeys.has(row.key) ? { ...row, isBlocked: true } : row,
    );
    await persistApps(toggled, nextApps, `Blocked ${toggled.length} ${label} app(s).`);
  }

  async function blockSitesInCategories(cats: string[], label: string) {
    const targets = sites.filter(
      (site) => cats.includes(site.category) && !site.isBlocked,
    );
    if (!targets.length) {
      showNotice(`No ${label} websites to block.`);
      return;
    }
    const changed = targets.map((site) => ({ ...site, isBlocked: true }));
    const nextSites = sites.map((site) =>
      cats.includes(site.category) ? { ...site, isBlocked: true } : site,
    );
    await persistSites(changed, nextSites, `Blocked ${targets.length} ${label} site(s).`);
  }

  async function unblockAllApps() {
    if (!guardUnlock(true)) return;
    // Permanent rows stay blocked: the envelope save would otherwise flip
    // `isBlocked` locally until Rust re-merged the id on the next flush.
    const targets = appRows.filter((row) => row.isBlocked && !row.permanent);
    if (!targets.length) {
      showNotice(
        appRows.some((row) => row.permanent)
          ? "Permanent blocks cannot be removed in FocusLock."
          : "No blocked apps to unblock.",
        appRows.some((row) => row.permanent) ? "warn" : "info",
      );
      return;
    }
    const toggled = targets.map((row) => ({ ...row, isBlocked: false }));
    const toggledKeys = new Set(toggled.map((row) => row.key));
    const nextApps = appRows.map((row) =>
      toggledKeys.has(row.key) ? { ...row, isBlocked: false } : row,
    );
    await persistApps(toggled, nextApps, `Unblocked ${toggled.length} app(s).`);
  }

  async function unblockAllSites() {
    if (!guardUnlock(true)) return;
    const targets = sites.filter((site) => site.isBlocked && !site.permanent);
    if (!targets.length) {
      showNotice(
        sites.some((site) => site.permanent)
          ? "Permanent website blocks cannot be removed in FocusLock."
          : "No blocked websites to unblock.",
        sites.some((site) => site.permanent) ? "warn" : "info",
      );
      return;
    }
    const changed = targets.map((site) => ({ ...site, isBlocked: false }));
    const nextSites = sites.map((site) => site.permanent ? site : { ...site, isBlocked: false });
    await persistSites(changed, nextSites, `Unblocked ${targets.length} site(s).`);
  }

  async function submitAddSite() {
    if (dialogBusy) return;
    const normalized = normalizeDomainInput(siteInput);
    if (!normalized) {
      setSiteError("Enter a valid domain, like example.com or a full URL.");
      return;
    }
    if (sites.some((site) => normalizeSiteKey(site.domain) === normalized)) {
      setSiteError("That domain is already in your list.");
      return;
    }
    setDialogBusy(true);
    setSiteError(null);
    try {
      const newSite: SiteItem = {
        domain: normalized,
        displayName: normalized,
        isBlocked: true,
        category: "Custom",
        isCustom: true,
      };
      const nextSites: SiteItem[] = [
        ...sites,
        newSite,
      ];
      // Add only this domain: a stale desktop snapshot must never replace
      // another device's changes or upload synthetic permanent-block rows.
      const result = await saveSite({
        domain: newSite.domain,
        displayName: newSite.displayName,
        isBlocked: newSite.isBlocked,
        category: newSite.category,
        updatedAt: Date.now(),
      });
      if (result?.applied !== true) throw new Error("Your website wasn't confirmed by sync. Refresh and retry.");
      // Clear the picker before handing the new blocked target to Rust. The
      // Windows UI Automation reader can observe an edit control for one more
      // sample while the native payload is being applied; leaving the typed
      // value mounted would make a transient `x.com` look like a navigated
      // browser domain.
      setShowAddSite(false);
      setSiteInput("");
      setSiteError(null);
      setSiteQ("");
      setSiteDebouncedQ("");
      setSiteCategory("All");
      setKind("sites");
      await applyNative(appRows, nextSites);
      showNotice(`Added ${normalized}.`);
    } catch (e) {
      setSiteError(`Couldn't add: ${String(e)}`);
    } finally {
      setDialogBusy(false);
    }
  }

  const deleteSite = useCallback((site: SiteItem) => {
    if (site.permanent) {
      showNotice("Permanent website blocks cannot be removed in FocusLock.", "warn");
      return;
    }
    if (!guardUnlock(true)) return;
    void persistSites(
      [],
      sites.filter((item) => item.domain !== site.domain),
      `Removed ${site.domain}.`,
      [site.domain],
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sites, strictActive, boundariesLock, appRows]);

  // Group detail dialog state, derived live from the group list so Block/Limit
  // toggles inside reflect immediately (and a deleted group closes it).
  const detailGroup = detailGroupId
    ? groups.find((group) => group.groupId === detailGroupId)
    : undefined;
  const detailBlockState = detailGroup
    ? groupBlockState(detailGroup)
    : { allBlocked: false, mixed: false };
  const detailStats = detailGroup
    ? groupSummaryById.get(detailGroup.groupId)
    : undefined;
  const detailLimit = Number(detailGroup?.dailyLimitMinutes) || 0;
  const detailLimitOn = detailLimit > 0 && detailGroup?.limitEnabled !== false;
  const detailUsedSeconds = Number(detailStats?.trackedSeconds) || 0;
  const detailExceeded =
    detailLimitOn && detailUsedSeconds >= detailLimit * 60;

  function detailMemberState(member: TargetGroupMember) {
    const key = memberKeyOf(member);
    if (member.targetKind === "app") {
      const row = appRows.find(
        (item) => memberKeyOf(groupMemberFromApp(item)) === key,
      );
      return row
        ? row.isBlocked
          ? "Blocked"
          : "Allowed"
        : "Not on this device";
    }
    const site = sites.find(
      (item) => memberKeyOf(groupMemberFromSite(item)) === key,
    );
    return site
      ? site.isBlocked
        ? "Blocked"
        : "Allowed"
      : "Not on this device";
  }

  // Groups order mirrors apps/sites: fully-blocked first, then mixed, then
  // unblocked; within a tier, most tracked seconds first, then name.
  const sortedGroups = [...groups].sort((a, b) => {
    const rank = (group: TargetGroup) => {
      const state = groupBlockState(group);
      return state.allBlocked ? 0 : state.mixed ? 1 : 2;
    };
    const seconds = (group: TargetGroup) =>
      Number(groupSummaryById.get(group.groupId)?.trackedSeconds) || 0;
    return (
      rank(a) - rank(b) ||
      seconds(b) - seconds(a) ||
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
      a.groupId.localeCompare(b.groupId)
    );
  });

  return (
    <div className="page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Synced controls</p>
          <h1>Your boundaries</h1>
          <p>
            Choose what waits until after your work. Windows observations and
            Android selections are clearly labelled.
          </p>
        </div>
      </header>

      {(boundariesLock || strictActive) && (
        <p className="boundary-notice lock-notice">
          {strictActive ? "Strict Mode is active — you can add protections, but can't remove or unblock existing boundaries until the commitment ends." : "Boundaries Lock is on — blocked apps and websites can't be removed or unblocked."}
        </p>
      )}

      <div className="segment boundaries-segment">
        <button
          className={kind === "groups" ? "active" : ""}
          onClick={() => changeKind("groups")}
        >
          Groups <span className="tab-count">{groups.length}</span>
        </button>
        <button
          className={kind === "apps" ? "active" : ""}
          onClick={() => changeKind("apps")}
        >
          Applications <span className="tab-count">{blockedAppCount}</span>
        </button>
        <button
          className={kind === "sites" ? "active" : ""}
          onClick={() => changeKind("sites")}
        >
          Websites <span className="tab-count">{blockedSiteCount}</span>
        </button>
      </div>

      {selectMode && (
        <div className="selection-tray">
          <div className="chip-row">
            {selectedMembers.map((member) => (
              <button
                type="button"
                className={`member-chip ${member.targetKind}`}
                key={memberKeyOf(member)}
                title="Remove from selection"
                onClick={() => toggleMemberSelection(member)}
              >
                <Icon
                  name={member.targetKind === "website" ? "globe" : "monitor"}
                  size={14}
                />
                {member.targetLabel} ×
              </button>
            ))}
            {!selectedMembers.length && (
              <span className="selection-hint">
                Tick apps and websites to merge — selection can span both lists.
                At least 2 are required.
              </span>
            )}
          </div>
          <div className="selection-actions">
            <span className="tab-count">{selectedMembers.length}</span>
            <button
              type="button"
              className="secondary-button"
              onClick={() => setSelectMode(false)}
            >
              Done selecting
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={!selectedMembers.length}
              onClick={() => setSelectedMembers([])}
            >
              Clear
            </button>
            <button
              type="button"
              className="primary-button"
              disabled={selectedMembers.length < 2 || groupBusy || strictActive}
              onClick={() => openCreateGroup(selectedMembers)}
            >
              Merge selected
            </button>
          </div>
        </div>
      )}

      <div className={`boundaries-columns ${selectMode ? "selecting" : ""}`}>
        <section
          className="boundary-column"
          data-kind="groups"
          data-active={kind === "groups"}
        >
          <div className="boundary-column-head">
            <div>
              <p className="section-label">Merged buckets</p>
              <h2>Groups</h2>
            </div>
            <div className="group-heading-actions">
              {!selectMode && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setSelectMode(true)}
                >
                  <Icon name="check" />
                  Merge selected
                </button>
              )}
              <button
                type="button"
                className="primary-button"
                disabled={groupBusy || strictActive}
                onClick={() => openCreateGroup()}
              >
                <Icon name="plus" /> New group
              </button>
            </div>
          </div>
          <p className="group-hint">
            Merge an app and a website — or several targets — into one bucket with
            a single daily limit shared across every device. A target can belong to
            one group only.
          </p>

          {(autoMergeSuggestions.length > 0 || autoMergeEnabled) && (
            <div className="auto-merge-panel">
              <div className="auto-merge-head">
                <div>
                  <strong>
                    {autoMergeSuggestions.length > 0
                      ? `${autoMergeSuggestions.length} similar app/website ${
                          autoMergeSuggestions.length === 1 ? "match" : "matches"
                        } found`
                      : "Auto-merge is active"}
                  </strong>
                  <p>
                    {autoMergeSuggestions.length > 0
                      ? "Combine matching apps and websites like Instagram + instagram.com into one shared bucket."
                      : "New matching apps and websites will merge automatically when detected."}
                  </p>
                </div>
                <div className="auto-merge-actions">
                  <label className="auto-merge-toggle">
                    <span>Auto-merge new</span>
                    <button
                      type="button"
                      className={`switch ${autoMergeEnabled ? "on" : ""}`}
                      role="switch"
                      aria-checked={autoMergeEnabled}
                      aria-label="Auto-merge new matching apps and websites"
                      disabled={strictActive}
                      onClick={toggleAutoMergeEnabled}
                    >
                      <span />
                    </button>
                  </label>
                  {autoMergeSuggestions.length > 0 && (
                    <button
                      type="button"
                      className="primary-button"
                      disabled={groupBusy || strictActive}
                      onClick={() => void applyAutoMerges(autoMergeSuggestions)}
                    >
                      <Icon name="check" />
                      {autoMergeSuggestions.length > 1
                        ? `Auto-merge all (${autoMergeSuggestions.length})`
                        : "Auto-merge"}
                    </button>
                  )}
                </div>
              </div>
              {autoMergeSuggestions.length > 0 && (
                <div className="auto-merge-list">
                  {autoMergeSuggestions.map((suggestion) => (
                    <div className="auto-merge-row" key={suggestion.signature}>
                      <div className="auto-merge-copy">
                        <strong>
                          {suggestion.name}
                          {suggestion.targetGroupName && (
                            <span className="merge-badge">
                              add to {suggestion.targetGroupName}
                            </span>
                          )}
                        </strong>
                        <div className="chip-row">
                          {suggestion.members.map((member) => (
                            <span
                              className={`member-chip ${member.targetKind}`}
                              key={memberKeyOf(member)}
                              title={member.targetKey}
                            >
                              <Icon
                                name={
                                  member.targetKind === "website"
                                    ? "globe"
                                    : "monitor"
                                }
                                size={14}
                              />
                              {member.targetLabel}
                            </span>
                          ))}
                        </div>
                      </div>
                      <div className="auto-merge-row-actions">
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={groupBusy || strictActive}
                          onClick={() => void applyAutoMerges([suggestion])}
                        >
                          Merge
                        </button>
                        <button
                          type="button"
                          className="site-delete"
                          onClick={() => dismissAutoMerge(suggestion)}
                          aria-label={`Dismiss ${suggestion.name} auto-merge suggestion`}
                        >
                          ×
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {groups.length ? (
            <div className="boundary-list boundary-group-list">
              {sortedGroups.map((group) => {
                const { allBlocked, mixed } = groupBlockState(group);
                const firstMember = group.members?.[0];
                return (
                  <article
                    className={`boundary-row boundary-group-row ${selectMode ? "selecting" : ""}`}
                    key={group.groupId}
                  >
                    <button
                      type="button"
                      className="boundary-group-row-main"
                      disabled={selectMode}
                      aria-haspopup="dialog"
                      aria-label={`Open ${group.name} details`}
                      onClick={() => setDetailGroupId(group.groupId)}
                    >
                      <TargetIcon
                        kind={
                          firstMember?.targetKind === "website"
                            ? "website"
                            : "app"
                        }
                        iconKey={
                          firstMember
                            ? targetKeyFor(
                                firstMember.targetKind,
                                firstMember.targetKey,
                              )
                            : ""
                        }
                        label={firstMember?.targetLabel || group.name}
                        groupName={group.name}
                        memberIcons={(group.members || []).map((member) => ({
                          kind: (member.targetKind === "website"
                            ? "website"
                            : "app") as "app" | "website",
                          iconKey: targetKeyFor(member.targetKind, member.targetKey),
                          label: member.targetLabel,
                        }))}
                      />
                      <span className="boundary-group-row-copy">
                        <strong>{group.name}</strong>
                        <p>{`Includes ${group.members.length}`}</p>
                      </span>
                    </button>
                    <span className="boundary-row-usage">
                      {fmt(
                        Number(
                          groupSummaryById.get(group.groupId)?.trackedSeconds,
                        ) || 0,
                      )}
                    </span>
                    <button
                      type="button"
                      className={
                        "switch" +
                        (allBlocked ? " on" : "") +
                        (mixed ? " mixed" : "")
                      }
                      role="switch"
                      aria-checked={allBlocked}
                      aria-label={`Block all in ${group.name}`}
                      title={
                        mixed
                          ? `Some members of ${group.name} are blocked — click to block all`
                          : `Block all in ${group.name}`
                      }
                      disabled={selectMode}
                      onClick={() => toggleGroupBlock(group, !allBlocked)}
                    >
                      <span />
                    </button>
                  </article>
                );
              })}
            </div>
          ) : !autoMergeSuggestions.length ? (
            <div className="boundary-list boundary-group-list">
              <EmptyState
                title="No merged buckets yet"
                body="Select apps and websites, then choose Merge selected or New group above to combine an app and a website under one daily limit."
              />
            </div>
          ) : null}
        </section>

        <section
          className="boundary-column"
          data-kind="apps"
          data-active={kind === "apps"}
        >
          <div className="boundary-column-head">
            <h2>Applications</h2>
            <span className="tab-count">{blockedAppCount}</span>
          </div>
          <div className="boundary-toolbar">
            <label className="search">
              <Icon name="search" />
              <input
                value={appQ}
                onChange={(e) => setAppQ(e.target.value)}
                placeholder="Search apps"
                aria-label="Search apps"
              />
              {appQ && (
                <button
                  type="button"
                  className="search-clear"
                  onClick={() => {
                    setAppQ("");
                    setAppDebouncedQ("");
                  }}
                  aria-label="Clear app search"
                >
                  ×
                </button>
              )}
            </label>
          </div>
          <div className="boundary-controls-bar">
            <div className="category-row">
              {appCategories.map((cat) => (
                <button
                  type="button"
                  key={cat}
                  className={`filter-chip ${appCategory === cat ? "active" : ""}`}
                  onClick={() => setAppCategory(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>
            <div className="preset-row">
              <button
                type="button"
                className="preset-chip social"
                onClick={() => blockAppsInCategories(["Social", "Social Media"], "Social")}
              >
                Block All Social
              </button>
              <button
                type="button"
                className="preset-chip video"
                onClick={() =>
                  blockAppsInCategories(["Entertainment", "Video"], "Video")
                }
              >
                Block All Video
              </button>
              <button
                type="button"
                className="preset-chip"
                disabled={boundariesLock || strictActive}
                title={
                  strictActive
                    ? "Strict Mode keeps boundaries until the commitment ends"
                    : boundariesLock
                    ? "Boundaries Lock is ON — turn it off in Settings"
                    : "Unblock every blocked app"
                }
                onClick={() => void unblockAllApps()}
              >
                Unblock All
              </button>
            </div>
          </div>
          <div className="boundary-meta">
            <span>
              {`Showing ${filteredApps.length} of ${appRows.length} apps`}
            </span>
            <div className="system-toggle">
              <span>System</span>
              <button
                type="button"
                className={`switch ${showSystem ? "on" : ""}`}
                role="switch"
                aria-checked={showSystem}
                aria-label="Show system and idle apps"
                title="Desktop has no Android system flag. This hides apps seen only by the Windows tracker with no tracked time today."
                onClick={() => setShowSystem((value) => !value)}
              >
                <span />
              </button>
            </div>
          </div>
          <div className="boundary-list">
            {filteredApps.map((row) => {
              const member = groupMemberFromApp(row);
              const key = memberKeyOf(member);
              const owner = memberOwnerByKey.get(key);
              const picked = selectionKeys.has(key);
              return (
                <BoundaryAppRowItem
                  key={row.key}
                  row={row}
                  selectMode={selectMode}
                  picked={picked}
                  ownerName={owner?.name}
                  strictActive={strictActive}
                  onToggleSelect={handleSelectAppRow}
                  onToggleApp={toggleApp}
                />
              );
            })}
            {!filteredApps.length && (
              <EmptyState
                title="No apps match"
                body="Try a different search or category, or turn on the System toggle."
              />
            )}
          </div>
        </section>

        <section
          className="boundary-column"
          data-kind="sites"
          data-active={kind === "sites"}
        >
          <div className="boundary-column-head">
            <h2>Websites</h2>
            <span className="tab-count">{blockedSiteCount}</span>
          </div>
          <div className="boundary-toolbar">
            <label className="search">
              <Icon name="search" />
              <input
                value={siteQ}
                onChange={(e) => setSiteQ(e.target.value)}
                placeholder="Search websites"
                aria-label="Search websites"
              />
              {siteQ && (
                <button
                  type="button"
                  className="search-clear"
                  onClick={() => {
                    setSiteQ("");
                    setSiteDebouncedQ("");
                  }}
                  aria-label="Clear website search"
                >
                  ×
                </button>
              )}
            </label>
            <button
              type="button"
              className="primary-button add-site-button"
              disabled={dialogBusy}
              title={strictActive ? "Add this website as a blocked boundary during Strict Mode" : undefined}
              onClick={() => {
                setSiteError(null);
                setShowAddSite(true);
              }}
            >
              <Icon name="plus" />
              Add Website
            </button>
          </div>
          <div className="boundary-controls-bar">
            <div className="category-row">
              {siteCategories.map((cat) => (
                <button
                  type="button"
                  key={cat}
                  className={`filter-chip ${siteCategory === cat ? "active" : ""}`}
                  onClick={() => setSiteCategory(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>
            <div className="preset-row">
              <button
                type="button"
                className="preset-chip social"
                onClick={() =>
                  blockSitesInCategories(["Social", "Social Media"], "Social")
                }
              >
                Block All Social
              </button>
              <button
                type="button"
                className="preset-chip video"
                onClick={() =>
                  blockSitesInCategories(["Entertainment", "Video"], "Video")
                }
              >
                Block All Video
              </button>
              <button
                type="button"
                className="preset-chip"
                disabled={boundariesLock || strictActive}
                title={
                  strictActive
                    ? "Strict Mode keeps boundaries until the commitment ends"
                    : boundariesLock
                    ? "Boundaries Lock is ON — turn it off in Settings"
                    : "Unblock every blocked website"
                }
                onClick={() => void unblockAllSites()}
              >
                Unblock All
              </button>
            </div>
          </div>
          <div className="boundary-meta">
            <span>
              {`Showing ${filteredSites.length} of ${sites.length} sites`}
            </span>
          </div>
          <div className="boundary-list">
            {filteredSites.map((site) => {
              const member = groupMemberFromSite(site);
              const key = memberKeyOf(member);
              const owner = memberOwnerByKey.get(key);
              const picked = selectionKeys.has(key);
              return (
                <BoundarySiteRowItem
                  key={site.domain}
                  site={site}
                  minutesSeconds={siteMinutes.get(normalizeSiteKey(site.domain)) || 0}
                  selectMode={selectMode}
                  picked={picked}
                  ownerName={owner?.name}
                  strictActive={strictActive}
                  onToggleSelect={handleSelectSiteRow}
                  onDeleteSite={deleteSite}
                  onToggleSite={toggleSite}
                />
              );
            })}
            {!filteredSites.length && (
              <EmptyState
                title={sites.length ? "No websites match" : "No websites yet"}
                body={
                  sites.length
                    ? "Try a different search or category."
                    : "Add the first website you want FocusLock to block."
                }
              />
            )}
          </div>
        </section>
      </div>

      <div className="boundary-toast-region" aria-live="polite">
        {toast && (
          <div
            className={`boundary-toast ${toast.tone === "warn" ? "warn" : ""}`}
            role={toast.tone === "warn" ? "alert" : "status"}
          >
            <span>{toast.text}</span>
            <button
              type="button"
              className="boundary-toast-close"
              onClick={() => setToast(null)}
              aria-label="Dismiss notice"
            >
              ×
            </button>
          </div>
        )}
      </div>

      {detailGroup && (
        <div
          className="boundary-dialog-backdrop"
          role="presentation"
          onClick={() => !groupBusy && setDetailGroupId(null)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !groupBusy) {
              e.preventDefault();
              setDetailGroupId(null);
            }
          }}
        >
          <div
            className="boundary-dialog group-detail-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Group details"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>{detailGroup.name}</h2>
            <p>
              {`Includes ${detailGroup.members.length} · ${fmt(detailUsedSeconds)} tracked${statsSummary === todayUsage ? " today" : ""}`}
            </p>
            <div className="group-detail-members">
              {detailGroup.members.map((member) => {
                const state = detailMemberState(member);
                const tracked = trackedSecondsByMember.get(memberKeyOf(member));
                return (
                  <div className="group-detail-member" key={memberKeyOf(member)}>
                    <TargetIcon
                      kind={
                        member.targetKind === "website" ? "website" : "app"
                      }
                      iconKey={targetKeyFor(
                        member.targetKind,
                        member.targetKey,
                      )}
                      label={member.targetLabel}
                    />
                    <span className="group-detail-member-main">
                      <strong>{member.targetLabel}</strong>
                      <small>
                        {member.targetKind === "website" ? "Website" : "App"}
                        {tracked ? ` · ${fmt(tracked)} tracked` : ""}
                      </small>
                    </span>
                    <span
                      className={`group-detail-state ${state === "Blocked" ? "blocked" : ""}`}
                    >
                      {state}
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="group-detail-row">
              <span>
                <strong>Block all members</strong>
                <small>One switch for the whole merged group</small>
              </span>
              <button
                type="button"
                className={
                  "switch" +
                  (detailBlockState.allBlocked ? " on" : "") +
                  (detailBlockState.mixed ? " mixed" : "")
                }
                role="switch"
                aria-checked={detailBlockState.allBlocked}
                aria-label={`Block all in ${detailGroup.name}`}
                title={
                  detailBlockState.mixed
                    ? `Some members of ${detailGroup.name} are blocked — click to block all`
                    : `Block all in ${detailGroup.name}`
                }
                onClick={() =>
                  toggleGroupBlock(detailGroup, !detailBlockState.allBlocked)
                }
              >
                <span />
              </button>
            </div>
            {detailLimit > 0 ? (
              <div className="group-detail-row">
                <span>
                  <strong>Daily limit</strong>
                  <small>
                    {detailLimit}m/day
                    {detailLimitOn ? "" : " · paused"}
                    {detailExceeded ? " · limit reached" : ""}
                  </small>
                </span>
                <button
                  type="button"
                  className={`switch ${detailLimitOn ? "on" : ""}`}
                  role="switch"
                  aria-checked={detailLimitOn}
                  aria-label={`Daily limit for ${detailGroup.name}`}
                  title={
                    detailLimitOn
                      ? `Pause the ${detailLimit}m/day limit for ${detailGroup.name}`
                      : `Resume the ${detailLimit}m/day limit for ${detailGroup.name}`
                  }
                  disabled={groupBusy || strictActive}
                  onClick={() => {
                    void persistGroups(
                      groups.map((item) =>
                        item.groupId === detailGroup.groupId
                          ? { ...item, limitEnabled: !detailLimitOn }
                          : item,
                      ),
                      detailLimitOn
                        ? `Daily limit paused for "${detailGroup.name}".`
                        : `Daily limit resumed for "${detailGroup.name}".`,
                    );
                  }}
                >
                  <span />
                </button>
              </div>
            ) : (
              <div className="group-detail-row">
                <span>
                  <strong>Daily limit</strong>
                  <small>No shared daily limit for this group</small>
                </span>
                <span className="group-detail-state">No limit</span>
              </div>
            )}
            <div className="dialog-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={groupBusy}
                onClick={() => setDetailGroupId(null)}
              >
                Close
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={groupBusy || strictActive}
                onClick={() => {
                  setDetailGroupId(null);
                  openEditGroup(detailGroup);
                }}
              >
                Edit
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={groupBusy || strictActive}
                aria-label={`Delete ${detailGroup.name}`}
                onClick={() => {
                  setDetailGroupId(null);
                  deleteGroup(detailGroup);
                }}
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {showAddSite && (
        <div
          className="boundary-dialog-backdrop"
          role="presentation"
          onClick={() => !dialogBusy && setShowAddSite(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !dialogBusy) {
              e.preventDefault();
              setShowAddSite(false);
            }
          }}
        >
          <div
            className="boundary-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Add website"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>Add Website</h2>
            <p>Paste a URL or enter a domain. FocusLock keeps the hostname only.</p>
            <input
              autoFocus
              value={siteInput}
              aria-label="Website domain"
              disabled={dialogBusy}
              onChange={(e) => {
                setSiteInput(e.target.value);
                setSiteError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void submitAddSite();
                }
              }}
              placeholder="example.com or https://example.com/page"
              aria-invalid={Boolean(siteError)}
            />
            {siteError && <p className="inline-error" role="alert">{siteError}</p>}
            <div className="dialog-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={dialogBusy}
                onClick={() => setShowAddSite(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="primary-button"
                onClick={submitAddSite}
                disabled={dialogBusy || !siteInput.trim()}
              >
                {dialogBusy ? "Adding…" : "Add Website"}
              </button>
            </div>
          </div>
        </div>
      )}

      {groupDraft && (
        <div
          className="boundary-dialog-backdrop"
          role="presentation"
          onClick={() => !groupBusy && setGroupDraft(null)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !groupBusy) {
              e.preventDefault();
              setGroupDraft(null);
            }
          }}
        >
          <div
            className="boundary-dialog group-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={groupDraft.groupId ? "Edit group" : "Create group"}
            onClick={(e) => e.stopPropagation()}
          >
            <h2>{groupDraft.groupId ? "Edit group" : "New group"}</h2>
            <p>
              Members share one daily limit and count as one cumulative bucket
              across every device. A target can belong to one group only.
            </p>
            {mergeNote && (
              <p className="selection-hint">
                Added from the {mergeNote} view — pick at least one more member
                (a bucket needs 2 or more).
              </p>
            )}
            <label className="group-field">
              <span>Name</span>
              <input
                autoFocus
                value={groupDraft.name}
                onChange={(e) => {
                  setGroupDraft({ ...groupDraft, name: e.target.value });
                  setGroupError(null);
                }}
                onKeyDown={(e) => e.key === "Enter" && submitGroup()}
                placeholder="e.g. YouTube"
                aria-invalid={Boolean(groupError) && !groupDraft.name.trim()}
              />
            </label>
            <label className="group-field">
              <span>Daily limit (minutes, optional)</span>
              <input
                value={groupDraft.limitMinutes}
                onChange={(e) => {
                  setGroupDraft({ ...groupDraft, limitMinutes: e.target.value });
                  setGroupError(null);
                }}
                inputMode="numeric"
                placeholder="No limit"
              />
            </label>
            <label className="group-limit-toggle">
              <input
                type="checkbox"
                checked={groupDraft.limitEnabled !== false}
                disabled={!groupDraft.limitMinutes.trim()}
                onChange={(e) => {
                  setGroupDraft({
                    ...groupDraft,
                    limitEnabled: e.target.checked,
                  });
                  setGroupError(null);
                }}
              />
              <span>Limit on</span>
            </label>
            <div className="chip-row">
              {groupDraft.members.map((member) => (
                <button
                  type="button"
                  className={`member-chip ${member.targetKind}`}
                  key={memberKeyOf(member)}
                  title="Remove member"
                  onClick={() => toggleDraftMember(member)}
                >
                  <Icon
                    name={member.targetKind === "website" ? "globe" : "monitor"}
                    size={14}
                  />
                  {member.targetLabel} ×
                </button>
              ))}
              {!groupDraft.members.length && (
                <span className="selection-hint">
                  No members yet — pick at least 2 below.
                </span>
              )}
            </div>
            <label className="search">
              <Icon name="search" />
              <input
                value={pickerQuery}
                onChange={(e) => setPickerQuery(e.target.value)}
                placeholder="Search apps and websites"
                aria-label="Search group members"
              />
            </label>
            <div className="key-entry">
              <div
                className="segment key-entry-kind"
                role="group"
                aria-label="Key kind"
              >
                <button
                  type="button"
                  className={manualKind === "app" ? "active" : ""}
                  aria-pressed={manualKind === "app"}
                  onClick={() => setManualKind("app")}
                >
                  App
                </button>
                <button
                  type="button"
                  className={manualKind === "website" ? "active" : ""}
                  aria-pressed={manualKind === "website"}
                  onClick={() => setManualKind("website")}
                >
                  Website
                </button>
              </div>
              <input
                value={manualKey}
                onChange={(e) => setManualKey(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submitManualMember()}
                placeholder={
                  manualKind === "app" ? "e.g. chrome.exe" : "e.g. youtube.com"
                }
                aria-label="Add a target key manually"
              />
              <button
                type="button"
                className="secondary-button"
                onClick={submitManualMember}
                disabled={!manualKey.trim()}
              >
                Add
              </button>
            </div>
            <p className="selection-hint">
              Not listed? Add the exact key by hand — e.g. an app that only runs
              on your phone. It is normalized (lowercase; websites drop a
              leading www.), and any device whose tracked key matches will
              contribute to this bucket.
            </p>
            <div className="picker-list">
              {pickerCandidates.map((member) => {
                const key = memberKeyOf(member);
                const owner = memberOwnerByKey.get(key);
                const ownedElsewhere = Boolean(
                  owner && owner.groupId !== groupDraft.groupId,
                );
                const picked = groupDraft.members.some(
                  (entry) => memberKeyOf(entry) === key,
                );
                const tracked = trackedSecondsByMember.get(key);
                return (
                  <button
                    type="button"
                    className={`picker-row ${picked ? "picked" : ""}`}
                    key={key}
                    disabled={ownedElsewhere}
                    title={
                      ownedElsewhere
                        ? `Already in ${owner?.name}`
                        : member.targetKey
                    }
                    onClick={() => toggleDraftMember(member)}
                  >
                    <span className="picker-icon">
                      <Icon
                        name={
                          member.targetKind === "website" ? "globe" : "monitor"
                        }
                        size={14}
                      />
                    </span>
                    <span className="picker-copy">
                      <strong>{member.targetLabel}</strong>
                      <small>
                        {member.targetKind === "app" ? "App" : "Website"}
                        {tracked ? ` · ${fmt(tracked)} tracked` : ""}
                        {ownedElsewhere ? ` · in ${owner?.name}` : ""}
                      </small>
                      {Boolean(member.devices?.length) && (
                        <small className="device-chips">
                          {(member.devices || []).map((device) => (
                            <span className="device-chip" key={device.deviceId}>
                              {device.name}
                              {device.platform && device.platform !== "unknown"
                                ? ` · ${device.platform}`
                                : ""}
                            </span>
                          ))}
                        </small>
                      )}
                    </span>
                    <span className={`pick-box ${picked ? "selected" : ""}`}>
                      <Icon name="check" size={14} />
                    </span>
                  </button>
                );
              })}
              {!pickerCandidates.length && (
                <p className="picker-empty">No targets match that search.</p>
              )}
            </div>
            <p
              className={`group-rule ${
                groupDraft.members.length < 2 ? "warn" : ""
              }`}
            >
              {groupDraft.members.length < 2
                ? `At least 2 members are required (${groupDraft.members.length} selected).`
                : `${groupDraft.members.length} members selected.`}
            </p>
            {groupError && <p className="inline-error">{groupError}</p>}
            <div className="dialog-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={groupBusy}
                onClick={() => setGroupDraft(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="primary-button"
                onClick={submitGroup}
                disabled={
                  groupBusy ||
                  !groupDraft.name.trim() ||
                  groupDraft.members.length < 2
                }
              >
                {groupDraft.groupId ? "Save group" : "Create group"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

function clampFrogMinutes(minutes: number): number {
  const value = Math.trunc(Number(minutes));
  if (!Number.isFinite(value)) return FROG_UI_MIN_REQUIRED_MINUTES;
  return Math.min(FROG_UI_MAX_REQUIRED_MINUTES, Math.max(FROG_UI_MIN_REQUIRED_MINUTES, value));
}

function frogWakeLabel(hour: number): string {
  return `${String(Math.min(23, Math.max(0, Math.trunc(hour) || 0))).padStart(2, "0")}:00`;
}

function SettingsPage({
  dashboard,
  snapshot,
  status,
  trackerError,
  refresh,
  workRatio,
  setWorkRatio,
  taskBonus,
  setTaskBonus,
  frog,
  nativeFrog,
  boundariesLock,
  setBoundariesLock,
  lastSyncAt,
  syncing,
  syncError,
  onSyncNow,
  ticktick,
  requestedSection,
  onRequestedSectionHandled,
  onOpenAccount,
}: any) {
  const [section, setSection] = useState<"overview" | "connections" | "routine" | "protection" | "preferences">("overview");
  useEffect(() => {
    if (!requestedSection) return;
    setSection(requestedSection);
    onRequestedSectionHandled?.();
  }, [requestedSection, onRequestedSectionHandled]);
  const [prefStrictError, setPrefStrictError] = useState<string | null>(null);
  const [routineError, setRoutineError] = useState<string | null>(null);
  const sectionHeadingRef = useRef<HTMLHeadingElement>(null);
  const destinationRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const returnFocusSection = useRef<string | null>(null);
  const hasNavigatedSettings = useRef(false);
  function navigateSettings(next: typeof section, returnFocus?: string) {
    hasNavigatedSettings.current = true;
    returnFocusSection.current = returnFocus || null;
    setSection(next);
  }
  useEffect(() => {
    if (!hasNavigatedSettings.current) return;
    window.scrollTo(0, 0);
    if (section === "overview") {
      const previous = returnFocusSection.current;
      if (previous) destinationRefs.current[previous]?.focus();
      returnFocusSection.current = null;
    } else {
      sectionHeadingRef.current?.focus();
    }
  }, [section]);
  const [busy, setBusy] = useState(false);
  const [browserProtectionBusy, setBrowserProtectionBusy] = useState(false);
  const [trackerNotice, setTrackerNotice] = useState<string | null>(null);
  const auth = useFocusAuth();
  const running = Boolean(snapshot?.running);
  const enforcementActive = Boolean(
    status?.enforcementActive ??
      ((dashboard?.apps || []).some(
        (app: AppItem) => app.isBlocked && app.category === "Windows",
      ) ||
        (dashboard?.sites || []).some((site: SiteItem) => site.isBlocked)),
  );
  const idleSeconds = snapshot?.config?.idleThresholdSeconds || 60;
  const syncAgeMs = lastSyncAt ? Date.now() - lastSyncAt : null;
  const syncFresh = syncAgeMs !== null && syncAgeMs < 4 * 60 * 60_000 + 5 * 60_000;
  const syncStatusText = !auth.user
    ? "Signed out — sign in to upload usage"
    : syncing
      ? "Syncing now…"
      : syncAgeMs === null
        ? "Waiting for first upload"
        : syncFresh
          ? "Up to date"
          : `Last upload ${formatSyncAge(syncAgeMs)}`;
  const trackerIssue = status?.lastError || trackerError || null;
  async function toggle() {
    if (!tauriAvailable()) return;
    setBusy(true);
    setTrackerNotice(null);
    try {
      await invoke(running ? "stop_tracking" : "start_tracking");
      await refresh();
    } catch (error) {
      // Rust refuses to pause while permanent blocks exist. `running` comes
      // from the next snapshot, so nothing flips optimistically; surface the
      // rejection so the on switch visibly cannot be turned off.
      setTrackerNotice(
        typeof error === "string" && error
          ? error
          : "Could not change the tracker state. Try again.",
      );
    } finally {
      setBusy(false);
    }
  }
  const prefs = dashboard?.prefs || {};
  const savePrefs = useDurableMutation(syncApi.savePrefs);
  const [prefsBusy, setPrefsBusy] = useState(false);
  const strictActive = useStrictActive(Boolean(prefs.strictMode), prefs.strictEndsAt);
  const [strictHours, setStrictHours] = useState(24);
  const [strictError, setStrictError] = useState<string | null>(null);
  const [strictUntil, setStrictUntil] = useState("");
  const [strictPlan, setStrictPlan] = useState<"duration" | "until">("duration");
  const strictUntilInput = strictUntil;
  async function setStrictMode(next: boolean) {
    if (!next && strictActive) return;
    const selectedEnd = strictPlan === "until"
      ? new Date(strictUntil).getTime()
      : Date.now() + strictHours * 60 * 60 * 1000;
    const error = next ? strictEndError(selectedEnd, Date.now()) : null;
    setStrictError(error);
    if (error) return;
    setPrefsBusy(true);
    try {
      await savePrefs({
        strictMode: next,
        weeklyReport: prefs.weeklyReport ?? false,
        dailyReminderMinutes: prefs.dailyReminderMinutes,
        globalDailyCapMinutes: prefs.globalDailyCapMinutes,
        strictEndsAt: next ? selectedEnd : 0,
        strictPreset: prefs.strictPreset || "custom",
        strictNukeAfterFive: false,
        updatedAt: Math.max(Date.now(), prefs.updatedAt || 0),
      });
    } catch (err) {
      setStrictError(err instanceof Error ? err.message : "Could not save your commitment. Try again.");
      console.warn("[focuslock] savePrefs failed", err);
    } finally {
      setPrefsBusy(false);
    }
  }
  async function updateStrictPlan(plan: "duration" | "until", value?: string | number) {
    const endsAt = plan === "duration"
      ? Date.now() + Math.min(MAX_STRICT_HOURS, Math.max(1, Number(value) || 24)) * 60 * 60 * 1000
      : new Date(String(value || strictUntilInput)).getTime();
    const error = strictEndError(endsAt, Date.now(), strictActive ? prefs.strictEndsAt : 0);
    setStrictError(error);
    if (error) return;
    setPrefsBusy(true);
    try {
      await savePrefs({ strictMode: true, strictEndsAt: endsAt, strictPreset: prefs.strictPreset || "custom", strictNukeAfterFive: false, updatedAt: Date.now() });
    } catch (err) {
      setStrictError(err instanceof Error ? err.message : "Could not extend your commitment. Try again.");
    } finally { setPrefsBusy(false); }
  }
  async function setStrictPreset(preset: string) {
    const plan = preset === "exam" ? 4 : preset === "deep_work" ? 2 : preset === "sleep" ? 8 : 24;
    setStrictHours(plan);
    setStrictPlan("duration");
    setPrefsBusy(true);
    try {
      await savePrefs({ strictPreset: preset, strictNukeAfterFive: false, updatedAt: Date.now() });
    } finally { setPrefsBusy(false); }
  }
  return (
    <div className="page narrow settings-page">
      <header className="page-header">
        <div>
          <p className="eyebrow">This device</p>
          {section === "overview" ? <>
            <h1>Settings</h1>
            <p>Manage your account, daily routine, protection, and preferences.</p>
          </> : <div className="settings-detail-heading">
            <button className="settings-back" type="button" onClick={() => navigateSettings("overview", section)} aria-label="Back to Settings">
              <span aria-hidden="true">‹</span> Settings
            </button>
            <h1 ref={sectionHeadingRef} tabIndex={-1}>{({ connections: "Connections", routine: "Daily priority routine", protection: "Permissions & protection", preferences: "Preferences" } as const)[section]}</h1>
          </div>}
        </div>
      </header>
      {section === "overview" ? <nav className="settings-destinations" aria-label="Settings">
        <button className="settings-destination" type="button" onClick={onOpenAccount}>
          <span><strong>Account &amp; devices</strong><small>Manage your account and signed-in devices</small></span><span className="settings-destination-arrow" aria-hidden="true">›</span>
        </button>
        <SettingsDestination section="connections" buttonRef={(node) => { destinationRefs.current.connections = node; }} title="Connections" detail={ticktick?.connection ? `TickTick connected (${ticktick.connection.userName || "Synced"}) and background auto-sync` : "Background auto-sync and TickTick"} onClick={() => navigateSettings("connections")} />
        <SettingsDestination section="routine" buttonRef={(node) => { destinationRefs.current.routine = node; }} title="Daily priority routine" detail={!DESKTOP_FROG_ENABLED ? "Eat the Frog is temporarily disabled on desktop" : frog?.state?.enabled ? `Eat the Frog on · ${clampFrogMinutes(frog.state.requiredMinutes)}m daily target` : frog?.state?.emergencyDisabled ? "Emergency exit used · disabled on this PC" : "Eat the Frog settings"} onClick={() => navigateSettings("routine")} />
        <SettingsDestination section="protection" buttonRef={(node) => { destinationRefs.current.protection = node; }} title="Permissions & protection" detail="Windows tracking, boundaries lock, and system status" onClick={() => navigateSettings("protection")} />
        <SettingsDestination section="preferences" buttonRef={(node) => { destinationRefs.current.preferences = node; }} title="Preferences" detail="Work-to-leisure ratio and task bonus" onClick={() => navigateSettings("preferences")} />
      </nav> : <>
      {section === "protection" && <>
      <section className="settings-group">
        <h2>Windows tracking</h2>
        <SettingRow
          icon="monitor"
          title="App activity"
          detail="Foreground application time, sampled while you are active"
        >
          <button
            className={`switch ${running ? "on" : ""}`}
            type="button"
            role="switch"
            aria-label="App activity tracking"
            aria-checked={running}
            onClick={toggle}
            disabled={busy || !tauriAvailable()}
          >
            <span />
          </button>
        </SettingRow>
        {trackerNotice && (
          <p className="boundary-notice" role="alert">
            {trackerNotice}
          </p>
        )}
        <SettingRow
          icon="globe"
          title="Website domains"
          detail="Reads the active browser domain when Windows exposes it"
        >
          <span className="setting-value">
            {snapshot?.config?.captureBrowserDomains !== false ? "On" : "Off"}
          </span>
        </SettingRow>
        <SettingRow
          icon="shield"
          title="Browser extension protection"
          detail={auth.user
            ? "Optional website-rule protection. When enabled, FocusLock checks the extension connection and closes the affected browser window after a 60-second grace period if it stays unavailable. Allow access to all websites; incognito access is optional."
            : status?.browserProtectionEnabled
              ? "Protection is paused until you sign in. You can turn it off here."
              : "Sign in to enable optional browser extension protection."}
        >
          <div className="setting-inline">
            <span className="setting-value" role="status">
              {browserProtectionStatusLabel(status, Boolean(auth.user))}
            </span>
            <button
              className={`switch ${status?.browserProtectionEnabled ? "on" : ""}`}
              type="button"
              role="switch"
              aria-label="Browser extension protection"
              aria-checked={Boolean(status?.browserProtectionEnabled)}
              disabled={browserProtectionBusy || (!auth.user && !status?.browserProtectionEnabled)}
              onClick={async () => {
                if (browserProtectionBusy || !tauriAvailable()) return;
                const enabled = !status?.browserProtectionEnabled;
                if (enabled && !auth.user) return;
                setBrowserProtectionBusy(true);
                try {
                  await invoke<boolean>("set_browser_protection_enabled", { enabled });
                  await refresh();
                } catch (error) {
                  setTrackerNotice(`Could not update browser protection: ${String(error)}`);
                } finally {
                  setBrowserProtectionBusy(false);
                }
              }}
            >
              <span />
            </button>
          </div>
        </SettingRow>
        {status?.browserProtectionEnabled && auth.user && status.browserProtectionScanState === "scan_error" && (
          <p className="boundary-notice" role="alert">
            Browser check unavailable: {status.browserProtectionError || "Could not inspect browser windows."}
          </p>
        )}
        <SettingRow
          icon="clock"
          title="Idle timeout"
          detail="Time away from input is never counted"
        >
          <span className="setting-value">
            {snapshot?.config?.idleThresholdSeconds || 60}s
          </span>
        </SettingRow>
        {trackerError && <p className="inline-error">{trackerError}</p>}
      </section>
      <RestrictedBrowsingSettings locked={strictActive} native={tauriAvailable()} />
      <section className="settings-group strict-settings-group">
        <h2>Strict mode</h2>
        <div className="setting-row strict-commitment-row">
          <span className="setting-icon"><Icon name="lock" /></span>
          <div className="setting-copy">
            <strong>Strict commitment</strong>
            <p>{strictActive && prefs.strictEndsAt ? `Active until ${new Date(prefs.strictEndsAt).toLocaleString()}. Windows uninstall is locked during this commitment.` : "Allow only stronger protection settings and lock Windows uninstall for a duration. App access follows your existing rules."}</p>
            <div className="strict-plan-fields">
              <label className="settings-field">
                <span>Preset</span>
                <select value={prefs.strictPreset || "custom"} onChange={(e) => void setStrictPreset(e.target.value)} aria-label="Strict mode preset">
                  <option value="custom">Custom</option>
                  <option value="deep_work">Deep work · 2h</option>
                  <option value="exam">Exam · 4h</option>
                  <option value="sleep">Sleep · 8h</option>
                </select>
              </label>
              <label className="settings-field">
                <span>End timing</span>
                <select value={strictPlan} onChange={(e) => setStrictPlan(e.target.value as "duration" | "until")} aria-label="Strict mode timing">
                  <option value="duration">For a duration</option>
                  <option value="until">Until a time</option>
                </select>
              </label>
              {strictPlan === "duration" ? (
                <label className="settings-field">
                  <span>Duration</span>
                  <select value={strictHours} onChange={(e) => setStrictHours(Number(e.target.value))} aria-label="Strict mode duration">
                    {STRICT_HOUR_OPTIONS.map((h) => <option key={h} value={h}>{strictDurationLabel(h)}</option>)}
                  </select>
                </label>
              ) : (
                <label className="settings-field">
                  <span>End time</span>
                  <input type="datetime-local" value={strictUntilInput} onChange={(e) => setStrictUntil(e.target.value)} aria-label="Strict mode end time" />
                </label>
              )}
            </div>
            <div className="strict-plan-actions">
              <button className="primary-button" type="button" onClick={() => void (strictActive ? updateStrictPlan(strictPlan, strictPlan === "until" ? strictUntil : strictHours) : setStrictMode(true))}
                disabled={prefsBusy || (strictPlan === "until" && !strictUntil)}>
                {strictActive ? "Extend commitment" : "Start commitment"}
              </button>
              {strictError && <p className="inline-error" role="alert">{strictError}</p>}
            </div>
          </div>
        </div>
        <ApprovalUnlockPanel />
      </section>
      <section className="settings-group">
        <h2>Boundaries &amp; protection</h2>
        <SettingRow
          icon="lock"
          title="Lockdown mode"
          detail="Android-only 24-hour hard lock with no unlocks. Windows has no equivalent lock — use the Nuke below to reset every device."
        >
          <span className="setting-value">Android only</span>
        </SettingRow>
        <SettingRow
          icon="lock"
          title="Boundaries Lock"
          detail="When ON, blocked apps and websites can't be unblocked or removed from Boundaries."
        >
          <button
            className={`switch ${boundariesLock ? "on" : ""}`}
            type="button"
            role="switch"
            aria-checked={Boolean(boundariesLock)}
            onClick={() => setBoundariesLock(!boundariesLock)}
            aria-label="Boundaries lock"
          >
            <span />
          </button>
        </SettingRow>
      </section>
      <section className="settings-group">
        <h2>System Protection Status</h2>
        <ProtectionCheck
          title="Activity tracking"
          detail="Windows foreground time is sampled while you are active."
          ok={running}
          value={running ? "Active" : snapshot ? "Paused" : "Desktop app"}
        />
        <ProtectionCheck
          title="Boundary enforcement"
          detail="Windows minimises apps and domains on your blocked list."
          ok={enforcementActive}
          value={enforcementActive ? "Active" : "No targets"}
        />
        <ProtectionCheck
          title="Account sync"
          detail={syncError ? String(syncError) : "Device status and usage uploads reach your FocusLock account."}
          ok={Boolean(auth.user) && !syncError}
          value={!auth.user ? "Signed out" : syncError ? "Retry pending" : syncing ? "Syncing" : syncFresh ? "Up to date" : "Ready"}
        />
        <ProtectionCheck
          title="Idle timeout"
          detail="Time away from input is never counted as screen time."
          ok
          value={`${idleSeconds}s`}
        />
        {trackerIssue && (
          <ProtectionCheck
            title="Tracker error"
            detail={String(trackerIssue)}
            ok={false}
            value="Attention"
          />
        )}
      </section>
      <section className="danger-zone">
        <NukeButton />
      </section>
      </>}
      {section === "preferences" && <section className="settings-group">
        <h2>Earned time</h2>
        <div className="setting-row">
          <span className="setting-icon"><Icon name="focus" /></span>
          <div>
            <strong>Work-to-leisure ratio {workRatio}:1</strong>
            <p>Synced across Android, Windows, and Chrome. Work earns leisure at this ratio on every device.</p>
            <input
              type="range"
              min={1}
              max={10}
              step={1}
              value={workRatio}
              onChange={(e) => {
                const next = Number(e.target.value);
                if ((strictActive || isStrictSettingsLocked()) && next < workRatio) {
                  setPrefStrictError("Strict Mode is active — you can make the work-to-leisure ratio stricter, not easier.");
                  return;
                }
                setPrefStrictError(null);
                setWorkRatio(next);
              }}
              aria-label="Work to leisure ratio"
              style={{ width: "100%" }}
            />
          </div>
          <span className="setting-value">{workRatio}:1</span>
        </div>
        <div className="setting-row">
          <span className="setting-icon"><Icon name="plus" /></span>
          <div>
            <strong>Task completion bonus</strong>
            <p>Extra minutes per finished task in the manual log. Synced across your devices.</p>
            <input
              type="range"
              min={0}
              max={20}
              step={1}
              value={taskBonus}
              onChange={(e) => {
                const next = Number(e.target.value);
                if ((strictActive || isStrictSettingsLocked()) && next > taskBonus) {
                  setPrefStrictError("Strict Mode is active — task bonus minutes cannot be increased until your commitment ends.");
                  return;
                }
                setPrefStrictError(null);
                setTaskBonus(next);
              }}
              aria-label="Task completion bonus minutes"
              style={{ width: "100%" }}
            />
          </div>
          <span className="setting-value">+{taskBonus}m</span>
        </div>
        {prefStrictError && <p className="inline-error" role="alert">{prefStrictError}</p>}
      </section>}
      {section === "routine" && (!DESKTOP_FROG_ENABLED ? (
        <section className="settings-group">
          <h2>Eat the Frog</h2>
          <p className="frog-settings-note">Eat the Frog is temporarily disabled on desktop.</p>
        </section>
      ) : <section className="settings-group">
        <h2>Eat the Frog</h2>
        <SettingRow
          icon="lock"
          title="Eat the Frog"
          detail="Only essential apps and Chrome websites stay available while you finish today's priority. Set up and enable this PC manually first."
        >
          <button
            className={`switch ${frog?.state?.enabled ? "on" : ""}`}
            role="switch"
            aria-checked={Boolean(frog?.state?.enabled)}
            aria-label="Toggle Eat the Frog"
            disabled={(strictActive && frog?.state?.enabled) || !nativeFrog?.ready} onClick={() => {
              if (!frog?.state?.enabled) window.dispatchEvent(new Event("focuslock:frog-setup"));
              else void configureDesktopFrog(false, frog.state.essentialAppIds, frog.state.essentialDomains).catch((reason) => window.alert(String(reason)));
            }}
          >
            <span />
          </button>
        </SettingRow>
        <p className="frog-settings-note">Ctrl+Shift+Alt+F12 immediately exits Frog and keeps it disabled until you manually enable it again, including during Strict Mode.</p>
        {frog?.state?.emergencyDisabled && <p role="status" className="frog-settings-note">Emergency exit used. Eat the Frog is disabled on this PC.</p>}
        {nativeFrog?.error && <p role="alert" className="inline-error">{nativeFrog.error}</p>}
        {frog?.state?.setupComplete && <button type="button" className="secondary-button" disabled={frog.state.enabled && strictActive} onClick={() => window.dispatchEvent(new Event("focuslock:frog-setup"))}>Review essential apps and websites</button>}
        {frog?.state?.enabled && <>
          <div className="setting-row">
            <span className="setting-icon"><Icon name="clock" /></span>
            <div>
              <strong>Focus minutes required</strong>
              <p>
                Tracked focus on the selected frog ({FROG_UI_MIN_REQUIRED_MINUTES}–
                {FROG_UI_MAX_REQUIRED_MINUTES} min). The lock releases when the frog is
                ticked off and this much focus is tracked.
              </p>
              <input
                type="range"
                min={FROG_UI_MIN_REQUIRED_MINUTES}
                max={FROG_UI_MAX_REQUIRED_MINUTES}
                step={5}
                value={clampFrogMinutes(frog?.state?.requiredMinutes)}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  const current = clampFrogMinutes(frog?.state?.requiredMinutes);
                  try {
                    assertStrictSettingChange("requiredMinutes", current, next);
                    frog?.actions?.setRequiredMinutes(next);
                    setRoutineError(null);
                  } catch (err) {
                    setRoutineError(err instanceof Error ? err.message : String(err));
                  }
                }}
                aria-label="Frog focus minutes required"
                style={{ width: "100%" }}
              />
            </div>
            <span className="setting-value">{clampFrogMinutes(frog?.state?.requiredMinutes)}m</span>
          </div>
          <div className="setting-row">
            <span className="setting-icon"><Icon name="clock" /></span>
            <div>
              <strong>Wake hour</strong>
              <p>
                24-hour clock (5 = 05:00). The five-minute grace begins with your first
                device interaction at or after this time. Progress resets at the next one.
              </p>
              <input
                type="range"
                min={0}
                max={23}
                step={1}
                disabled={strictActive || isStrictSettingsLocked()}
                value={Math.min(23, Math.max(0, Math.trunc(frog?.state?.wakeHour) || 0))}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  const current = Math.min(23, Math.max(0, Math.trunc(frog?.state?.wakeHour) || 0));
                  try {
                    assertStrictSettingChange("wakeHour", current, next);
                    frog?.actions?.setWakeHour(next);
                    setRoutineError(null);
                  } catch (err) {
                    setRoutineError(err instanceof Error ? err.message : String(err));
                  }
                }}
                aria-label="Frog wake hour"
                style={{ width: "100%" }}
              />
            </div>
            <span className="setting-value">{frogWakeLabel(frog?.state?.wakeHour)}</span>
          </div>
          {routineError && <p className="inline-error" role="alert">{routineError}</p>}
          <p className="frog-settings-note">
            After your first interaction at or after {frogWakeLabel(frog?.state?.wakeHour)},
            you get five minutes before boundary apps and websites lock. The lock then remains
            until today's frog is ticked off and {clampFrogMinutes(frog?.state?.requiredMinutes)}
            {" "}minutes of focus are tracked. Progress resets at the next {frogWakeLabel(frog?.state?.wakeHour)}.
          </p>
        </>}
      </section>)}
      {section === "connections" && <section className="settings-group">
        <h2>Connections</h2>
        <SettingRow icon="sync" title="Background auto-sync" detail="Uploads screen time and device status every four hours while signed in, with immediate checks on sign-in, edits, and reconnect. Use Sync now for an immediate refresh.">
          <div className="setting-inline"><span className="setting-value">{syncStatusText}</span><button className="secondary-button" onClick={onSyncNow} disabled={syncing || !tauriAvailable()}><Icon name="sync" /> {syncing ? "Syncing…" : "Sync Now"}</button></div>
        </SettingRow>
        <TickTickConnectionsSection ticktick={ticktick} signedIn={Boolean(auth.user)} tauriReady={tauriAvailable()} />
      </section>}
      </>}
    </div>
  );
}

function SettingsDestination({ section, buttonRef, title, detail, onClick }: { section: string; buttonRef: (node: HTMLButtonElement | null) => void; title: string; detail: string; onClick: () => void }) {
  return <button ref={buttonRef} data-settings-section={section} className="settings-destination" type="button" onClick={onClick}>
    <span><strong>{title}</strong><small>{detail}</small></span><span className="settings-destination-arrow" aria-hidden="true">›</span>
  </button>;
}

function ProtectionCheck({ title, detail, ok, value }: any) {
  return (
    <div className={`protection-check ${ok ? "ok" : "warn"}`}>
      <span className="check-dot" />
      <div>
        <strong>{title}</strong>
        <p>{detail}</p>
      </div>
      <span className="setting-value">{value}</span>
    </div>
  );
}
function SettingRow({ icon, title, detail, children }: any) {
  return (
    <div className="setting-row">
      <span className="setting-icon">
        <Icon name={icon} />
      </span>
      <div className="setting-copy">
        <strong>{title}</strong>
        <p>{detail}</p>
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

function AccountPage({
  devices,
  lastSyncAt,
  syncing,
  onSyncNow,
  trackerError,
  syncError,
  syncWarning,
  signOutBlockedReason,
  onBack,
}: {
  devices: any[];
  lastSyncAt?: number;
  syncing?: boolean;
  onSyncNow?: () => void;
  trackerError?: string | null;
  syncError?: string | null;
  syncWarning?: string | null;
  signOutBlockedReason?: string | null;
  onBack?: () => void;
}) {
  const auth = useFocusAuth();
  const user = auth.user;
  const isSignedIn = Boolean(user);
  const syncAgeMs = lastSyncAt ? Date.now() - lastSyncAt : null;
  const syncFresh = syncAgeMs !== null && syncAgeMs < 4 * 60 * 60_000 + 5 * 60_000;
  const syncStatus = syncing
    ? "Syncing now…"
    : syncError
      ? syncError
    : trackerError
      ? `Tracker issue: ${trackerError}`
      : syncAgeMs === null
        ? "Waiting for first upload"
        : syncFresh
          ? "Up to date"
          : `Last upload ${formatSyncAge(syncAgeMs)}`;

  return (
    <div className="page narrow">
      <header className="page-header">
        <div>
          <p className="eyebrow">FocusLock account</p>
          <div className="account-page-heading">
            {onBack && <button className="settings-back" type="button" onClick={onBack} aria-label="Back to Settings"><span aria-hidden="true">‹</span> Settings</button>}
            <h1>Account</h1>
          </div>
        </div>
      </header>
      {auth.loading ? (
        <section className="settings-group">
          <p className="setting-value">Checking your account…</p>
        </section>
      ) : isSignedIn ? (
        <>
          <section className="account-hero">
            {user?.imageUrl ? (
              <img
                className="account-avatar"
                src={user.imageUrl}
                alt="Account avatar"
              />
            ) : (
              <span className="account-avatar fallback">
                <Icon name="user" />
              </span>
            )}
            <div className="account-identity">
              <h2>{user?.name || "Priority Member"}</h2>
              {user?.email && <p>{user.email}</p>}
            </div>
            <span className="priority-badge">
              <Icon name="check" /> Signed in
            </span>
          </section>
          <section className="settings-group account-cloud">
            <div className="account-sync-row">
              <div>
                <p className="section-label">Cloud status</p>
                <strong>{syncStatus}</strong>
              </div>
              <button
                className="secondary-button"
                onClick={onSyncNow}
                disabled={syncing || !onSyncNow}
              >
                <Icon name="sync" /> {syncing ? "Syncing…" : "Sync Now"}
              </button>
            </div>
          </section>
          <section className="account-note">
            <strong>Account sync</strong>
            <p>
              Use the same account on every device. Saved changes retry when
              connected; devices need to be online to receive new boundaries.
            </p>
            {syncWarning && <p className="sync-window-warning">{syncWarning}</p>}
          </section>
          <section className="settings-group">
            <div className="section-heading">
              <div>
                <p className="section-label">Connected devices</p>
                <h2>Tracking sources</h2>
              </div>
            </div>
            {devices.map((d) => {
              const seenAgeMs = Math.max(0, Date.now() - d.lastSeen);
              const recentlyActive = seenAgeMs < 20 * 60_000;
              return (
                <div className="device-account-row" key={d.deviceId}>
                  <span className="setting-icon">
                    <Icon name={d.platform === "android" ? "phone" : d.platform === "browser" ? "globe" : "monitor"} />
                  </span>
                  <div>
                    <strong>{d.name}</strong>
                    <p>
                      {d.platform} · {d.statusDetail || d.trackingStatus}
                    </p>
                  </div>
                  <span
                    className={`status-badge ${recentlyActive ? "ok" : ""}`}
                  >
                    <span />
                    {recentlyActive ? "Recently active" : `Last seen · ${formatSyncAge(seenAgeMs)}`}
                  </span>
                </div>
              );
            })}
            {!devices.length && (
              <EmptyState
                title="No devices registered"
                body="Keep this app open while signed in; your Windows device will register automatically."
              />
            )}
          </section>
          <section className="account-actions">
            <button className="secondary-button danger-text" onClick={auth.signOut} disabled={Boolean(signOutBlockedReason)} aria-describedby={signOutBlockedReason ? "sign-out-protection" : undefined}>
              <Icon name="lock" /> Sign out
            </button>
            {signOutBlockedReason && <p id="sign-out-protection" className="field-help">{signOutBlockedReason}</p>}
          </section>
        </>
      ) : (
        <>
          <section className="account-hero signed-out">
            <span className="account-avatar fallback">
              <Icon name="lock" />
            </span>
            <div className="account-identity">
              <h2>FocusLock Priority Account</h2>
              <p>Cross-device sync &amp; lock enforcement</p>
            </div>
          </section>
          <section className="account-features">
            <AccountFeature
              icon="lock"
              title="Multi-Device Nuke Lock"
              description="Locking on mobile locks desktop companion & browser."
            />
            <AccountFeature
              icon="sync"
              title="Real-Time Cloud Sync"
              description="Credits, task records, and boundaries sync across devices."
            />
            <AccountFeature
              icon="monitor"
              title="Desktop Companion"
              description="Connects your Windows desktop and Chrome companion with Android."
            />
          </section>
          <button className="primary-button" onClick={() => auth.signInInBrowser()}>
            <Icon name="user" /> Sign In to Priority Account
          </button>
          <section className="account-note">
            <strong>Currently in Offline Mode</strong>
            <p>
              Focus credits, boundaries, and app locks are stored locally on this
              device until you sign in.
            </p>
          </section>
        </>
      )}
    </div>
  );
}

function AccountFeature({ icon, title, description }: any) {
  return (
    <div className="account-feature">
      <span className="account-feature-icon">
        <Icon name={icon} />
      </span>
      <div>
        <strong>{title}</strong>
        <p>{description}</p>
      </div>
    </div>
  );
}
function EmptyState({ title, body }: { title: string; body: string }) {
  return (
    <div className="empty-state">
      <span>
        <Icon name="clock" />
      </span>
      <strong>{title}</strong>
      <p>{body}</p>
    </div>
  );
}
function DashboardSkeleton() {
  return (
    <div className="page">
      <div className="skeleton sk-title" />
      <div className="skeleton sk-hero" />
      <div className="skeleton sk-panel" />
    </div>
  );
}
