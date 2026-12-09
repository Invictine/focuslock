import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../src/desktop-bridge.js', import.meta.url), 'utf8');

function event() {
  const listeners = new Set();
  return {
    addListener: listener => listeners.add(listener),
    removeListener: listener => listeners.delete(listener),
    fire: (...args) => [...listeners].forEach(listener => listener(...args)),
    get size() { return listeners.size; }
  };
}

function harness(overrides = {}) {
  const ports = [];
  let connectAttempts = 0;
  const windowQueries = [];
  const windows = [
    { id: 10, type: 'normal', state: 'normal', left: 11, top: 12, width: 900, height: 700,
      tabs: [{ active: true, title: 'Example page', url: 'https://private.example/path' }] },
    { id: 13, type: 'normal', state: 'normal', incognito: true, left: 20, top: 30, width: 800, height: 600,
      tabs: [{ active: true, title: 'Private page', url: 'https://private.example/secret' }] },
    { id: 11, type: 'popup', state: 'normal', tabs: [{ active: true, title: 'Popup' }] },
    { id: 12, type: 'normal', state: 'minimized', tabs: [{ active: true, title: 'Hidden' }] }
  ];
  const chrome = {
    runtime: {
      lastError: null,
      connectNative(host) {
        connectAttempts += 1;
        if (overrides.connectThrows) throw new Error('Specified native messaging host not found.');
        const port = {
          host,
          messages: [],
          onDisconnect: event(),
          onMessage: event(),
          postMessage(message) { this.messages.push(message); },
          disconnect() { this.disconnected = true; }
        };
        ports.push(port);
        return port;
      }
    },
    windows: {
      getAll: async query => {
        windowQueries.push(query);
        return overrides.windows ? overrides.windows() : windows;
      },
      onFocusChanged: event(), onBoundsChanged: event(), onCreated: event(), onRemoved: event()
    },
    tabs: { onActivated: event(), onUpdated: event() },
    permissions: {
      contains: async query => { chrome.lastPermissionQuery = query; return true; },
      onAdded: event(), onRemoved: event()
    },
    extension: { isAllowedIncognitoAccess: async () => overrides.incognitoAllowed !== false },
    alarms: {
      create: (...args) => { chrome.alarm = args; },
      clear: async name => { chrome.clearedAlarm = name; return true; },
      onAlarm: event()
    }
  };
  const timerApi = overrides.timerApi || { setInterval, clearInterval, setTimeout, clearTimeout };
  const context = { self: {}, globalThis: {}, ...timerApi, Promise };
  vm.runInNewContext(source, context);
  return { bridge: context.self.FocusLockDesktopBridge, chrome, ports, windows, windowQueries,
    get connectAttempts() { return connectAttempts; } };
}

function fakeTimers() {
  let now = 0;
  let id = 0;
  const tasks = new Map();
  return {
    setTimeout(callback, delay) {
      const task = { id: ++id, callback, at: now + delay, cancelled: false };
      tasks.set(task.id, task);
      return task.id;
    },
    clearTimeout(taskId) {
      const task = tasks.get(taskId);
      if (task) task.cancelled = true;
    },
    setInterval() { return ++id; },
    clearInterval() {},
    advance(milliseconds) {
      now += milliseconds;
      let task;
      while ((task = [...tasks.values()].filter(item => !item.cancelled && item.at <= now)
        .sort((left, right) => left.at - right.at)[0])) {
        tasks.delete(task.id);
        task.callback();
      }
    }
  };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('sends native heartbeat with visible window titles and permission state, never URLs', async () => {
  const { bridge, chrome, ports } = harness();
  bridge.start(chrome);
  await tick();
  assert.equal(ports.length, 1);
  assert.equal(ports[0].host, 'com.focuslock.browser');
  assert.deepEqual(JSON.parse(JSON.stringify(ports[0].messages[0])), {
    type: 'heartbeat', version: 1, allUrls: true, incognitoAllowed: true,
    windows: [
      { id: 10, title: 'Example page', incognito: false, left: 11, top: 12, width: 900, height: 700 },
      { id: 13, title: 'Private page', incognito: true, left: 20, top: 30, width: 800, height: 600 }
    ]
  });
  assert.equal(JSON.stringify(chrome.lastPermissionQuery), JSON.stringify({
    origins: ['http://*/*', 'https://*/*']
  }));
  assert.equal(JSON.stringify(ports[0].messages[0]).includes('private.example'), false);
  bridge.stop();
});

test('reports website popup windows but excludes browser UI popups', async () => {
  const windows = [
    { id: 21, type: 'popup', state: 'normal', left: 2, top: 3, width: 640, height: 480,
      tabs: [{ active: true, title: 'Detached article', url: 'https://news.example/article' }] },
    { id: 22, type: 'popup', state: 'normal', left: 4, top: 5, width: 360, height: 540,
      tabs: [{ active: true, title: 'FocusLock', url: 'chrome-extension://abc/popup.html' }] },
    { id: 23, type: 'popup', state: 'normal', tabs: [{ active: true, title: 'Profile' }] }
  ];
  const { bridge, chrome, ports, windowQueries } = harness({ windows: async () => windows });
  bridge.start(chrome);
  await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(windowQueries[0])), {
    populate: true, windowTypes: ['normal', 'popup']
  });
  assert.deepEqual(JSON.parse(JSON.stringify(ports[0].messages[0].windows)), [
    { id: 21, title: 'Detached article', incognito: false, left: 2, top: 3, width: 640, height: 480 }
  ]);
  bridge.stop();
});

