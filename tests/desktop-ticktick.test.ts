import assert from "node:assert/strict";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeEarnedMinutesCredited,
  computePendingFocusCredits,
  formatLocalDateKey,
  isPersonalTokenConnection,
  loadLocalTickTickState,
  reconcileCloudAndLocalConnection,
  runTickTickSync,
  saveLocalTickTickState,
  shouldRefreshOAuthToken,
  type TickTickConnection,
  type TickTickSyncPayload,
} from "../desktop/src/ticktick";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: new MemoryStorage(),
    configurable: true,
  });
});

describe("desktop ticktick helpers", () => {
  it("distinguishes personal tokens from expiring OAuth sessions", () => {
    const personal: TickTickConnection = {
      accessToken: "tp_secret_123",
      userName: "Anirudh",
    };
    const oauth: TickTickConnection = {
      accessToken: "oauth_access",
      refreshToken: "oauth_refresh",
      expiresAt: 1_000_000,
    };

    expect(isPersonalTokenConnection(personal)).toBe(true);
    expect(isPersonalTokenConnection(oauth)).toBe(false);
    expect(shouldRefreshOAuthToken(personal, 2_000_000)).toBe(false);
    expect(shouldRefreshOAuthToken(oauth, 100_000)).toBe(false);
    expect(shouldRefreshOAuthToken(oauth, 900_000)).toBe(true);
  });

  it("reconciles cloud Android connections, local uploads, and disconnect tombstones", () => {
    const cloudConn: TickTickConnection = {
      accessToken: "oauth_android",
      refreshToken: "refresh_android",
      expiresAt: 9_999_999_999_999,
      userName: "phone@example.com",
    };

    const adopted = reconcileCloudAndLocalConnection(
      {
        connection: null,
        lastCloudRevision: null,
        pendingUpload: false,
        pendingDisconnect: false,
      },
      { revision: 3, connection: cloudConn },
    );
    expect(adopted.action).toBe("adopted-cloud");
    expect(adopted.nextLocal.connection).toEqual(cloudConn);
    expect(adopted.nextLocal.lastCloudRevision).toBe(3);

    const localConn: TickTickConnection = {
      accessToken: "tp_desktop",
      userName: "Desktop Token",
    };
    const uploadPending = reconcileCloudAndLocalConnection(
      {
        connection: localConn,
        lastCloudRevision: 3,
        pendingUpload: true,
        pendingDisconnect: false,
      },
      { revision: 3, connection: cloudConn },
    );
    expect(uploadPending.action).toBe("upload-local");

    const disconnectPending = reconcileCloudAndLocalConnection(
      {
        connection: null,
        lastCloudRevision: 3,
        pendingUpload: false,
        pendingDisconnect: true,
      },
      { revision: 3, connection: cloudConn },
    );
    expect(disconnectPending.action).toBe("upload-disconnect");

    const disconnectResolved = reconcileCloudAndLocalConnection(
      {
        connection: null,
        lastCloudRevision: 3,
        pendingUpload: false,
        pendingDisconnect: true,
      },
      { revision: 4, connection: null },
    );
    expect(disconnectResolved.action).toBe("none");
    expect(disconnectResolved.nextLocal.pendingDisconnect).toBe(false);
    expect(disconnectResolved.nextLocal.lastCloudRevision).toBe(4);
  });

  it("dedupes pending focus credits and calculates earned leisure ratio", () => {
    const ts = new Date(2026, 10, 28, 10, 30, 0).getTime();
    expect(computeEarnedMinutesCredited(25, 4)).toBe(6);
    expect(computeEarnedMinutesCredited(50, 2)).toBe(25);
    expect(formatLocalDateKey(ts)).toBe("2026-11-28");

    const pending = computePendingFocusCredits(
      [
        {
          recordId: "ticktick_focus_0_already",
          focusType: 0,
          title: "Old session",
          durationMinutes: 25,
          timestamp: ts,
        },
        {
          recordId: "ticktick_focus_0_new",
          focusType: 0,
          title: "Deep work",
          durationMinutes: 50,
          timestamp: ts,
          projectName: "FocusLock",
        },
        {
          recordId: "ticktick_focus_1_short",
          focusType: 1,
          title: "Tiny",
          durationMinutes: 0,
          timestamp: ts,
        },
      ],
      new Set(["ticktick_focus_0_already"]),
      4,
    );

    expect(pending).toEqual([
      {
        recordId: "ticktick_focus_0_new",
        title: "Deep work",
        durationMinutes: 50,
        timestamp: ts,
        source: "TICKTICK_FOCUS_API",
        earnedMinutesCredited: 12,
        date: "2026-11-28",
        tasksCompleted: 0,
        projectName: "FocusLock",
      },
    ]);
  });
});

