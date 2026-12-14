import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function dirSize(dir) {
  let total = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += await dirSize(full);
    else if (e.isFile()) total += (await fs.stat(full)).size;
  }
  return total;
}

async function fileSize(file) {
  return (await fs.stat(file).catch(() => ({ size: 0 }))).size;
}

async function benchExtensionBundles() {
  const distDir = path.join(root, 'extension', 'dist');
  const unpackedDir = path.join(root, 'build', 'extension-unpacked');
  const desktopDistDir = path.join(root, 'desktop', 'dist');
  return {
    extensionDist: {
      cloudSyncBytes: await fileSize(path.join(distDir, 'cloud-sync.js')),
      popupBytes: await fileSize(path.join(distDir, 'popup.js')),
      optionsAuthBytes: await fileSize(path.join(distDir, 'options-auth.js')),
      totalDistBytes: await dirSize(distDir),
      unpackedBytes: await dirSize(unpackedDir),
    },
    desktopDist: {
      totalBytes: await dirSize(desktopDistDir),
      assetsBytes: await dirSize(path.join(desktopDistDir, 'assets')),
      targetIconsBytes: await dirSize(path.join(desktopDistDir, 'target-icons')),
    },
  };
}

async function benchExtensionRuntime() {
  const [matcherSrc, policySrc, storeSrc, restrictedSrc, featuresSrc, bridgeSrc, swSrc] = await Promise.all([
    fs.readFile(path.join(root, 'extension', 'src', 'matcher.js'), 'utf8'),
    fs.readFile(path.join(root, 'extension', 'src', 'policy.js'), 'utf8'),
    fs.readFile(path.join(root, 'extension', 'src', 'store.js'), 'utf8'),
    fs.readFile(path.join(root, 'extension', 'src', 'restricted.js'), 'utf8'),
    fs.readFile(path.join(root, 'extension', 'src', 'features.js'), 'utf8'),
    fs.readFile(path.join(root, 'extension', 'src', 'desktop-bridge.js'), 'utf8'),
    fs.readFile(path.join(root, 'extension', 'background', 'service-worker.js'), 'utf8'),
  ]);

  let fakeNow = Date.UTC(2026, 11, 13, 12, 0, 0);
  const storageLocal = new Map();
  const storageSession = new Map();
  let storageReads = 0;
  let storageWrites = 0;
  let storageBytesWritten = 0;
  let sessionWrites = 0;
  const handlers = {};
  const event = (name) => ({ addListener(fn) { handlers[name] = fn; } });

  const today = '2026-12-13';
  const stats = {};
  const leisureStats = {};
  for (let d = 0; d < 30; d++) {
    const dt = new Date(fakeNow - d * 86_400_000).toISOString().slice(0, 10);
    stats[dt] = {};
    leisureStats[dt] = {};
    for (let i = 0; i < 150; i++) {
      stats[dt][`site-${i}.example.com`] = 120 + i;
      if (i < 20) leisureStats[dt][`site-${i}.example.com`] = 30;
    }
  }
  const cloudSites = [];
  for (let i = 0; i < 1000; i++) {
    cloudSites.push({ domain: `blocked-${i}.example.com`, isBlocked: i % 2 === 0, category: 'Social' });
  }
  cloudSites.push({ domain: 'reddit.com', isBlocked: true, category: 'Social' });
  cloudSites.push({ domain: 'youtube.com', isBlocked: true, category: 'Video' });

  const permanentSites = [];
  for (let i = 0; i < 200; i++) permanentSites.push(`perma-${i}.example.org`);

  const blockedLog = [];
  for (let i = 0; i < 200; i++) {
    blockedLog.push({ ts: fakeNow - i * 1000, url: `https://blocked-${i}.example.com/`, domain: `blocked-${i}.example.com`, listId: 'l1', listName: 'Social' });
  }

  const initialState = {
    version: 1,
    createdAt: fakeNow - 30 * 86_400_000,
    lists: [
      { id: 'l1', name: 'Daily', mode: 'blacklist', enabled: true, alwaysOn: true, sites: Array.from({ length: 40 }, (_, i) => `daily-${i}.example.net`), exceptions: ['docs.daily-0.example.net'], lockedUntil: 0, dailyLimitMin: 30 },
      { id: 'l2', name: 'Work', mode: 'blacklist', enabled: true, alwaysOn: true, sites: Array.from({ length: 40 }, (_, i) => `work-${i}.example.net`), exceptions: [], lockedUntil: 0, dailyLimitMin: 0 },
    ],
    schedules: [],
    nuclear: { active: false, until: 0, allow: ['docs.google.com', 'mail.google.com'] },
    snoozes: {},
    permanentSites,
    youtubeChannels: [],
    stats,
    leisureStats,
    blockedLog,
    blockedTotal: 200,
    cloudSites,
    cloudSitesLoaded: true,
    cloudSitesSyncedAt: fakeNow,
    cloudPolicy: {
      state: { creditBalanceSeconds: 600 },
      groups: [
        { groupId: 'g1', name: 'Social', members: [{ targetKind: 'website', targetKey: 'reddit.com', targetLabel: 'Reddit' }], dailyLimitMinutes: 30, limitEnabled: true },
      ],
      limits: [
        { targetKind: 'site', targetKey: 'news.ycombinator.com', dailyLimitMinutes: 20 },
      ],
      schedules: [],
    },
    cloudUsage: { date: today, targets: [], groups: [] },
    cloudPrefs: { strictMode: false, strictEndsAt: 0 },
    cloudNuke: { isActive: false, startedAt: 0 },
    strictMode: false,
    strictEndsAt: 0,
    browserFrog: { enabled: false, wakeHour: 5, requiredSeconds: 1800 },
    settings: { idleTimeoutSec: 60, blockedDelayNote: true, quotes: true },
  };
  storageLocal.set('focuslock.v1', JSON.stringify(initialState));

  const chrome = {
    runtime: {
      id: 'focuslock-bench',
      getURL: (p) => `chrome-extension://focuslock-bench/${p}`,
      onMessage: event('message'),
      onInstalled: event('installed'),
      onStartup: event('startup'),
    },
    permissions: { async contains() { return true; }, onAdded: event('pAdd'), onRemoved: event('pRem') },
    tabs: {
      onActivated: event('activated'), onUpdated: event('updated'), onRemoved: event('removed'),
      async query() { return [{ id: 1, url: 'https://github.com/Invictine/focuslock' }]; },
      async update() {},
      async get() { return { id: 1, url: 'https://github.com/Invictine/focuslock' }; },
    },
    windows: {
      WINDOW_ID_NONE: -1, onFocusChanged: event('focus'), onBoundsChanged: event('bounds'),
      onCreated: event('wCreated'), onRemoved: event('wRemoved'),
      async getLastFocused() { return { focused: true }; },
    },
    webNavigation: {
      onBeforeNavigate: event('beforeNav'), onCommitted: event('committed'),
      onHistoryStateUpdated: event('history'), onReferenceFragmentUpdated: event('fragment'),
    },
    alarms: { onAlarm: event('alarm'), async create() {} },
    idle: { queryState(_t, cb) { cb('active'); } },
    storage: {
      local: {
        async get(key) {
          storageReads++;
          const raw = storageLocal.get(key);
          return raw === undefined ? {} : { [key]: JSON.parse(raw) };
        },
        async set(values) {
          storageWrites++;
          for (const [k, v] of Object.entries(values)) {
            const json = JSON.stringify(v);
            storageBytesWritten += json.length;
            storageLocal.set(k, json);
          }
        },
      },
      session: {
        async get(key) {
          const raw = storageSession.get(key);
          return raw === undefined ? {} : { [key]: JSON.parse(raw) };
        },
        async set(values) {
          sessionWrites++;
          for (const [k, v] of Object.entries(values)) storageSession.set(k, JSON.stringify(v));
        },
      },
    },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    notifications: { create() {} },
  };

  let lockQueue = Promise.resolve();
  class FakeDate extends Date { static now() { return fakeNow; } }
  const context = {
    chrome,
    self: {},
    console,
    URL,
    Date: FakeDate,
    Map, Set, WeakMap, Promise, Math, JSON, Object, String, Number, Array, Boolean, RegExp, Error,
    structuredClone,
    setTimeout, clearTimeout, setInterval, clearInterval,
    navigator: { locks: { request(_k, fn) { const p = lockQueue.then(fn, fn); lockQueue = p.catch(() => {}); return p; } } },
  };
  context.self = context;
  vm.createContext(context);
  vm.runInContext(matcherSrc, context);
  vm.runInContext(featuresSrc, context);
  vm.runInContext(storeSrc, context);
  vm.runInContext(policySrc, context);
  vm.runInContext(restrictedSrc, context);
  vm.runInContext(bridgeSrc, context);
  context.importScripts = () => {};
  context.FocusLockCloud = {
    async syncUsage() { return { ok: false, signedIn: false }; },
    async refreshAuth() { return {}; },
    async getSnapshot() { return {}; },
    async signOut() { return {}; },
    async status() { return { signedIn: false }; },
  };
  vm.runInContext(swSrc, context);

  const loaded = await context.FocusLockStore.load();
  const urls = [
    'https://github.com/Invictine/focuslock',
    'https://sub.blocked-420.example.com/feed',
    'https://blocked-999.example.com/item',
    'https://perma-150.example.org/home',
    'https://daily-10.example.net/article',
    'https://docs.daily-0.example.net/readme',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://en.wikipedia.org/wiki/Main_Page',
  ];

  // Warmup
  for (let i = 0; i < 20; i++) context.FocusLockEngine.verdictFor(urls[i % urls.length], loaded, fakeNow);

  const VERDICT_ITERS = 2000;
  const vStart = performance.now();
  let blockedCount = 0;
  for (let i = 0; i < VERDICT_ITERS; i++) {
    const res = context.FocusLockEngine.verdictFor(urls[i % urls.length], loaded, fakeNow);
    if (res.blocked) blockedCount++;
  }
  const vMs = performance.now() - vStart;

  // Reset I/O counters before active slice flush bench
  storageReads = 0;
  storageWrites = 0;
  storageBytesWritten = 0;
  sessionWrites = 0;

  await context.ensureState();
  // Simulate 50 active browsing verdict/slice ticks (2s each) on an allowed site
  storageReads = 0; storageWrites = 0; storageBytesWritten = 0; sessionWrites = 0;
  const FLUSH_ITERS = 50;
  const fStart = performance.now();
  for (let i = 0; i < FLUSH_ITERS; i++) {
    fakeNow += 2000;
    await context.flushActiveSlice(fakeNow);
  }
  const fMs = performance.now() - fStart;

  return {
    verdict: {
      iters: VERDICT_ITERS,
      totalMs: Number(vMs.toFixed(2)),
      usPerVerdict: Number(((vMs * 1000) / VERDICT_ITERS).toFixed(2)),
      opsPerSec: Math.round((VERDICT_ITERS / vMs) * 1000),
      blockedCount,
    },
    flush50Ticks: {
      iters: FLUSH_ITERS,
      totalMs: Number(fMs.toFixed(2)),
      msPerTick: Number((fMs / FLUSH_ITERS).toFixed(2)),
      storageReads,
      storageWrites,
      storageBytesWritten,
      sessionWrites,
    },
  };
}

const bundles = await benchExtensionBundles();
const runtime = await benchExtensionRuntime();
console.log(JSON.stringify({ bundles, runtime }, null, 2));