test('caps reports and titles', async () => {
  const longTitle = 'x'.repeat(900);
  const { bridge, chrome, ports } = harness({
    windows: async () => Array.from({ length: 140 }, (_, id) => ({
      id, type: 'normal', state: 'normal', title: longTitle, tabs: [{ active: true, title: longTitle }]
    }))
  });
  bridge.start(chrome);
  await tick();
  assert.equal(ports[0].messages[0].windows.length, 128);
  assert.equal(ports[0].messages[0].windows[0].title.length, 512);
  bridge.stop();
});

test('reports normal windows when incognito access is disabled', async () => {
  const { bridge, chrome, ports } = harness({ incognitoAllowed: false });
  bridge.start(chrome);
  await tick();
  const heartbeat = JSON.parse(JSON.stringify(ports[0].messages[0]));
  assert.equal(heartbeat.incognitoAllowed, false);
  assert.ok(heartbeat.windows.some(window => window.id === 10 && window.incognito === false));
  bridge.stop();
});

test('missing native host or incomplete Chrome APIs are safe and use the retry alarm', () => {
  const { bridge, chrome, ports } = harness({ connectThrows: true });
  assert.doesNotThrow(() => bridge.start(chrome));
  assert.ok(chrome.alarm);
  assert.equal(ports.length, 0);
  bridge.stop();

  const context = { self: {}, globalThis: {}, setInterval, clearInterval, setTimeout, clearTimeout, Promise };
  vm.runInNewContext(source, context);
  assert.doesNotThrow(() => context.self.FocusLockDesktopBridge.start({ runtime: {} }));
});

test('an unregistered host gets six quick attempts then waits for the recovery alarm', async () => {
  const timerApi = fakeTimers();
  const state = harness({ connectThrows: true, timerApi });
  state.bridge.start(state.chrome);
  assert.equal(state.connectAttempts, 1);
  assert.equal(state.chrome.alarm[1].periodInMinutes, 1);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    timerApi.advance(5000);
    await tick();
  }
  assert.equal(state.connectAttempts, 7);
  timerApi.advance(5000);
  await tick();
  assert.equal(state.connectAttempts, 7, 'it should stop rapid retries after six retries');
  state.chrome.alarms.onAlarm.fire({ name: 'focuslock-desktop-bridge-reconnect' });
  assert.equal(state.connectAttempts, 8, 'the minute alarm provides a later recovery attempt');
  state.bridge.stop();
});

test('the recovery alarm refreshes an existing connection heartbeat', async () => {
  const { bridge, chrome, ports } = harness();
  bridge.start(chrome);
  await tick();
  const before = ports[0].messages.length;
  assert.equal(chrome.alarm[0], 'focuslock-desktop-bridge-reconnect');
  assert.equal(chrome.alarm[1].periodInMinutes, 1);
  chrome.alarms.onAlarm.fire({ name: 'focuslock-desktop-bridge-reconnect' });
  await tick();
  assert.equal(ports.length, 1);
  assert.ok(ports[0].messages.length > before);
  bridge.stop();
  assert.equal(chrome.clearedAlarm, 'focuslock-desktop-bridge-reconnect');
});

