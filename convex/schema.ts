import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  // Account commitments live independently of replaceable boundary lists.
  // There is deliberately no delete/replace mutation for this collection.
  permanentBlocks: defineTable({
    userId: v.string(),
    targetKind: v.union(v.literal("android"), v.literal("windows"), v.literal("website")),
    targetKey: v.string(),
    targetLabel: v.string(),
    createdAt: v.number(),
  }).index("by_user", ["userId"])
    .index("by_user_target", ["userId", "targetKind", "targetKey"]),

  focusState: defineTable({
    userId: v.string(),
    creditBalanceSeconds: v.number(),
    totalWorkSecondsToday: v.number(),
    totalScrollSecondsToday: v.number(),
    tasksCompletedToday: v.number(),
    lastResetDate: v.string(),
    updatedAt: v.number(),
    externalEarnedSeconds: v.optional(v.number()),
    externalSpentSeconds: v.optional(v.number()),
    externalDate: v.optional(v.string()),
    externalWorkSecondsToday: v.optional(v.number()),
    externalScrollSecondsToday: v.optional(v.number()),
    externalTasksCompletedToday: v.optional(v.number()),
  }).index("by_user", ["userId"]),

  blockedApps: defineTable({
    userId: v.string(),
    packageName: v.string(),
    appName: v.string(),
    isBlocked: v.boolean(),
    category: v.string(),
    specificShortsOnly: v.optional(v.boolean()),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_package", ["userId", "packageName"]),

  blockedWebsites: defineTable({
    userId: v.string(),
    domain: v.string(),
    displayName: v.string(),
    isBlocked: v.boolean(),
    category: v.string(),
    isCustom: v.optional(v.boolean()),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_domain", ["userId", "domain"]),

  workRecords: defineTable({
    userId: v.string(),
    recordId: v.string(),
    title: v.string(),
    durationMinutes: v.number(),
    timestamp: v.number(),
    source: v.string(),
    earnedMinutesCredited: v.number(),
    projectName: v.optional(v.string()),
    representsFocusSession: v.optional(v.boolean()),
  })
    .index("by_user", ["userId"])
    .index("by_user_record", ["userId", "recordId"]),

  // Version rows survive an intentionally empty collection, allowing clients
  // to distinguish "deleted everywhere" from "never synced".
  syncVersions: defineTable({
    userId: v.string(),
    collection: v.union(
      v.literal("blockedApps"),
      v.literal("blockedWebsites"),
      v.literal("appLimits"),
      v.literal("blockSchedules"),
      v.literal("targetGroups"),
      v.literal("permanentBlocks"),
      v.literal("usageCatalog"),
      v.literal("todayUsage"),
    ),
    updatedAt: v.number(),
  }).index("by_user_collection", ["userId", "collection"]),

  // Merged buckets: several apps/websites that should count as ONE target
  // (e.g. the YouTube app, the Morphe client and youtube.com). A target may
  // belong to at most one group; the group's daily limit applies to the
  // combined cross-device total of every member.
  targetGroups: defineTable({
    userId: v.string(),
    groupId: v.string(),
    name: v.string(),
    category: v.optional(v.string()),
    members: v.array(
      v.object({
        targetKind: v.union(v.literal("app"), v.literal("website")),
        targetKey: v.string(),
        targetLabel: v.string(),
      }),
    ),
    dailyLimitMinutes: v.optional(v.number()), // 0/undefined = no limit
    limitEnabled: v.optional(v.boolean()),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_group", ["userId", "groupId"]),

  // StayFree parity: per-app / per-site limits (daily cap + per-session cap).
  appLimits: defineTable({
    userId: v.string(),
    targetKind: v.string(), // "app" | "site" | "category"
    targetKey: v.string(), // packageName, domain, or category name
    label: v.optional(v.string()),
    dailyLimitMinutes: v.optional(v.number()), // 0/undefined = no limit
    sessionLimitMinutes: v.optional(v.number()),
    isBlockedNow: v.optional(v.boolean()),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_target", ["userId", "targetKind", "targetKey"]),

  // StayFree parity: scheduled blocks (e.g. Mon–Fri 09:00–17:00).
  blockSchedules: defineTable({
    userId: v.string(),
    scheduleId: v.string(),
    label: v.string(),
    targetKind: v.string(), // "app" | "site" | "category" | "all"
    targetKey: v.string(), // key or "*" for all
    days: v.array(v.number()), // 0=Sun..6=Sat
    startMinute: v.number(), // minutes since midnight
    endMinute: v.number(),
    isEnabled: v.boolean(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_schedule", ["userId", "scheduleId"]),

  // StayFree parity: focus / pomodoro sessions (earn credit on desktop too).
  focusSessions: defineTable({
    userId: v.string(),
    sessionId: v.string(),
    title: v.string(),
    durationMinutes: v.number(),
    timestamp: v.number(),
    source: v.string(),
    earnedMinutesCredited: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_session", ["userId", "sessionId"]),

  // StayFree parity: daily usage rollups for dateRange reports + cross-device stats.
  dailyUsage: defineTable({
    userId: v.string(),
    date: v.string(), // YYYY-MM-DD
    totalScreenMinutes: v.number(),
    appCount: v.number(),
    unlockCount: v.optional(v.number()),
    topApps: v.array(
      v.object({
        packageName: v.string(),
        appName: v.string(),
        minutes: v.number(),
      }),
    ),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_date", ["userId", "date"]),

  // A stable installation record.  Device IDs are generated and persisted by
  // each client; they are never inferred from a device name.
  devices: defineTable({
    userId: v.string(),
    deviceId: v.string(),
    name: v.string(),
    platform: v.union(v.literal("android"), v.literal("windows"), v.literal("browser")),
    appVersion: v.string(),
    trackingStatus: v.union(
      v.literal("active"),
      v.literal("paused"),
      v.literal("permission_required"),
      v.literal("error"),
    ),
    statusDetail: v.optional(v.string()),
    lastSeen: v.number(),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_device", ["userId", "deviceId"]),

  // Stable labels live apart from presence so heartbeats do not invalidate
  // expensive usage-summary and target-catalog subscriptions.
  deviceProfiles: defineTable({
    userId: v.string(), deviceId: v.string(), name: v.string(),
    platform: v.union(v.literal("android"), v.literal("windows"), v.literal("browser")),
  }).index("by_user_device", ["userId", "deviceId"]),

  // Absolute per-device counters make retries idempotent. Multiple devices
  // never overwrite one aggregate row, and summaries add the buckets.
  deviceUsage: defineTable({
    userId: v.string(),
    deviceId: v.string(),
    date: v.string(), // local device day, YYYY-MM-DD
    targetKind: v.union(v.literal("app"), v.literal("website")),
    targetKey: v.string(),
    targetLabel: v.string(),
    category: v.optional(v.string()),
    trackedSeconds: v.number(),
    leisureSeconds: v.optional(v.number()),
    blockedSeconds: v.optional(v.number()),
    launchCount: v.optional(v.number()),
    catalogedTrackedSeconds: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_user_date", ["userId", "date"])
    .index("by_date", ["date"])
    .index("by_user_usage_bucket", ["userId", "deviceId", "date", "targetKind", "targetKey"]),

  // One metadata/cumulative-counter row per installation/target rather than
  // scanning every historical day to populate the merge picker.
  usageCatalog: defineTable({
    userId: v.string(), deviceId: v.string(),
    targetKind: v.union(v.literal("app"), v.literal("website")),
    targetKey: v.string(), targetLabel: v.string(), category: v.optional(v.string()),
    trackedSeconds: v.number(), lastDate: v.string(),
  }).index("by_user_device_target", ["userId", "deviceId", "targetKind", "targetKey"]),

  usageCatalogState: defineTable({
    userId: v.string(), ready: v.boolean(),
  }).index("by_user", ["userId"]),

  // Archived target/device totals are monthly; small daily totals retain the
  // chart without retaining every old app/site/day counter.
  usageArchives: defineTable({
    userId: v.string(), month: v.string(),
    targets: v.array(v.object({
      deviceId: v.string(), targetKind: v.union(v.literal("app"), v.literal("website")),
      targetKey: v.string(), targetLabel: v.string(), category: v.optional(v.string()),
      trackedSeconds: v.number(), blockedSeconds: v.number(), launchCount: v.number(), lastDate: v.string(),
    })),
    days: v.array(v.object({ date: v.string(), trackedSeconds: v.number(), blockedSeconds: v.number() })),
    updatedAt: v.number(),
  }).index("by_user_month", ["userId", "month"]),

  // StayFree parity: global prefs (strict mode, reminders, exports).
  // workRatio / taskBonusMinutes are cross-platform synced settings (Android,
  // desktop, extension) with per-field timestamps for independent last-writer-wins.
  userPrefs: defineTable({
    userId: v.string(),
    strictMode: v.boolean(),
    strictEndsAt: v.optional(v.number()),
    // Opaque client-generated commitment identity. Approval requests are
    // bound to this value so an old email cannot unlock a later commitment.
    strictSessionId: v.optional(v.string()),
    // Server-only approval marker. The client may apply it only when both
    // values match the currently active commitment.
    strictApprovedEndsAt: v.optional(v.number()),
    strictApprovedAt: v.optional(v.number()),
    strictApprovedSessionId: v.optional(v.string()),
    strictNukeAfterFive: v.optional(v.boolean()),
    strictPreset: v.optional(v.string()),
    weeklyReport: v.boolean(),
    dailyReminderMinutes: v.optional(v.number()),
    globalDailyCapMinutes: v.optional(v.number()),
    workRatio: v.optional(v.number()),
    workRatioUpdatedAt: v.optional(v.number()),
    taskBonusMinutes: v.optional(v.number()),
    taskBonusMinutesUpdatedAt: v.optional(v.number()),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  // Nuke mode: total phone+PC lock until 10-min reset + coach check-in.
  nukeState: defineTable({
    userId: v.string(),
    isActive: v.boolean(),
    startedAt: v.number(),
    meditationCompletedAt: v.optional(v.number()),
    planText: v.optional(v.string()),
    unlockedAt: v.optional(v.number()),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  // Guardian configuration is frozen for the lifetime of an active strict
  // commitment. There is at most one row per account.
  strictGuardians: defineTable({
    userId: v.string(),
    email: v.string(),
    configuredAt: v.number(),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  // The raw approval token is never stored. A request is single-use and is
  // consumed transactionally by the internal HTTP approval handler.
  strictApprovalRequests: defineTable({
    userId: v.string(),
    strictSessionId: v.string(),
    strictEndsAt: v.number(),
    tokenHash: v.string(),
    expiresAt: v.number(),
    createdAt: v.number(),
    status: v.union(v.literal("pending"), v.literal("sent"), v.literal("failed"), v.literal("approved"), v.literal("expired")),
    consumedAt: v.optional(v.number()),
    sentAt: v.optional(v.number()),
    failedAt: v.optional(v.number()),
    failureReason: v.optional(v.string()),
  })
    .index("by_token_hash", ["tokenHash"])
    .index("by_user_created", ["userId", "createdAt"])
    .index("by_user_session", ["userId", "strictSessionId"]),

  // TickTick OAuth credentials are account-scoped and versioned so offline
  // clients cannot restore a link after another device disconnects it.
  ticktickConnections: defineTable({
    userId: v.string(),
    revision: v.number(),
    accessToken: v.optional(v.string()),
    refreshToken: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
    userName: v.optional(v.string()),
  }).index("by_user", ["userId"]),

  // Saved home coordinates are shared by the account. Home-only consent and
  // location permissions remain local to each installation.
  homeLocations: defineTable({
    userId: v.string(),
    revision: v.number(),
    place: v.optional(v.object({
      label: v.string(),
      latitude: v.number(),
      longitude: v.number(),
      radiusMeters: v.number(),
    })),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  // One account-shared removal reminder configuration. Media metadata and its
  // private storage object are replaced together; undefined storageId is a
  // deletion tombstone when mediaUpdatedAt advances.
  removalReminders: defineTable({
    userId: v.string(),
    revision: v.number(),
    enabled: v.boolean(),
    enabledUpdatedAt: v.number(),
    mediaUpdatedAt: v.number(),
    media: v.optional(v.object({
      storageId: v.id("_storage"),
      sha256: v.string(),
      mimeType: v.string(),
      name: v.string(),
      bytes: v.number(),
    })),
  }).index("by_user", ["userId"]),

  // Account-owned Strict access configuration, versioned independently from
  // the shared policy snapshot so device-local configuration cannot erase it.
  strictAccess: defineTable({
    userId: v.string(),
    method: v.union(v.literal("timer"), v.literal("schedules"), v.literal("pin"), v.literal("charger"), v.literal("cooldown"), v.literal("approval")),
    methods: v.optional(v.array(v.union(v.literal("timer"), v.literal("schedules"), v.literal("pin"), v.literal("charger"), v.literal("cooldown"), v.literal("approval")))),
    cooldownMinutes: v.number(),
    preventUninstall: v.boolean(),
    blockDeviceSettings: v.boolean(),
    blockRecents: v.boolean(),
    blockSplitScreen: v.boolean(),
    blockReinstalledApps: v.boolean(),
    pinHash: v.optional(v.string()),
    pinSalt: v.optional(v.string()),
    revision: v.number(),
    unlockRequestedAt: v.optional(v.number()),
    unlockEndsAt: v.optional(v.number()),
    unlockSessionId: v.optional(v.string()),
    pinFailures: v.optional(v.number()),
    pinBlockedUntil: v.optional(v.number()),
  }).index("by_user", ["userId"]),
});