describe("runTickTickSync integration", () => {
  it("syncs new focus sessions idempotently and populates task snapshot", async () => {
    const nowMs = new Date(2026, 10, 28, 14, 0, 0).getTime();
    const conn: TickTickConnection = {
      accessToken: "tp_token_1",
      userName: "TickTick (2 projects)",
    };
    const payload: TickTickSyncPayload = {
      expiredOrUnauthorized: false,
      error: null,
      focusAvailable: true,
      projectsCount: 2,
      completedTodayCount: 2,
      completedToday: [
        {
          id: "t1",
          title: "Done 1",
          projectId: "p1",
          projectName: "Inbox",
          status: 2,
          priority: 5,
          completedMillis: nowMs - 10_000,
        },
      ],
      openTasks: [
        {
          id: "t2",
          title: "Fix TickTick Desktop Sync",
          projectId: "p1",
          projectName: "Work",
          status: 0,
          priority: 5,
        },
      ],
      focusSessions: [
        {
          recordId: "ticktick_focus_0_abc",
          focusType: 0,
          title: "Morning Pomodoro",
          durationMinutes: 30,
          timestamp: nowMs - 60_000,
          projectName: "Work",
        },
      ],
      fetchedAtMs: nowMs,
    };

    const recordWork = vi.fn(async () => ({ applied: true, duplicate: false }));
    const invokeFn = vi.fn(async () => payload as any);

    const first = await runTickTickSync({
      accountId: "user_1",
      cloudState: { revision: 2, connection: conn },
      workRatio: 3,
      existingRecordIds: [],
      tauriReady: true,
      nowMs,
      invokeFn,
      recordWork,
    });

    assert.equal(first.ok, true);
    assert.equal(first.sessionsCredited, 1);
    assert.equal(first.earnedMinutesCredited, 10);
    assert.equal(first.snapshot?.completedTodayCount, 2);
    assert.equal(first.snapshot?.openTasks[0]?.title, "Fix TickTick Desktop Sync");
    expect(recordWork).toHaveBeenCalledTimes(1);

    const second = await runTickTickSync({
      accountId: "user_1",
      cloudState: { revision: 2, connection: conn },
      workRatio: 3,
      existingRecordIds: [],
      tauriReady: true,
      nowMs: nowMs + 5000,
      invokeFn,
      recordWork,
    });
    expect(second.sessionsCredited).toBe(0);
    expect(recordWork).toHaveBeenCalledTimes(1);
  });

  it("refreshes expiring OAuth sessions and saves rotated token to Convex", async () => {
    const nowMs = 5_000_000;
    const oldConn: TickTickConnection = {
      accessToken: "old_access",
      refreshToken: "old_refresh",
      expiresAt: nowMs + 60_000,
      userName: "oauth-user",
    };
    const rotatedConn: TickTickConnection = {
      accessToken: "new_access",
      refreshToken: "new_refresh",
      expiresAt: nowMs + 86_400_000,
      userName: "oauth-user",
    };

    const saveConnection = vi.fn(async () => ({ applied: true, revision: 6 }));
    const invokeFn = vi.fn(async (cmd: string, cmdArgs?: Record<string, unknown>) => {
      if (cmd === "ticktick_refresh_token") {
        expect(cmdArgs?.refreshToken).toBe("old_refresh");
        return rotatedConn as any;
      }
      expect(cmdArgs?.accessToken).toBe("new_access");
      return {
        expiredOrUnauthorized: false,
        error: null,
        focusSessions: [],
        focusAvailable: true,
        projectsCount: 1,
        completedTodayCount: 0,
        completedToday: [],
        openTasks: [],
        fetchedAtMs: nowMs,
      } satisfies TickTickSyncPayload as any;
    });

    const outcome = await runTickTickSync({
      accountId: "user_2",
      cloudState: { revision: 5, connection: oldConn },
      workRatio: 4,
      existingRecordIds: [],
      tauriReady: true,
      oauthConfig: { clientId: "cid", clientSecret: "csecret" },
      nowMs,
      invokeFn,
      saveConnection,
      recordWork: vi.fn(async () => ({ applied: true })),
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.updatedConnection?.accessToken).toBe("new_access");
    expect(saveConnection).toHaveBeenCalledWith({
      expectedRevision: 5,
      connection: rotatedConn,
    });
    expect(loadLocalTickTickState("user_2").lastCloudRevision).toBe(6);
  });

  it("prompts for reconnect rather than wiping tokens when OAuth expires without client secret", async () => {
    const nowMs = 5_000_000;
    const expiredConn: TickTickConnection = {
      accessToken: "expired_oauth",
      refreshToken: "android_refresh_token",
      expiresAt: nowMs - 10_000,
      userName: "android-user",
    };
    saveLocalTickTickState("user_3", {
      connection: expiredConn,
      lastCloudRevision: 4,
      pendingUpload: false,
      pendingDisconnect: false,
    });

    const invokeFn = vi.fn(async () => ({
      expiredOrUnauthorized: true,
      error: "Unauthorized",
      focusSessions: [],
      focusAvailable: false,
      projectsCount: 0,
      completedTodayCount: 0,
      completedToday: [],
      openTasks: [],
      fetchedAtMs: nowMs,
    } satisfies TickTickSyncPayload as any));

    const outcome = await runTickTickSync({
      accountId: "user_3",
      cloudState: { revision: 4, connection: expiredConn },
      workRatio: 4,
      existingRecordIds: [],
      tauriReady: true,
      oauthConfig: { clientId: "", clientSecret: "" },
      nowMs,
      invokeFn,
      recordWork: vi.fn(async () => ({ applied: true })),
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.needsReauth).toBe(true);
    expect(outcome.error).toContain("OAuth session expired");
    expect(loadLocalTickTickState("user_3").connection?.accessToken).toBe("expired_oauth");
  });
});