test('disconnect retries after five seconds and ignores stale port events', async () => {
  const { bridge, chrome, ports } = harness();
  bridge.start(chrome);
  await tick();
  const first = ports[0];
  chrome.runtime.lastError = { message: 'Native host has exited.' };
  first.onDisconnect.fire();
  chrome.runtime.lastError = null;
  assert.equal(chrome.alarm[0], 'focuslock-desktop-bridge-reconnect');
  await new Promise(resolve => setTimeout(resolve, 5100));
  await tick();
  assert.equal(ports.length, 2);
  first.onDisconnect.fire();
  assert.equal(ports[1].disconnected, undefined);
  bridge.stop();
});

test('an in-flight snapshot from a disconnected port is discarded', async () => {
  let resolveWindows;
  const { bridge, chrome, ports } = harness({
    windows: () => new Promise(resolve => { resolveWindows = resolve; })
  });
  bridge.start(chrome);
  assert.equal(ports.length, 1);
  ports[0].onDisconnect.fire();
  resolveWindows([]);
  await tick();
  assert.equal(ports[0].messages.length, 0);
  bridge.stop();
});

test('start is idempotent, change events request a fresh heartbeat, stop detaches listeners', async () => {
  const { bridge, chrome, ports } = harness();
  bridge.start(chrome);
  bridge.start(chrome);
  await tick();
  assert.equal(ports.length, 1);
  const count = ports[0].messages.length;
  chrome.tabs.onUpdated.fire(1, { title: 'Changed' });
  await tick();
  assert.ok(ports[0].messages.length > count);
  assert.equal(chrome.tabs.onUpdated.size, 1);
  bridge.stop();
  assert.equal(chrome.tabs.onUpdated.size, 0);
  assert.equal(ports[0].disconnected, true);
});

test('delivers only validated desktop policy snapshots and rejects stale ports', async () => {
  const policies = [];
  const { bridge, chrome, ports } = harness();
  bridge.start(chrome, policy => policies.push(policy));
  await tick();
  const first = ports[0];
  first.onMessage.fire({ ok: true, desktopFrog: {
    setupComplete: true, enabled: true, emergencyDisabled: false, locked: true,
    domains: ['docs.google.com']
  }});
  first.onMessage.fire({ ok: true, desktopFrog: {
    setupComplete: true, enabled: true, emergencyDisabled: false, locked: true,
    domains: ['docs.google.com', 'https://evil.example/path']
  }});
  assert.equal(policies.length, 1);
  assert.equal(policies[0].domains[0], 'docs.google.com');
  first.onDisconnect.fire();
  await new Promise(resolve => setTimeout(resolve, 5100));
  await tick();
  assert.equal(ports.length, 2);
  first.onMessage.fire({ ok: true, desktopFrog: {
    setupComplete: true, enabled: false, emergencyDisabled: true, locked: false, domains: []
  }});
  assert.equal(policies.length, 1, 'messages from a disconnected generation are ignored');
  ports[1].onMessage.fire({ ok: true, desktopFrog: {
    setupComplete: true, enabled: false, emergencyDisabled: true, locked: false, domains: []
  }});
  assert.equal(policies.length, 2);
  bridge.stop();
});

test('forwards optional restrictedBrowsing policy snapshots without breaking frog policies', async () => {
  const frogPolicies = [];
  const restrictedPolicies = [];
  const { bridge, chrome, ports } = harness();
  bridge.start(chrome, policy => frogPolicies.push(policy), policy => restrictedPolicies.push(policy));
  await tick();
  ports[0].onMessage.fire({
    ok: true,
    restrictedBrowsing: { sites: ['youtube'], revision: 'rev-9' },
    desktopFrog: { setupComplete: false, enabled: false, emergencyDisabled: false, locked: false, domains: [] },
  });
  await tick();
  assert.equal(frogPolicies.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(restrictedPolicies)), [{ sites: ['youtube'], revision: 'rev-9' }]);
  bridge.stop();
});
