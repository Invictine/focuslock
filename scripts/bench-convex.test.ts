/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { it } from "vitest";
import { performance } from "node:perf_hooks";
import schema from "../convex/schema";
import { api } from "../convex/_generated/api";

const modules = import.meta.glob("../convex/**/*.ts");

it("benchmarks Convex sync, snapshot, usage summary, and batch writes", async () => {
  const t = convexTest(schema, modules).withIdentity({ subject: "bench-user" });
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);

  // Seed realistic boundary state: 100 sites, 50 apps, 20 permanent blocks, 5 groups, 10 limits, 5 schedules, 100 work records
  await t.mutation(api.focus.saveBlockedWebsites, {
    sites: Array.from({ length: 100 }, (_, i) => ({
      domain: `site-${i}.example.com`,
      displayName: `Site ${i}`,
      isBlocked: i % 2 === 0,
      category: i % 3 === 0 ? "Social" : "Video",
    })),
    updatedAt: now,
  });
  await t.mutation(api.focus.saveBlockedApps, {
    apps: Array.from({ length: 50 }, (_, i) => ({
      packageName: `com.app.${i}`,
      appName: `App ${i}`,
      isBlocked: i % 2 === 0,
      category: "Social",
    })),
    updatedAt: now,
  });
  await t.mutation(api.focus.addPermanentBlocks, {
    targets: Array.from({ length: 20 }, (_, i) => ({
      targetKind: "website" as const,
      targetKey: `perma-${i}.example.org`,
      targetLabel: `Perma ${i}`,
    })),
  });
  await t.mutation(api.groups.saveGroups, {
    groups: Array.from({ length: 5 }, (_, i) => ({
      groupId: `group-${i}`,
      name: `Group ${i}`,
      members: [
        { targetKind: "app" as const, targetKey: `com.app.${i}`, targetLabel: `App ${i}` },
        { targetKind: "website" as const, targetKey: `site-${i}.example.com`, targetLabel: `Site ${i}` },
      ],
      dailyLimitMinutes: 30,
      limitEnabled: true,
    })),
    updatedAt: now,
  });
  await t.mutation(api.focus.saveAppLimits, {
    limits: Array.from({ length: 10 }, (_, i) => ({
      targetKind: "site",
      targetKey: `site-${i}.example.com`,
      label: `Site ${i}`,
      dailyLimitMinutes: 25,
    })),
    updatedAt: now,
  });
  await t.mutation(api.focus.saveSchedules, {
    schedules: Array.from({ length: 5 }, (_, i) => ({
      scheduleId: `sched-${i}`,
      label: `Work ${i}`,
      targetKind: "all",
      targetKey: "*",
      days: [1, 2, 3, 4, 5],
      startMinute: 540,
      endMinute: 1020,
      isEnabled: true,
    })),
    updatedAt: now,
  });
  for (let i = 0; i < 40; i++) {
    await t.mutation(api.focus.addWorkRecord, {
      recordId: `rec-${i}`,
      title: `Task ${i}`,
      durationMinutes: 25,
      timestamp: now - i * 3600_000,
      source: "ticktick",
      earnedMinutesCredited: 6,
    });
  }

  // Seed 20 days x 20 targets x 2 devices = 800 deviceUsage rows
  for (const deviceId of ["win-1", "android-1"]) {
    const buckets = [];
    for (let d = 0; d < 20; d++) {
      const date = new Date(now - d * 86_400_000).toISOString().slice(0, 10);
      for (let k = 0; k < 20; k++) {
        buckets.push({
          date,
          targetKind: (k % 2 === 0 ? "website" : "app") as "website" | "app",
          targetKey: k % 2 === 0 ? `site-${k}.example.com` : `com.app.${k}`,
          targetLabel: `Target ${k}`,
          category: "Social",
          trackedSeconds: 300 + k * 10,
          blockedSeconds: 15,
          launchCount: 2,
          updatedAt: now - d * 1000,
        });
      }
    }
    await t.mutation(api.usage.recordUsageBatch, { deviceId, buckets });
  }

  // 1. Measure getSyncPulse: legacy sentinel vs conditional unchanged
  const pulseStart = performance.now();
  let pulseBytes = 0;
  let lastPulse: any;
  for (let i = 0; i < 20; i++) {
    const res = await t.query(api.focus.getSyncPulse, {
      sitesUpdatedAt: -1,
      prefsUpdatedAt: -1,
      nukeUpdatedAt: -1,
      knownPolicyVersion: "",
      usageDate: today,
    });
    pulseBytes = JSON.stringify(res).length;
    lastPulse = res;
  }
  const pulseMs = performance.now() - pulseStart;

  const pulseOptStart = performance.now();
  let pulseOptBytes = 0;
  for (let i = 0; i < 20; i++) {
    const res = await t.query(api.focus.getSyncPulse, {
      sitesUpdatedAt: lastPulse.sitesUpdatedAt,
      prefsUpdatedAt: lastPulse.prefsUpdatedAt,
      nukeUpdatedAt: lastPulse.nukeUpdatedAt,
      knownPolicyVersion: lastPulse.policyVersion,
      knownPermanentUpdatedAt: lastPulse.permanentUpdatedAt ?? 0,
    });
    pulseOptBytes = JSON.stringify(res).length;
  }
  const pulseOptMs = performance.now() - pulseOptStart;

  // 2. Measure getSnapshot initial vs unchanged (legacy vs conditional)
  const snapFull = await t.query(api.focus.getSnapshot, {
    usageDate: today,
    includeKnownTargets: true,
    knownPermanentUpdatedAt: -1,
    knownCatalogUpdatedAt: -1,
    knownUsageUpdatedAt: -1,
  });
  const snapFullBytes = JSON.stringify(snapFull).length;
  const snapUnchangedStart = performance.now();
  let snapUnchangedBytes = 0;
  for (let i = 0; i < 20; i++) {
    const res = await t.query(api.focus.getSnapshot, {
      knownVersion: snapFull.version,
      knownGroupsUpdatedAt: now,
      usageDate: today,
      includeKnownTargets: true,
    });
    snapUnchangedBytes = JSON.stringify(res).length;
  }
  const snapUnchangedMs = performance.now() - snapUnchangedStart;

  const snapOptStart = performance.now();
  let snapOptBytes = 0;
  for (let i = 0; i < 20; i++) {
    const res = await t.query(api.focus.getSnapshot, {
      knownVersion: snapFull.version,
      knownGroupsUpdatedAt: now,
      knownPermanentUpdatedAt: snapFull.permanentUpdatedAt,
      knownCatalogUpdatedAt: snapFull.catalogUpdatedAt,
      knownUsageUpdatedAt: snapFull.usageUpdatedAt,
      usageDate: today,
      includeKnownTargets: true,
    });
    snapOptBytes = JSON.stringify(res).length;
  }
  const snapOptMs = performance.now() - snapOptStart;

  // 3. Measure getUsageSummary today-only vs getPolicyUsageSummary
  const sumTodayStart = performance.now();
  let sumTodayBytes = 0;
  for (let i = 0; i < 20; i++) {
    const res = await t.query(api.usage.getUsageSummary, { fromDate: today, toDate: today });
    sumTodayBytes = JSON.stringify(res).length;
  }
  const sumTodayMs = performance.now() - sumTodayStart;

  const policyUsageStart = performance.now();
  let policyUsageBytes = 0;
  for (let i = 0; i < 20; i++) {
    const res = await t.query(api.usage.getPolicyUsageSummary, { date: today });
    policyUsageBytes = JSON.stringify(res).length;
  }
  const policyUsageMs = performance.now() - policyUsageStart;

  // 4. Measure recordUsageBatch (20 buckets: 5 dirty, 15 unchanged)
  const batchStart = performance.now();
  for (let i = 0; i < 10; i++) {
    await t.mutation(api.usage.recordUsageBatch, {
      deviceId: "win-1",
      buckets: Array.from({ length: 20 }, (_, k) => ({
        date: today,
        targetKind: (k % 2 === 0 ? "website" : "app") as "website" | "app",
        targetKey: k % 2 === 0 ? `site-${k}.example.com` : `com.app.${k}`,
        targetLabel: `Target ${k}`,
        category: "Social",
        trackedSeconds: 300 + k * 10 + (k < 5 ? (i + 1) * 10 : 0),
        blockedSeconds: 15,
        launchCount: 2,
        updatedAt: now + (i + 1) * 1000,
      })),
    });
  }
  const batchMs = performance.now() - batchStart;

  console.log("CONVEX_BENCH", JSON.stringify({
    getSyncPulse20x: { totalMs: Number(pulseMs.toFixed(2)), msPerCall: Number((pulseMs / 20).toFixed(2)), payloadBytes: pulseBytes },
    getSyncPulseOpt20x: { totalMs: Number(pulseOptMs.toFixed(2)), msPerCall: Number((pulseOptMs / 20).toFixed(2)), payloadBytes: pulseOptBytes },
    getSnapshotFull: { payloadBytes: snapFullBytes },
    getSnapshotUnchanged20x: { totalMs: Number(snapUnchangedMs.toFixed(2)), msPerCall: Number((snapUnchangedMs / 20).toFixed(2)), payloadBytes: snapUnchangedBytes },
    getSnapshotOptUnchanged20x: { totalMs: Number(snapOptMs.toFixed(2)), msPerCall: Number((snapOptMs / 20).toFixed(2)), payloadBytes: snapOptBytes },
    getUsageSummaryToday20x: { totalMs: Number(sumTodayMs.toFixed(2)), msPerCall: Number((sumTodayMs / 20).toFixed(2)), payloadBytes: sumTodayBytes },
    getPolicyUsageSummary20x: { totalMs: Number(policyUsageMs.toFixed(2)), msPerCall: Number((policyUsageMs / 20).toFixed(2)), payloadBytes: policyUsageBytes },
    recordUsageBatch10x: { totalMs: Number(batchMs.toFixed(2)), msPerCall: Number((batchMs / 10).toFixed(2)) },
  }));
});
