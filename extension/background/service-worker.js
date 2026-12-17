/* FocusLock service worker — tracking + blocking engine (Cold Turkey core). */
importScripts('../src/matcher.js', '../src/features.js', '../src/store.js', '../src/policy.js', '../src/restricted.js', '../dist/cloud-sync.js', '../src/desktop-bridge.js');
self.FocusLockDesktopBridge.start(
  chrome,
  policy => applyDesktopFrogPolicy(policy),
  policy => updateAiTopicPolicy(policy),
);

const M = self.FocusLockMatcher;
const Store = self.FocusLockStore;
const Restricted = self.FocusLockRestricted;
const storageAccessReady = chrome.storage.local.setAccessLevel
  ? chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
  : Promise.resolve();

let mem = {
  state: null,
  cur: { tabId: -1, url: '', since: 0 },
  focused: false,
  lastEnforced: new Map(), // tabId -> last URL a verdict was delivered for
  lastAttempt: new Map(), // tabId -> { url, at }, deduplicates duplicate browser events
  lastFlushedDay: null,    // JSON of today's stats map at the last persist
  dirtyStats: false,
  lastDiskFlushAt: 0,
  lastCursorKey: '',
  lastCursorSaveAt: 0,
  lastRestrictedReload: new Map(), // tabId -> timestamp of last recovery reload
};
let syncInFlight = null;
let stateLoading = null;
let trackingQueue = Promise.resolve();
let lastCloudRefreshAttemptAt = 0;
const CLOUD_VERDICT_MAX_AGE_MS = 60 * 1000;
const ACTIVE_POLICY_MAX_AGE_MS = 60 * 1000;
const FALLBACK_POLICY_MAX_AGE_MS = 10 * 1000;
const AI_POLICY_TTL_MS = 15 * 1000;
let aiPolicyCache = { checkedAt: 0, policy: null, error: '' };
const aiReviewCache = new Map();

function restrictedSiteForVerdict(url, v, state) {
  if (!v?.blocked || !Restricted || restrictedHasStrongerBoundary(url, state, nowMs())) return '';
  return Restricted.eligibleBlock(url, v, state) || '';
}

// BlockTube-style channel filter rides every verdict (even when the site is
// not blocked) so YouTube pages can hide blocked channels independently of
// restricted mode. Rules are normalized here so a stale in-memory state
// object can never push malformed rules into content scripts.
function youtubeFilterForState(state) {
  const rules = Restricted?.normalizeYoutubeChannels?.(state?.youtubeChannels) || [];
  return { rules, revision: Restricted?.youtubeFilterRevision?.(rules) || 'ytc-0-0' };
}

function notifyRestrictedTabs() {
  if (!chrome.tabs?.query || !Restricted) return;
  void chrome.tabs.query({}).then(tabs => {
    for (const tab of tabs || []) {
      if (tab?.id >= 0 && tab.url && Restricted.siteForUrl(tab.url)) {
        try { Promise.resolve(chrome.tabs.sendMessage(tab.id, { type: 'focuslockStateChanged' })).catch(() => {}); }
        catch (_) { /* tab has no receiver yet */ }
      }
    }
  }).catch(() => {});
}

function updateAiTopicPolicy(raw) {
  const normalized = raw == null ? null : (Restricted?.normalizePolicy?.(raw) || null);
  const changed = JSON.stringify(aiPolicyCache.policy) !== JSON.stringify(normalized);
  if (aiPolicyCache.policy?.revision !== normalized?.revision) aiReviewCache.clear();
  aiPolicyCache = { checkedAt: nowMs(), policy: normalized, error: '' };
  if (changed) notifyRestrictedTabs();
}

async function getAiTopicPolicy(forceRefresh = false) {
  if (!forceRefresh && aiPolicyCache.checkedAt > 0 && nowMs() - aiPolicyCache.checkedAt < AI_POLICY_TTL_MS) {
    return aiPolicyCache;
  }
  if (typeof chrome.runtime?.sendNativeMessage !== 'function') {
    return { checkedAt: nowMs(), policy: null, error: '' };
  }
  try {
    const req = chrome.runtime.sendNativeMessage('com.focuslock.browser', { type: 'restricted-status', version: 1 });
    let status;
    if (typeof setTimeout === 'function') {
      let timeoutId;
      status = await Promise.race([
        req,
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('Restricted browsing status check timed out')), 1500);
        }),
      ]).finally(() => { if (typeof clearTimeout === 'function') clearTimeout(timeoutId); });
    } else {
      status = await req;
    }
    if (status?.ok === true) {
      const normalized = Restricted?.normalizePolicy?.(status.restrictedBrowsing) || null;
      if (aiPolicyCache.policy?.revision !== normalized?.revision) aiReviewCache.clear();
      aiPolicyCache = { checkedAt: nowMs(), policy: normalized, error: '' };
      return aiPolicyCache;
    }
    aiPolicyCache = {
      checkedAt: nowMs(),
      policy: aiPolicyCache.policy,
      error: nativeError(status, 'AI topic tracking is unavailable.'),
    };
    return aiPolicyCache;
  } catch (error) {
    const text = String(error?.message || '');
    if (/not found|not registered|forbidden|disconnected|exited/i.test(text) && !aiPolicyCache.policy) {
      aiPolicyCache = { checkedAt: nowMs(), policy: null, error: '' };
      return aiPolicyCache;
    }
    aiPolicyCache = {
      checkedAt: nowMs(),
      policy: aiPolicyCache.policy,
      error: nativeError(error, 'AI topic tracking is unavailable.'),
    };
    return aiPolicyCache;
  }
}

async function restrictedGate(url) {
  let state = await ensureState();
  try {
    state = await refreshCloudBeforeVerdict();
    if (state.cloudAccountId) {
      const syncedAt = Number(state.cloudSitesSyncedAt) || 0;
      if (!syncedAt || nowMs() - syncedAt > ACTIVE_POLICY_MAX_AGE_MS) {
        await syncCloud('active');
        state = await ensureState();
      }
      const refreshedAt = Number(state.cloudSitesSyncedAt) || 0;
      if (!refreshedAt || nowMs() - refreshedAt > ACTIVE_POLICY_MAX_AGE_MS) {
        return { failure: 'FocusLock account rules are stale. Reconnect and refresh before continuing.' };
      }
    }
  } catch (_) { return { failure: 'Could not refresh current FocusLock rules.' }; }
  try {
    const allUrls = await chrome.permissions.contains({ origins: ['http://*/*', 'https://*/*'] });
    if (allUrls !== true) return { failure: 'FocusLock needs all-websites access to verify this boundary.' };
  } catch (_) { return { failure: 'Could not verify FocusLock website access.' }; }
  if (restrictedHasStrongerBoundary(url, state, nowMs())) return null;
  const site = Restricted.eligibleBlock(url, verdictFor(url, state, nowMs()), state);
  if (!site) return null;
  let status;
  try { status = await chrome.runtime.sendNativeMessage('com.focuslock.browser', { type: 'restricted-status', version: 1 }); }
  catch (error) { return { failure: nativeError(error, 'Approved browsing is unavailable.') }; }
  if (!status || status.ok !== true) return { failure: nativeError(status, 'Approved browsing is unavailable.') };
  const policy = Restricted.normalizePolicy(status.restrictedBrowsing);
  if (!policy || !policy.sites.includes(site)) return null;
  // Re-read the current verdict after the host round trip. A stale page or
  // changed session must fail closed before any search or playback request.
  try {
    state = await refreshCloudBeforeVerdict();
    if (state.cloudAccountId) {
      const syncedAt = Number(state.cloudSitesSyncedAt) || 0;
      if (!syncedAt || nowMs() - syncedAt > ACTIVE_POLICY_MAX_AGE_MS) {
        await syncCloud('active');
        state = await ensureState();
      }
      const refreshedAt = Number(state.cloudSitesSyncedAt) || 0;
      if (!refreshedAt || nowMs() - refreshedAt > ACTIVE_POLICY_MAX_AGE_MS) {
        return { failure: 'FocusLock account rules became stale. Reconnect and refresh before continuing.' };
      }
    }
  } catch (_) { return { failure: 'Could not refresh current FocusLock rules.' }; }
  try {
    const allUrls = await chrome.permissions.contains({ origins: ['http://*/*', 'https://*/*'] });
    if (allUrls !== true) return { failure: 'FocusLock needs all-websites access to verify this boundary.' };
  } catch (_) { return { failure: 'Could not verify FocusLock website access.' }; }
  if (restrictedHasStrongerBoundary(url, state, nowMs())) return null;
  if (Restricted.eligibleBlock(url, verdictFor(url, state, nowMs()), state) !== site) return null;
  return { site, policy, state };
}

function nativeError(error, fallback) {
  const message = typeof error?.error === 'string' ? error.error
    : typeof error?.message === 'string' ? error.message : '';
  const safe = message.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 240);
  return safe || fallback;
}

function restrictedHasStrongerBoundary(url, state, t) {
  // The legacy shared-site fallback can return before a local Nuclear or
  // allow-only list is evaluated. Those broader boundaries still win here.
  if (state.nuclear?.active && state.nuclear.until > t) return true;
  return (state.lists || []).some(list => list.mode === 'whitelist' && listIsActive(list, state, t).active
    && !M.matchesAny(url, list.sites || []) && !M.matchesAny(url, list.exceptions || []));
}

async function restrictedNativeRequest(message, sender) {
  const originalUrl = typeof message.url === 'string' ? message.url : '';
  if (!originalUrl || originalUrl.length > 4096) return { ok: false, error: 'Restricted browsing is unavailable.' };
  const gate = await restrictedGate(originalUrl);
  if (gate?.failure) return { ok: false, error: gate.failure };
  if (!gate || (message.site && message.site !== gate.site)) return { ok: false, error: 'This boundary does not allow restricted browsing.' };
  if (message.type === 'restrictedStatus') return { ok: true, site: gate.site, policy: gate.policy };

  if (message.type === 'restrictedSearch') {
    if (typeof message.query !== 'string' || !message.query.trim() || message.query.length > 300 ||
        ![0, 4, 8].includes(message.offset)) return { ok: false, error: 'Invalid search request.' };
    let result;
    try {
      result = await chrome.runtime.sendNativeMessage('com.focuslock.browser', {
        type: 'restricted-search', version: 1, site: gate.site,
        query: message.query.trim(), offset: message.offset
      });
    } catch (error) { return { ok: false, error: nativeError(error, 'Approved search is temporarily unavailable.') }; }
    if (!result || result.ok !== true || result.revision !== gate.policy.revision ||
        !Array.isArray(result.results) || result.results.length > 4 || typeof result.hasMore !== 'boolean' ||
        !result.results.every(item => Restricted.validResult(item, gate.site))) {
      return { ok: false, error: nativeError(result, 'Search approval is stale or unavailable. Search again.') };
    }
    const after = await restrictedGate(originalUrl);
    if (after?.failure) return { ok: false, error: after.failure };
    if (!after || after.site !== gate.site || after.policy.revision !== gate.policy.revision) {
      return { ok: false, error: 'This boundary changed. Search again.' };
    }
    return { ok: true, results: result.results, hasMore: result.hasMore, revision: result.revision };
  }

  if (message.type === 'restrictedPlay') {
    if (typeof message.id !== 'string' || message.id.length > 512 ||
        typeof message.grant !== 'string' || message.grant.length > 4096) return { ok: false, error: 'Invalid video approval.' };
    const candidateUrl = Restricted.candidateUrl(message.id, gate.site);
    if (!candidateUrl || restrictedHasStrongerBoundary(candidateUrl, gate.state, nowMs()) ||
        Restricted.eligibleBlock(candidateUrl, verdictFor(candidateUrl, gate.state, nowMs()), gate.state) !== gate.site) {
      return { ok: false, error: 'Current FocusLock rules do not allow this video.' };
    }
    let result;
    try {
      result = await chrome.runtime.sendNativeMessage('com.focuslock.browser', {
        type: 'restricted-play', version: 1, site: gate.site,
        id: message.id, grant: message.grant
      });
    } catch (error) { return { ok: false, error: nativeError(error, 'Video approval is temporarily unavailable.') }; }
    const mediaUrl = result?.ok === true && result.revision === gate.policy.revision
      ? Restricted.mediaUrl(result.mediaUrl, gate.site) : '';
    if (!mediaUrl) return { ok: false, error: nativeError(result, 'Video approval expired. Search again.') };
    const after = await restrictedGate(originalUrl);
    if (after?.failure) return { ok: false, error: after.failure };
    if (!after || after.site !== gate.site || after.policy.revision !== gate.policy.revision) {
      return { ok: false, error: 'This boundary changed. Playback was stopped.' };
    }
    if (restrictedHasStrongerBoundary(candidateUrl, after.state, nowMs()) ||
        Restricted.eligibleBlock(candidateUrl, verdictFor(candidateUrl, after.state, nowMs()), after.state) !== gate.site ||
        verdictFor(mediaUrl, after.state, nowMs()).blocked) {
      return { ok: false, error: 'Current FocusLock rules block this video or its media source.' };
    }
    return { ok: true, mediaUrl, revision: result.revision };
  }
  if (message.type === 'restrictedReview') {
    const candidates = Restricted.sanitizeCandidates(message.candidates, gate.site);
    if (!candidates.length) return { ok: true, decisions: {}, revision: gate.policy.revision };
    const decisions = {};
    const uncached = [];
    for (const candidate of candidates) {
      const cacheKey = `${gate.policy.revision}:${gate.site}:${candidate.id}`;
      if (aiReviewCache.has(cacheKey)) decisions[candidate.id] = aiReviewCache.get(cacheKey);
      else uncached.push(candidate);
    }
    if (uncached.length > 0) {
      let result;
      try {
        result = await chrome.runtime.sendNativeMessage('com.focuslock.browser', {
          type: 'restricted-review', version: 1, site: gate.site, candidates: uncached,
        });
      } catch (error) { return { ok: false, error: nativeError(error, 'AI topic review is temporarily unavailable.') }; }
      if (!result || result.ok !== true || result.revision !== gate.policy.revision || !Array.isArray(result.allowedIds)) {
        return { ok: false, error: nativeError(result, 'AI topic review is stale or unavailable.') };
      }
      const after = await restrictedGate(originalUrl);
      if (after?.failure) return { ok: false, error: after.failure };
      if (!after || after.site !== gate.site || after.policy.revision !== gate.policy.revision) {
        return { ok: false, error: 'FocusLock rules changed. Refresh to recheck topics.' };
      }
      const allowedSet = new Set(result.allowedIds.filter(id => typeof id === 'string'));
      for (const candidate of uncached) {
        const allowed = allowedSet.has(candidate.id);
        decisions[candidate.id] = allowed;
        if (aiReviewCache.size >= 500) {
          const oldest = aiReviewCache.keys().next().value;
          if (oldest !== undefined) aiReviewCache.delete(oldest);
        }
        aiReviewCache.set(`${gate.policy.revision}:${gate.site}:${candidate.id}`, allowed);
      }
    }
    return { ok: true, decisions, revision: gate.policy.revision };
  }
  return { ok: false, error: 'Unsupported restricted browsing request.' };
}
const CURSOR_KEY = 'focuslock.sessionCursor';
let featureQueue = Promise.resolve();
function featureSerial(task) {
  const result = featureQueue.then(task, task);
  featureQueue = result.catch(() => {});
  return result;
}

async function featureWrite(mutator) {
  const saved = await Store.update(mutator);
  mem.state = saved;
  return saved;
}
function focusItemsFromDashboard(dashboard, today) {
  if (!dashboard || typeof dashboard !== 'object') return [];
  const items = new Map();
  const allowedSources = new Set(['chrome-extension', 'DESKTOP_TIMER', 'DESKTOP_MANUAL', 'VOID_LAUNCHER', 'MANUAL_ENTRY', 'TICKTICK_FOCUS_API']);
  for (const session of Array.isArray(dashboard.sessions) ? dashboard.sessions : []) {
    if (!allowedSources.has(String(session.source || ''))) continue;
    const date = session.date || Store.todayKey(new Date(Number(session.timestamp) || 0));
    if (date !== today) continue;
    const id = `session:${String(session.sessionId || session.recordId || session._id || `${session.timestamp}:${session.title}`)}`;
    items.set(id, Math.max(items.get(id) || 0, Math.max(0, Number(session.durationMinutes) || 0) * 60));
  }
  for (const record of Array.isArray(dashboard.records) ? dashboard.records : []) {
    if (record.representsFocusSession || !allowedSources.has(String(record.source || ''))) continue;
    const date = record.date || Store.todayKey(new Date(Number(record.timestamp) || 0));
    if (date !== today) continue;
    const id = `record:${String(record.recordId || record._id || `${record.timestamp}:${record.title}`)}`;
    items.set(id, Math.max(items.get(id) || 0, Math.max(0, Number(record.durationMinutes) || 0) * 60));
  }
  return [...items].map(([id, seconds]) => ({ id, seconds }));
}
function dailyFocusSeconds(state, today, accountId) {
  const items = new Map();
  const summary = state.focusDailySummary;
  if (summary?.date === today && summary.accountId === accountId) {
    for (const row of summary.items || []) items.set(row.id, row.seconds);
  }
  for (const row of state.focusDailySessions || []) {
    if (row.accountId === accountId && Store.todayKey(new Date(row.timestamp)) === today) {
      items.set(`session:${row.id}`, Math.max(items.get(`session:${row.id}`) || 0, row.seconds));
    }
  }
  return [...items.values()].reduce((sum, seconds) => sum + seconds, 0);
}
async function refreshDailyFocus() {
  const today = Store.todayKey();
  const current = await ensureState();
  const previousAccountId = current.focusActiveAccountId || '';
  const wasPaused = self.FocusLockFeatures.frogState(current.browserFrog, nowMs(),
    dailyFocusSeconds(current, today, previousAccountId)).disabledByDailyFocus;
  let activeAccountId = '';
  let items = [];
  try {
    const status = await self.FocusLockCloud.status();
    activeAccountId = status.signedIn ? status.accountId || '' : '';
    if (activeAccountId) {
      const cached = current.focusDailySummary;
      if (cached?.date === today && cached.accountId === activeAccountId
          && nowMs() - (Number(cached.fetchedAt) || 0) < 60_000) {
        await featureWrite(state => { state.focusActiveAccountId = activeAccountId; return state; });
        if (previousAccountId !== activeAccountId) await recheckWebsites();
        return;
      }
      if (cached?.date === today && cached.accountId === activeAccountId) items = cached.items || [];
      const result = await self.FocusLockCloud.getDashboard(today, today);
      const afterStatus = await self.FocusLockCloud.status();
      activeAccountId = afterStatus.signedIn ? afterStatus.accountId || '' : '';
      if (result?.signedIn && result.accountId === activeAccountId && result.dashboard) {
        items = focusItemsFromDashboard(result.dashboard, today);
      } else if (activeAccountId !== cached?.accountId) {
        items = [];
      }
    }
  } catch (_) { /* switch to local account-matched evidence if auth or history is unavailable */ }
  await featureWrite(state => {
    state.focusActiveAccountId = activeAccountId;
    state.focusDailySummary = activeAccountId
      ? { date: today, accountId: activeAccountId, items, fetchedAt: nowMs() }
      : { date: '', accountId: '', items: [], fetchedAt: nowMs() };
    return state;
  });
  const latest = await ensureState();
  const isPaused = self.FocusLockFeatures.frogState(latest.browserFrog, nowMs(),
    dailyFocusSeconds(latest, today, activeAccountId)).disabledByDailyFocus;
  if (wasPaused !== isPaused || previousAccountId !== activeAccountId) await recheckWebsites();
}
async function recheckWebsites() {
  const tabs = await chrome.tabs.query({});
  const currentState = await ensureState();
  await Promise.allSettled(tabs.filter(tab => tab.id >= 0).map(async tab => {
    const tabUrl = tab.url || tab.pendingUrl || '';
    if (/^https?:/.test(tabUrl)) return enforceTab(tab.id, tabUrl, tab.status === 'complete' && !tab.discarded);
    if (!tabUrl.startsWith(chrome.runtime.getURL('blocked/blocked.html'))) return;
    const page = new URL(tabUrl);
    const mode = page.searchParams.get('mode') || '';
    const original = page.searchParams.get('url');
    if (!/^https?:\/\//i.test(original || '')) return;
    const v = verdictFor(original, currentState);
    if (!v.blocked || restrictedSiteForVerdict(original, v, currentState)) {
      mem.lastEnforced.delete(tab.id);
      mem.lastAttempt.delete(tab.id);
      return chrome.tabs.update(tab.id, { url: original });
    }
  }));
}
async function applyDesktopFrogPolicy(policy) {
  const next = { setupComplete: policy.setupComplete, enabled: policy.enabled,
    emergencyDisabled: policy.emergencyDisabled, locked: policy.locked, domains: policy.domains };
  return featureSerial(async () => {
    const state = await ensureState();
    if (JSON.stringify(state.desktopFrog) === JSON.stringify(next)) return;
    await featureWrite(current => {
      current.desktopFrog = next;
      if (next.emergencyDisabled) current.browserFrog = { ...current.browserFrog, enabled: false, armed: false };
      return current;
    });
    await recheckWebsites();
  });
}
async function commitStrict(message) {
  return featureSerial(() => commitStrictNow(message));
}
async function commitStrictNow(message) {
    await syncCloud('edit');
    let status;
    try { status = await self.FocusLockCloud.status(); } catch (_) { status = { signedIn: false, accountId: '' }; }
    const now = nowMs();
    let end;
    const saved = await featureWrite(state => {
      end = self.FocusLockFeatures.strictEnd(state, message.endsAt, now);
      const wasActive = strictIsActive(state, now);
      const origin = wasActive ? state.strictOriginAccountId || state.strictPending?.accountId || '' : status.signedIn ? status.accountId || '' : '';
      state.strictOriginAccountId = origin;
      state.strictMode = true; state.strictEndsAt = end;
      state.strictPreset = ['hours', 'days', 'date', 'weekly'].includes(message.preset) ? message.preset : 'custom';
      state.strictNukeAfterFive = wasActive ? state.strictNukeAfterFive : message.nukeAfterFive === true;
      if (!wasActive) { state.strictAttempts = 0; state.strictSessionKey = `${now}:${end}`; }
      state.strictPending = origin ? { accountId: origin,
        prefs: { strictMode: true, strictEndsAt: end, strictPreset: state.strictPreset,
          strictNukeAfterFive: state.strictNukeAfterFive, updatedAt: now } } : null;
      return state;
    });
    let synced = false, error = '';
    if (saved.strictPending) {
      try { synced = await uploadStrict(saved.strictPending); }
      catch (e) { error = e?.message || 'Account sync is waiting. Your Chrome commitment is active.'; }
    }
    await recheckWebsites();
    return { ok: true, synced, localOnly: !saved.strictOriginAccountId, endsAt: end, error };
}
async function uploadStrict(pending) {
  const status = await self.FocusLockCloud.status();
  if (!status.signedIn || status.accountId !== pending.accountId) return false;
  const result = await self.FocusLockCloud.savePrefs(pending.prefs, pending.accountId);
  if (!result?.ok) return false;
  await featureWrite(state => {
    if (state.strictPending?.prefs?.updatedAt === pending.prefs.updatedAt) state.strictPending = null;
    return state;
  });
  await syncCloud('edit');
  return true;
}
async function changeFrog(message) {
  return featureSerial(async () => {
    const saved = await featureWrite(state => {
      const focusSeconds = dailyFocusSeconds(state, Store.todayKey(), state.focusActiveAccountId || '');
      let frog = self.FocusLockFeatures.frogState(state.browserFrog, nowMs(), focusSeconds);
      if (message.type === 'frogConfigure') {
        if (message.enabled === true && state.desktopFrog?.emergencyDisabled) throw new Error('Eat the Frog was emergency-disabled on this PC. Enable it again in FocusLock desktop Settings.');
        if (frog.locked) throw new Error('Finish today’s Frog before changing its settings.');
        const required = Number(message.requiredMinutes), wake = Number(message.wakeHour);
        if (!Number.isInteger(required) || required < 1 || required > 480 || !Number.isInteger(wake) || wake < 0 || wake > 23) throw new Error('Choose 1–480 minutes and a wake hour from 0–23.');
        frog = self.FocusLockFeatures.frogState({ ...frog, enabled: message.enabled === true,
          requiredSeconds: required * 60, wakeHour: wake });
      } else if (message.type === 'frogSelect') {
        const title = String(message.title || '').trim();
        if (!frog.enabled || !frog.armed) throw new Error('Enable Eat the Frog at or after your wake hour first.');
        if (!frog.locked) throw new Error(frog.disabledByDailyFocus
          ? 'Eat the Frog is released for today after more than 30 minutes of focus.'
          : 'Today’s Frog is already complete. Choose another tomorrow.');
        if (!title || title.length > 200) throw new Error('Enter a task title of up to 200 characters.');
        if (frog.frog && state.focusTimer) throw new Error('Finish the running focus session before changing your task.');
        frog.frog = { id: Store.uid('frog'), title }; frog.trackedSeconds = 0; frog.tickedOff = false;
      } else {
        if (!frog.frog) throw new Error('Choose your Frog task first.');
        frog.tickedOff = message.tickedOff === true;
      }
      state.browserFrog = self.FocusLockFeatures.frogState(frog);
      return state;
    });
    await recheckWebsites();
    return { ok: true, frog: self.FocusLockFeatures.frogState(saved.browserFrog, nowMs(),
      dailyFocusSeconds(saved, Store.todayKey(), saved.focusActiveAccountId || '')) };
  });
}
async function startFocusTimer(message) {
  return featureSerial(async () => {
    const minutes = Number(message.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 480) throw new Error('Choose a focus duration from 1–480 minutes.');
    let status;
    try { status = await self.FocusLockCloud.status(); } catch (_) { status = { signedIn: false, accountId: '' }; }
    const saved = await featureWrite(state => {
      if (state.focusTimer) throw new Error('A focus session is already running.');
      const frog = self.FocusLockFeatures.frogState(state.browserFrog);
      state.focusTimer = { id: Store.uid('focus'), startedAt: nowMs(), targetMinutes: minutes,
        accountId: status.signedIn ? status.accountId || '' : '',
        ratio: Math.max(1, Math.min(20, Number(state.cloudPrefs?.workRatio) || Number(message.ratio) || 4)),
        frogId: frog.locked ? frog.frog?.id || '' : '', frogCycle: frog.cycleDate,
        title: frog.locked && frog.frog ? frog.frog.title : `Chrome focus ${minutes}m` };
      return state;
    });
    await chrome.alarms.create('focuslock-focus', { when: saved.focusTimer.startedAt + minutes * 60000 });
    return { ok: true, timer: saved.focusTimer };
  });
}
async function finishFocusTimer(completed) {
  return featureSerial(() => finishFocusTimerNow(completed));
}
async function finishFocusTimerNow(completed) {
  const current = (await ensureState()).focusTimer;
  if (!current) return { ok: true, minutes: 0 };
  const seconds = self.FocusLockFeatures.elapsed(current);
  if (completed && seconds < current.targetMinutes * 60) return { ok: false };
  const minutes = Math.floor(seconds / 60);
  await featureWrite(state => {
    if (state.focusTimer?.id !== current.id) return state;
    const frog = self.FocusLockFeatures.frogState(state.browserFrog);
    if (frog.frog?.id === current.frogId && frog.cycleDate === current.frogCycle && frog.locked) frog.trackedSeconds += seconds;
    state.browserFrog = self.FocusLockFeatures.frogState(frog);
    state.focusTimer = null;
    if (seconds > 0) {
      state.focusDailySessions = Array.isArray(state.focusDailySessions) ? state.focusDailySessions : [];
      if (!state.focusDailySessions.some(row => row.id === current.id)) state.focusDailySessions.push({
        id: current.id, accountId: current.accountId || '', timestamp: current.startedAt, seconds,
      });
      state.focusDailySessions = state.focusDailySessions.slice(-500);
    }
    if (minutes >= 5 && current.accountId) {
      state.pendingFocusSessions = state.pendingFocusSessions || [];
      if (!state.pendingFocusSessions.some(row => row.id === current.id)) state.pendingFocusSessions.push({
        id: current.id, accountId: current.accountId,
        session: { sessionId: current.id, title: current.title, durationMinutes: minutes,
          timestamp: current.startedAt, source: 'chrome-extension', earnedMinutesCredited: Math.max(1, Math.floor(minutes / current.ratio)) } });
    }
    return state;
  });
  const latest = await ensureState();
  const focusDate = Store.todayKey();
  const focusAccountId = latest.focusActiveAccountId || '';
  if (self.FocusLockFeatures.frogState(latest.browserFrog, nowMs(),
      dailyFocusSeconds(latest, focusDate, focusAccountId)).disabledByDailyFocus) await recheckWebsites();
  try { await uploadFocusSessions(); } catch (_) { /* durable account-bound pending record remains */ }
  return { ok: true, minutes, localOnly: !current.accountId, pending: (await ensureState()).pendingFocusSessions?.some(row => row.id === current.id) || false };
}
async function uploadFocusSessions() {
  const status = await self.FocusLockCloud.status();
  if (!status.signedIn || !status.accountId) return;
  for (const row of (await ensureState()).pendingFocusSessions || []) {
    if (row.accountId !== status.accountId) continue;
    const result = await self.FocusLockCloud.logFocusSession(row.session, row.accountId);
    if (!result?.ok) break;
    await featureWrite(state => { state.pendingFocusSessions = state.pendingFocusSessions.filter(item => item.id !== row.id); return state; });
  }
}
async function maintainFeatures(upload = true) {
  if (!self.FocusLockFeatures) return;
  return featureSerial(async () => {
    const state = await ensureState();
    if (state.browserFrog?.enabled === true) await refreshDailyFocus();
    const window = self.FocusLockFeatures.weeklyWindow(state.strictWeekly);
    if (window && state.strictWeekly.lastWindow !== window.key) {
      await featureWrite(state => { state.strictWeekly.lastWindow = window.key; return state; });
      const current = await ensureState();
      if (!strictIsActive(current) || (current.strictEndsAt && current.strictEndsAt < window.endsAt)) {
        await commitStrictNow({ endsAt: window.endsAt, preset: 'weekly', nukeAfterFive: false });
      }
    }
    if (state.focusTimer && self.FocusLockFeatures.elapsed(state.focusTimer) >= state.focusTimer.targetMinutes * 60) await finishFocusTimerNow(true);
    const frog = self.FocusLockFeatures.frogState((await ensureState()).browserFrog);
    if (JSON.stringify(frog) !== JSON.stringify((await ensureState()).browserFrog)) await featureWrite(state => { state.browserFrog = frog; return state; });
    if (!upload) return;
    try {
      const pending = (await ensureState()).strictPending;
      if (pending) await uploadStrict(pending);
      await uploadFocusSessions();
    } catch (_) { /* pending records remain durable and retry on reconnect/maintenance */ }
  });
}

// ---------- helpers ----------
function nowMs() { return Date.now(); }

function strictIsActive(state, t) {
  return Boolean(state.strictMode) && (!state.strictEndsAt || state.strictEndsAt > (t || nowMs()));
}

function hhmmToMin(s) {
  const [h, m] = String(s || '0:0').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function inRecurring(sch) {
  const d = new Date();
  const cur = d.getHours() * 60 + d.getMinutes();
  const a = hhmmToMin(sch.start), b = hhmmToMin(sch.end);
  if (!Array.isArray(sch.days)) return false;
  if (a === b) return sch.days.includes(d.getDay());
  if (a < b) return sch.days.includes(d.getDay()) && cur >= a && cur < b;
  // The after-midnight tail belongs to the day on which the overnight block began.
  const previousDay = (d.getDay() + 6) % 7;
  return cur >= a ? sch.days.includes(d.getDay()) : cur < b && sch.days.includes(previousDay);
}

function scheduleActive(sch, t) {
  t = t || nowMs();
  if (sch.type === 'recurring') return inRecurring(sch);
  if (sch.type === 'timer' || sch.type === 'frozen') return t >= sch.startTs && t < sch.endTs;
  if (sch.type === 'pomodoro') return t >= sch.startTs && t < sch.endTs;
  return false;
}

function listIsLocked(list, t) {
  return list.lockedUntil && list.lockedUntil > (t || nowMs());
}

function listIsActive(list, state, t) {
  t = t || nowMs();
  if (!list.enabled) return { active: false, reason: 'disabled' };
  if (list.mode === 'blacklist' && !list.sites?.length) return { active: false, reason: 'empty' };
  if (listIsLocked(list, t)) return { active: true, reason: 'frozen-lock' };
  const attached = state.schedules.filter(s => s.listId === list.id);
  if (attached.length === 0) {
    return list.alwaysOn ? { active: true, reason: 'always-on' } : { active: false, reason: 'no-schedule' };
  }
  const hit = attached.find(s => scheduleActive(s, t));
  if (hit) return { active: true, reason: 'schedule:' + hit.type, schedule: hit };
  return { active: false, reason: 'outside-schedule' };
}

function domainAllowedBySnooze(state, domain, t) {
  return state.snoozes && state.snoozes[domain] && state.snoozes[domain] > (t || nowMs());
}

// Core verdict — mirrors Cold Turkey: Permalock > nuclear > whitelist > blacklist > daily limits
function verdictFor(urlStr, state, t, precomputedSharedSite) {
  t = t || nowMs();
  if (!urlStr || M.isInternalUrl(urlStr)) return { blocked: false };
  const authUrl = Boolean(self.FocusLockCloud && self.FocusLockCloud.isAuthUrl && self.FocusLockCloud.isAuthUrl(urlStr));
  const parsed = M.normalizeUrl(urlStr);
  if (!parsed.ok) return { blocked: false };
  const domain = parsed.host;
  const shortDomain = parsed.shortHost || domain.replace(/^www\./, '');

  // Permalock is the highest-priority verdict. It is device-local and
  // unconditional: snoozes, exceptions, schedules, daily limits, Strict Mode,
  // and Nuclear (local or shared) can never lift it.
  if (M.matchesAny(urlStr, state.permanentSites || [], parsed)) {
    return { blocked: true, mode: 'permanent', listId: '__permanent', listName: 'Permanent block', reason: 'permanent' };
  }

  // Active account boundaries are enforced independently of Strict Mode state.
  if (state.cloudNuke?.isActive && !authUrl) {
    return { blocked: true, mode: 'shared-nuke', listId: '__shared_nuclear', listName: 'Shared Nuclear Block', reason: 'shared-nuclear' };
  }

  // Account boundaries are enforced even when they were edited on Android or
  // Windows. Keep local extension lists as additional browser-only rules.
  const sharedSite = precomputedSharedSite !== undefined
    ? precomputedSharedSite
    : (self.FocusLockPolicy?.selectedSite
        ? self.FocusLockPolicy.selectedSite(urlStr, state, parsed)
        : (state.cloudSites || []).find((site) => site.isBlocked && M.matchesAny(urlStr, [site.domain], parsed)));
  const focusDate = Store.todayKey(new Date(t));
  const focusAccountId = state.focusActiveAccountId || '';
  const focusTodaySeconds = dailyFocusSeconds(state, focusDate, focusAccountId);
  const frog = self.FocusLockFeatures?.frogState(state.browserFrog, t, focusTodaySeconds);
  const desktopFrog = state.desktopFrog;
  if (desktopFrog?.setupComplete && desktopFrog.enabled && !desktopFrog.emergencyDisabled && desktopFrog.locked && !authUrl &&
      !(desktopFrog.domains || []).some(host => domain === host || domain.endsWith('.' + host))) {
    return { blocked: true, mode: 'frog', listId: '__desktop_frog', listName: 'Eat the Frog', reason: 'desktop-frog' };
  }
  if (!desktopFrog?.emergencyDisabled && frog?.locked && !authUrl && (sharedSite || state.lists.some(list => list.enabled
      && !(state.cloudSitesLoaded && ['list_social', 'list_video'].includes(list.id))
      && !M.matchesAny(urlStr, list.exceptions || [], parsed)
      && (list.mode === 'whitelist' ? !M.matchesAny(urlStr, list.sites, parsed) : M.matchesAny(urlStr, list.sites, parsed))))) {
    return { blocked: true, mode: 'frog', listId: '__frog', listName: 'Eat the Frog', reason: 'frog' };
  }
  const policyVerdict = self.FocusLockPolicy?.verdict(urlStr, state, t, parsed, sharedSite);
  if (policyVerdict) return policyVerdict;
  if (!state.cloudPolicy && sharedSite && !domainAllowedBySnooze(state, shortDomain, t)) {
    return { blocked: true, mode: 'blacklist', listId: '__shared', listName: 'Shared boundaries', reason: 'account' };
  }

  // Today's per-domain seconds, read once per verdict so daily-limit checks
  // don't re-lookup/re-iterate the stats map for every list.
  const day = state.stats[focusDate] || {};

  // Nuclear: block everything except allow-list
  if (state.nuclear.active && state.nuclear.until > t && !authUrl && !M.matchesAny(urlStr, state.nuclear.allow || [], parsed)) {
    return { blocked: true, mode: 'nuclear', listId: '__nuclear', listName: 'Nuclear Block', reason: 'nuclear' };
  }

  for (const list of state.lists) {
    // Once account boundaries load, they supersede signed-out quick blocks.
    if (state.cloudSitesLoaded && (list.id === 'list_social' || list.id === 'list_video')) continue;
    const st = listIsActive(list, state, t);
    if (!st.active) continue;
    if (!listIsLocked(list, t) && domainAllowedBySnooze(state, shortDomain, t)) continue;

    if (list.mode === 'whitelist') {
      // allow-only: block unless URL is in the allowed sites
      if (!M.matchesAny(urlStr, list.sites, parsed)) {
        if (M.matchesAny(urlStr, list.exceptions || [], parsed)) continue;
        return { blocked: true, mode: 'whitelist', listId: list.id, listName: list.name, reason: st.reason, schedule: st.schedule };
      }
      continue;
    }
    // blacklist
    const matched = M.matchesAny(urlStr, list.sites, parsed);
    if (matched && !M.matchesAny(urlStr, list.exceptions || [], parsed)) {
      if (list.dailyLimitMin > 0) {
        const used = minutesUsedForDay(day, list.sites);
        if (used >= list.dailyLimitMin) {
          return { blocked: true, mode: 'daily-limit', listId: list.id, listName: list.name, reason: 'daily-limit', schedule: st.schedule };
        }
        continue; // daily allowance permits the matched site until the budget is used
      }
      return { blocked: true, mode: 'blacklist', listId: list.id, listName: list.name, reason: st.reason, schedule: st.schedule };
    }
  }
  return { blocked: false };
}

// Sum today's tracked seconds for domains matching a list's patterns using the
// cached MatcherIndex so O(1) host-set hits avoid regex/URL allocations.
function minutesUsedForDay(day, sites) {
  let secs = 0;
  if (M.compileIndex && M.matchesHostWithIndex) {
    const index = M.compileIndex(sites);
    for (const [domain, s] of Object.entries(day)) {
      if (M.matchesHostWithIndex(index, domain)) secs += s;
    }
    return secs / 60;
  }
  const compiled = M.compileList(sites);
  for (const [domain, s] of Object.entries(day)) {
    const probe = 'https://' + domain + '/';
    for (const c of compiled) {
      try { if (c.test(probe)) { secs += s; break; } } catch (e) { /* ignore */ }
    }
  }
  return secs / 60;
}

function minutesUsedToday(state, list, t) {
  const key = Store.todayKey(new Date(t || nowMs()));
  return minutesUsedForDay(state.stats[key] || {}, list.sites);
}

// ---------- tracking ----------
async function ensureState() {
  if (stateLoading) return stateLoading;
  if (mem.state) return mem.state;
  stateLoading = (async () => {
    await storageAccessReady;
    mem.state = await Store.load();
    mem.lastFlushedDay = null; // unknown what's on disk — force next flush to persist
    // storage.session survives MV3 worker restarts but is cleared at browser exit.
    try {
      const [saved, windowInfo, tabs] = await Promise.all([
        chrome.storage.session.get(CURSOR_KEY), chrome.windows.getLastFocused(),
        chrome.tabs.query({ active: true, lastFocusedWindow: true }),
      ]);
      const tab = tabs[0];
      mem.focused = Boolean(windowInfo && windowInfo.focused === true);
      if (tab) {
        const cursor = saved && saved[CURSOR_KEY];
        const canResume = mem.focused && cursor && cursor.focused === true && cursor.tabId === tab.id &&
          cursor.url === (tab.url || '') && Number.isFinite(cursor.since) && cursor.since > 0;
        const checkpoint = mem.state.trackingCheckpoint;
        const accountedThrough = checkpoint?.tabId === tab.id && checkpoint.url === tab.url
          ? Number(checkpoint.through) || 0 : 0;
        mem.cur = { tabId: tab.id, url: tab.url || '',
          since: canResume ? Math.min(nowMs(), Math.max(cursor.since, accountedThrough)) : nowMs() };
      } else {
        mem.cur = { tabId: -1, url: '', since: nowMs() };
      }
      await persistCursor();
    } catch (e) { /* tab access may be unavailable during shutdown */ }
    return mem.state;
  })();
  try { return await stateLoading; } finally { stateLoading = null; }
}

function trackSerial(task) {
  const next = trackingQueue.then(task, task);
  trackingQueue = next.catch(() => {});
  return next;
}

function flushActiveSlice(t, forcePersist = false) { return trackSerial(() => flushActiveSliceNow(t, forcePersist)); }

const STATS_DISK_CHECKPOINT_MS = 30_000;
const CURSOR_CHECKPOINT_MS = 15_000;

async function flushActiveSliceNow(t, forcePersist = false) {
  const state = await ensureState();
  t = t || nowMs();
  const { url, since } = mem.cur;
  if (!url || !since || !mem.focused) {
    mem.cur.since = t;
    if (forcePersist && mem.dirtyStats) {
      const saved = await Store.save(state);
      Object.assign(state, saved);
      mem.dirtyStats = false;
      mem.lastDiskFlushAt = t;
    }
    await persistCursor(forcePersist, t);
    return;
  }
  const idleOk = await new Promise(res => {
    try { chrome.idle.queryState(state.settings.idleTimeoutSec || 60, res); }
    catch (e) { res('active'); }
  });
  const secs = Math.max(0, (t - since) / 1000);
  const parsed = M.normalizeUrl(url);
  const domain = parsed.ok ? parsed.shortHost : M.domainOf(url);
  if (idleOk !== 'active' || secs <= 0 || secs > 3600 || !/^https?:/i.test(url) || !domain) {
    mem.cur.since = t;
    if (forcePersist && mem.dirtyStats) {
      const saved = await Store.save(state);
      Object.assign(state, saved);
      mem.dirtyStats = false;
      mem.lastDiskFlushAt = t;
    }
    await persistCursor(forcePersist, t);
    return;
  }
  // Split a slice crossing local midnight instead of charging yesterday to today.
  const stats = state.stats;
  const leisureStats = state.leisureStats || (state.leisureStats = {});
  const spendsCredit = !verdictFor(url, state, since).blocked && self.FocusLockPolicy?.isLeisure(url, state, since, parsed);
  let from = since;
  while (from < t) {
    const nextMidnight = new Date(from);
    nextMidnight.setHours(24, 0, 0, 0);
    const until = Math.min(t, nextMidnight.getTime());
    const key = Store.todayKey(new Date(from));
    stats[key] = stats[key] || {};
    stats[key][domain] = (stats[key][domain] || 0) + (until - from) / 1000;
    if (spendsCredit) {
      leisureStats[key] ||= {};
      leisureStats[key][domain] = (leisureStats[key][domain] || 0) + (until - from) / 1000;
    }
    from = until;
  }
  // prune old days (keep 60)
  const keys = Object.keys(stats).sort();
  while (keys.length > 60) delete stats[keys.shift()];
  for (const day of Object.keys(leisureStats)) if (!stats[day]) delete leisureStats[day];
  const trackingCheckpoint = { tabId: mem.cur.tabId, url, through: t };
  state.trackingCheckpoint = trackingCheckpoint;
  mem.dirtyStats = true;
  mem.cur.since = t;

  const dueToCheckpoint = t - mem.lastDiskFlushAt >= STATS_DISK_CHECKPOINT_MS;
  const nearZeroBalance = spendsCredit && self.FocusLockPolicy?.effectiveBalance && self.FocusLockPolicy.effectiveBalance(state) <= 15;
  if (forcePersist || dueToCheckpoint || nearZeroBalance || !mem.lastDiskFlushAt) {
    const saved = await Store.save(state);
    Object.assign(state, saved);
    mem.dirtyStats = false;
    mem.lastDiskFlushAt = t;
  }
  await persistCursor(forcePersist, t);
}

async function persistCursor(force = false, t = nowMs()) {
  const key = `${mem.cur.tabId}\u001f${mem.cur.url}\u001f${mem.focused ? 1 : 0}`;
  if (!force && key === mem.lastCursorKey && t - mem.lastCursorSaveAt < CURSOR_CHECKPOINT_MS) return;
  mem.lastCursorKey = key;
  mem.lastCursorSaveAt = t;
  try {
    await chrome.storage.session.set({ [CURSOR_KEY]: {
      tabId: mem.cur.tabId, url: mem.cur.url, since: mem.cur.since, focused: mem.focused,
    } });
  } catch (e) { /* session storage may be unavailable in tests or during shutdown */ }
}

async function syncCloud(reason, liveResult) {
  if (syncInFlight) {
    // Account preparation cannot be folded into the previous account's cycle:
    // its subscription must see the new account's cache before accepting pushes.
    if (!liveResult && reason !== 'account-change') return syncInFlight;
    await syncInFlight;
    return syncCloud(reason, liveResult);
  }
  syncInFlight = (async () => {
  try {
    const state = await ensureState();
    if (liveResult && (state.cloudAccountId !== liveResult.userId || !await liveResult.isCurrent())) {
      return { ok: false, signedIn: false };
    }
    const commitmentWasActive = strictIsActive(state);
    const heldStrict = {
      strictMode: state.strictMode, strictEndsAt: state.strictEndsAt,
      strictNukeAfterFive: state.strictNukeAfterFive,
    };
    const previousSites = JSON.stringify(state.cloudSites || []);
    const previousPermanentSites = JSON.stringify(state.permanentSites || []);
    const previousNuke = JSON.stringify(state.cloudNuke || null);
    const previousPolicy = JSON.stringify(state.cloudPolicy || null);
    const previousPrefs = JSON.stringify(state.cloudPrefs || null);
    state.nukeCommitments = Array.isArray(state.nukeCommitments) ? state.nukeCommitments : [];
    if (state.cloudNuke?.isActive && state.cloudAccountId && state.nukeCommitments.length === 0) {
      state.nukeCommitments.push({ accountId: state.cloudAccountId, startedAt: state.cloudNuke.startedAt });
    }
    // Account preparation may replace account-owned data and persist it. Holds
    // must exist before that operation, including if the network then fails.
    const result = liveResult || await self.FocusLockCloud.syncUsage(state, reason || 'background');
    if (result.accountChanged && !result.signedIn) {
      // syncUsage already saved the detached profile. Release existing block
      // pages and content guards even though there was no signed-in sync.
      mem.state = state;
      lastCloudRefreshAttemptAt = nowMs();
      await recheckWebsites();
    }
    if (result.ok) {
      if (Array.isArray(result.permanentBlocks)) {
        state.permanentSites = self.FocusLockStore.normalizePermanentSites([
          ...(state.permanentSites || []),
          ...result.permanentBlocks.filter(target => target?.targetKind === 'website').map(target => target.targetKey),
        ]);
      }
      if (Array.isArray(result.sites)) {
        const incoming = result.sites.filter(site => site && typeof site.domain === 'string' && site.domain.length <= 253)
          .map(site => ({ domain: site.domain.toLowerCase(), isBlocked: Boolean(site.isBlocked),
            ...(typeof site.category === 'string' ? { category: site.category } : {}) }));
        state.cloudSites = incoming;
        state.cloudSitesLoaded = true;
      }
      state.cloudSitesSyncedAt = nowMs();
      if (result.versions) {
        state.cloudSitesVersion = result.versions.sites;
        state.cloudPrefsVersion = result.versions.prefs;
        state.cloudNukeVersion = result.versions.nuke;
        state.cloudPolicyVersion = result.versions.policy;
      }
      if (result.policy !== undefined) state.cloudPolicy = result.policy;
      if (result.usage !== undefined) {
        state.cloudUsage = result.usage;
        state.cloudUsageBaseline = result.usageBaseline || {};
      }
      if (result.leisureBaseline !== undefined) state.cloudLeisureBaseline = result.leisureBaseline;
      if (result.nuke !== undefined) {
        const nuke = result.nuke;
        state.nukeCommitments = state.nukeCommitments.filter(hold => hold.accountId !== state.cloudAccountId);
        if (nuke?.isActive === true) {
          state.nukeCommitments.push({ accountId: state.cloudAccountId, startedAt: Number(nuke.startedAt) || nowMs() });
        }
        state.cloudNuke = { isActive: state.nukeCommitments.length > 0,
          startedAt: state.nukeCommitments[0]?.startedAt || 0 };
      }
      if (result.prefs !== undefined) {
        const p = result.prefs;
        const oldPrefs = state.cloudPrefs;
        state.cloudPrefs = p || null;
        if (!p) {
          if (!commitmentWasActive) {
            state.strictMode = false;
            state.strictEndsAt = 0;
            state.strictPreset = 'custom';
            state.strictNukeAfterFive = false;
          }
        } else {
          const wasStrictActive = commitmentWasActive;
          const remoteStrict = p.strictMode === true;
          const remoteEnd = Number(p.strictEndsAt) || 0;
          const approved = !result.accountChanged && p.strictApprovedSessionId
            && p.strictApprovedSessionId === oldPrefs?.strictSessionId
            && p.strictSessionId === oldPrefs?.strictSessionId
            && Number(p.strictApprovedEndsAt) === Number(heldStrict.strictEndsAt)
            && Number(p.strictApprovedAt) > 0;
          if (commitmentWasActive && !approved) {
            state.strictMode = true;
            state.strictEndsAt = heldStrict.strictEndsAt === 0 || (remoteStrict && remoteEnd === 0)
              ? 0 : Math.max(heldStrict.strictEndsAt, remoteStrict ? remoteEnd : 0);
            state.strictNukeAfterFive = Boolean(heldStrict.strictNukeAfterFive || p.strictNukeAfterFive);
          } else {
            state.strictMode = remoteStrict;
            state.strictEndsAt = remoteEnd;
            state.strictPreset = p.strictPreset || 'custom';
            state.strictNukeAfterFive = Boolean(p.strictNukeAfterFive);
          }
          const key = `${state.strictMode ? 1 : 0}:${state.strictEndsAt}`;
          if (!wasStrictActive && strictIsActive(state)) {
            state.strictSessionKey = key;
            state.strictAttempts = 0;
          }
        }
      }
      if (strictIsActive(state) && !commitmentWasActive) state.strictOriginAccountId = state.cloudAccountId || '';
      if (liveResult && !await liveResult.isCurrent()) return { ok: false, signedIn: false };
      await Store.save(state);
      mem.state = state;
      void self.FocusLockCloud.ensureLivePolicy?.(state).catch(() => {});
      // A boundary can be added or lifted from Android or Windows while the
      // matching page or blocked screen is already open. Re-check all tabs
      // (including blocked.html) as soon as that account state arrives.
      if (result.accountChanged || previousSites !== JSON.stringify(state.cloudSites) || previousNuke !== JSON.stringify(state.cloudNuke || null)
          || previousPermanentSites !== JSON.stringify(state.permanentSites || [])
          || previousPolicy !== JSON.stringify(state.cloudPolicy || null)
          || previousPrefs !== JSON.stringify(state.cloudPrefs || null)
          || commitmentWasActive !== strictIsActive(state)) {
        await recheckWebsites();
      }
    }
    return result;
  } catch (error) {
    console.warn('[focuslock] cloud sync failed', error);
    return { signedIn: false, ok: false, error: error && error.message ? error.message : 'Sync failed' };
  } finally {
    syncInFlight = null;
  }
  })();
  return syncInFlight;
}

async function refreshCloudBeforeVerdict() {
  const state = await ensureState();
  const live = self.FocusLockCloud.livePolicyStatus?.();
  if (live?.active && live?.connected && live?.received && live?.healthy !== false) {
    // Convex pushes policy changes and reconnects its socket automatically.
    return state;
  }
  if (live?.active) {
    void self.FocusLockCloud.ensureLivePolicy?.(state).catch(() => {});
  }
  const now = nowMs();
  const lastSuccess = Number(state.cloudSitesSyncedAt) || 0;
  // Check on navigation when rules are stale or the live stream is unavailable;
  // the query returns only changed boundaries or preferences.
  const activeShared = hasActiveSharedTarget(state);
  const maxAge = live?.active ? FALLBACK_POLICY_MAX_AGE_MS
    : (activeShared ? ACTIVE_POLICY_MAX_AGE_MS : CLOUD_VERDICT_MAX_AGE_MS);
  if (now - Math.max(lastSuccess, lastCloudRefreshAttemptAt) < maxAge) return state;
  lastCloudRefreshAttemptAt = now;
  await syncCloud(activeShared ? 'active' : 'navigation');
  return ensureState();
}

function hasActiveSharedTarget(state) {
  if (!mem.focused || !mem.cur.url || !/^https?:/i.test(mem.cur.url)) return false;
  return watchesSharedTarget(mem.cur.url, state);
}

function watchesSharedTarget(url, state) {
  const parsed = M.normalizeUrl(url);
  if (!parsed.ok) return false;
  const hit = self.FocusLockPolicy?.selectedSite
    ? Boolean(self.FocusLockPolicy.selectedSite(url, state, parsed))
    : (state.cloudSites || []).some(site => site.isBlocked && M.matchesAny(url, [site.domain], parsed));
  return hit
    || (state.cloudPolicy?.groups || []).some(group => group.limitEnabled !== false && group.dailyLimitMinutes > 0
      && (group.members || []).some(member => member.targetKind === 'website' && M.matchesAny(url, [member.targetKey], parsed)))
    || (state.cloudPolicy?.limits || []).some(limit => ['website', 'site'].includes(limit.targetKind)
      && M.matchesAny(url, [limit.targetKey], parsed));
}

function setActive(url, tabId, focused = mem.focused) {
  return trackSerial(async () => {
    const t = nowMs();
    const tabChanged = mem.cur.tabId !== (tabId ?? -1) || mem.cur.url !== (url || '') || mem.focused !== focused;
    await flushActiveSliceNow(t, tabChanged);
    mem.focused = focused;
    mem.cur = { tabId: tabId ?? -1, url: url || '', since: t };
    await persistCursor(tabChanged, t);
  });
}

async function enforceTab(tabId, url, recoverIfUnmounted = false) {
  if (!url) return;
  let state = await ensureState();
  let v = verdictFor(url, state, nowMs());
  if (v.blocked || state.cloudSitesLoaded || syncInFlight) {
    // Never make an already-known block or loaded policy cache wait on Clerk/Convex.
    void refreshCloudBeforeVerdict().catch(() => {});
  } else {
    state = await refreshCloudBeforeVerdict();
    v = verdictFor(url, state, nowMs());
  }
  const restrictedSite = restrictedSiteForVerdict(url, v, state);
  const site = Restricted?.siteForUrl?.(url) || '';
  const hasYoutubeFilter = site === 'youtube' && youtubeFilterForState(state).rules.some(rule => rule.enabled);
  const needsContentGuard = Boolean((v.blocked && restrictedSite) || hasYoutubeFilter);
  if (!v.blocked || restrictedSite) {
    mem.lastEnforced.set(tabId, url);
    if (tabId >= 0 && site) {
      const recoverUnmountedTab = async (err) => {
        // Reload only pre-existing completed tabs whose content script is missing
        // (never abort a tab whose content script disconnected mid-navigation).
        const msg = String(err?.message || '');
        if (!/receiving end does not exist|could not establish connection/i.test(msg)) return;
        if (needsContentGuard) mem.lastEnforced.delete(tabId);
        if (!recoverIfUnmounted || !needsContentGuard || !chrome.tabs?.reload) return;
        const lastReload = mem.lastRestrictedReload.get(tabId) || 0;
        if (nowMs() - lastReload < 4000) return;
        if (typeof chrome.tabs?.get === 'function') {
          try {
            const liveTab = await chrome.tabs.get(tabId);
            if (!liveTab || liveTab.discarded || liveTab.status !== 'complete' || (liveTab.url || liveTab.pendingUrl) !== url) return;
          } catch (_) { return; }
        }
        mem.lastRestrictedReload.set(tabId, nowMs());
        try { Promise.resolve(chrome.tabs.reload(tabId)).catch(() => {}); } catch (_) { /* ignore */ }
      };
      try {
        Promise.resolve(chrome.tabs.sendMessage?.(tabId, { type: 'focuslockStateChanged' })).catch(recoverUnmountedTab);
      } catch (err) {
        void recoverUnmountedTab(err);
      }
    }
    return;
  }
  const dest = chrome.runtime.getURL('blocked/blocked.html')
    + '?url=' + encodeURIComponent(url.slice(0, 800))
    + '&list=' + encodeURIComponent(v.listName || '')
    + '&mode=' + encodeURIComponent(v.mode || '')
    + '&reason=' + encodeURIComponent(v.reason || '');
  try {
    if (tabId >= 0) await chrome.tabs.update(tabId, { url: dest });
    mem.lastEnforced.set(tabId, url);
  } catch (e) {
    mem.lastEnforced.delete(tabId);
  }
  // log after initiating redirect so storage locks never delay blocking
  const domain = M.domainOf(url);
  const previousAttempt = mem.lastAttempt.get(tabId);
  const duplicateAttempt = previousAttempt && previousAttempt.url === url && nowMs() - previousAttempt.at < 1500;
  if (!duplicateAttempt) {
    mem.lastAttempt.set(tabId, { url, at: nowMs() });
    state.blockedLog.unshift({ ts: nowMs(), url: url.slice(0, 500), domain, listId: v.listId, listName: v.listName });
    state.blockedLog = state.blockedLog.slice(0, 500);
    state.blockedTotal = (state.blockedTotal || 0) + 1;
    try { await Store.save(state); }
    catch (error) { console.warn('[focuslock] block logging could not be saved', error); }
  }
}

// Secondary enforcement (tabs.onUpdated loading/complete): only run a verdict
// when the tab's URL actually changed since the last verdict for that tab.
// webNavigation.onBeforeNavigate stays the primary point and always enforces,
// so re-navigating to the same URL is still re-checked (no bypass).
async function enforceTabIfChanged(tabId, url, recoverIfUnmounted = false) {
  if (!url || mem.lastEnforced.get(tabId) === url) return;
  await enforceTab(tabId, url, recoverIfUnmounted);
}

// ---------- events ----------
chrome.tabs.onActivated.addListener(async (info) => {
  try {
    await ensureState();
    const windowInfo = await chrome.windows.getLastFocused();
    const tab = await chrome.tabs.get(info.tabId);
    if (tab.windowId == null || windowInfo.id === tab.windowId) {
      await setActive(tab.url || '', info.tabId, Boolean(windowInfo.focused));
    }
    await enforceTab(info.tabId, tab.url || '', tab.status === 'complete');
  } catch (e) { /* ignore */ }
});

chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  await ensureState();
  const nextUrl = change.url || tab.url || '';
  if (tab.active && change.status === 'loading' && change.url) {
    const focusedWindow = await chrome.windows.getLastFocused();
    if (focusedWindow.focused && (tab.windowId == null || focusedWindow.id === tab.windowId)) {
      await setActive(change.url, tabId, true);
    }
    await enforceTabIfChanged(tabId, change.url);
  } else if (nextUrl && (change.url || change.status === 'complete')) {
    await enforceTabIfChanged(tabId, nextUrl, change.status === 'complete' && !tab.discarded);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  mem.lastEnforced.delete(tabId);
  mem.lastAttempt.delete(tabId);
  mem.lastRestrictedReload.delete(tabId);
});

chrome.windows.onFocusChanged.addListener(async (winId) => {
  await ensureState();
  if (winId === chrome.windows.WINDOW_ID_NONE) {
    await trackSerial(async () => {
      await flushActiveSliceNow(nowMs());
      mem.focused = false;
      await persistCursor();
    });
  } else {
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab) await setActive(tab.url || '', tab.id, true);
      else await persistCursor();
    } catch (e) { /* ignore */ }
  }
});

chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
  if (details.frameId !== 0) return;
  if (details.url.startsWith(chrome.runtime.getURL('blocked/'))) return;
  await enforceTab(details.tabId, details.url);
});

chrome.webNavigation.onCommitted?.addListener?.(async (details) => {
  if (details.frameId !== 0) return;
  if (details.url.startsWith(chrome.runtime.getURL('blocked/'))) return;
  await enforceTab(details.tabId, details.url);
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  await ensureState();
  await maintainFeatures();
  if (alarm.name === 'focuslock-focus') { await recheckWebsites(); return; }
  // Cloud sync has its own cadence (focuslock-sync, 4 hours); the
  // maintenance alarm drives blocking decisions and stays at 1 minute.
  if (alarm.name === 'focuslock-sync') {
    await flushActiveSlice(nowMs()); // sync the freshest slice, like the old combined alarm
    await syncCloud('alarm');
    return;
  }
  const state = await ensureState();
  const t = nowMs();
  let dirty = false;
  // expire nuclear
  if (state.nuclear.active && state.nuclear.until <= t) {
    state.nuclear.active = false; dirty = true;
    notify('FocusLock', 'Nuclear block has lifted. Stay strong.');
  }
  // expire list locks (frozen timers end -> keep enabled state, just unlock)
  for (const l of state.lists) {
    if (l.lockedUntil && l.lockedUntil <= t) { l.lockedUntil = 0; dirty = true; }
  }
  // expire one-shot timers / pomodoros
  const before = state.schedules.length;
  state.schedules = state.schedules.filter(s => {
    if ((s.type === 'timer' || s.type === 'frozen' || s.type === 'pomodoro') && s.endTs <= t) {
      if (s.type === 'frozen') notify('FocusLock', 'Frozen Turkey block "' + (s.name || '') + '" has ended.');
      return false;
    }
    return true;
  });
  if (state.schedules.length !== before) dirty = true;
  // expire snoozes
  if (state.snoozes) {
    for (const [d, until] of Object.entries(state.snoozes)) {
      if (until <= t) { delete state.snoozes[d]; dirty = true; }
    }
  }
  await flushActiveSlice(t, true);
  // Local timer/accounting maintenance also restores a terminated worker's
  // subscription and rolls daily usage arguments forward. No policy poll.
  await self.FocusLockCloud.ensureLivePolicy?.(await ensureState());
  try {
    const tabs = await chrome.tabs.query({ active: true });
    await Promise.allSettled(tabs.filter(tab => tab.id >= 0 && tab.url && !M.isInternalUrl(tab.url))
      .map(tab => enforceTab(tab.id, tab.url, tab.status === 'complete' && !tab.discarded)));
  } catch (e) { /* tabs may be unavailable during browser shutdown */ }
  if (dirty) { await Store.save(state); mem.state = state; }
  updateBadge(state);
});
chrome.webNavigation.onHistoryStateUpdated.addListener(async (details) => {
  if (details.frameId === 0) await enforceTab(details.tabId, details.url);
});
chrome.webNavigation.onReferenceFragmentUpdated.addListener(async (details) => {
  if (details.frameId === 0) await enforceTab(details.tabId, details.url);
});

function notify(title, message) {
  try { chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon-128.png', title, message }); }
  catch (e) { /* notifications may be unavailable */ }
}

async function updateBadge(state) {
  try {
    const t = nowMs();
    let n = 0;
    for (const l of state.lists) if (listIsActive(l, state, t).active) n++;
    if (state.nuclear.active) {
      await chrome.action.setBadgeText({ text: 'NUC' });
      await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    } else if (n > 0) {
      await chrome.action.setBadgeText({ text: String(n) });
      await chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (e) { /* ignore */ }
}

function sameOriginHttpUrl(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin && /^https?:$/i.test(ua.protocol);
  } catch (_) { return false; }
}

// messages from popup / options / blocked page
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const extensionPrefix = `chrome-extension://${chrome.runtime.id}/`;
  const fromExtensionPage = typeof sender.url === 'string' && sender.url.startsWith(extensionPrefix);
  const fromContentScript = !fromExtensionPage && Boolean(sender.tab && sender.id === chrome.runtime.id);
  let extensionPagePath = '';
  try { if (fromExtensionPage) extensionPagePath = new URL(sender.url).pathname; } catch (_) { /* malformed sender URL */ }
  if (!msg || typeof msg.type !== 'string' || sender.id !== chrome.runtime.id ||
      (['verdict', 'restrictedReview'].includes(msg.type) ? (!fromExtensionPage && !fromContentScript) : !fromExtensionPage)) {
    sendResponse({ ok: false, error: 'Untrusted message sender.' });
    return false;
  }
  if (msg.type === 'verdict' && (typeof msg.url !== 'string'
      || (fromContentScript && msg.url !== sender.url && !sameOriginHttpUrl(msg.url, sender.url)))) {
    sendResponse({ ok: false, error: 'Invalid verdict request.' });
    return false;
  }
  if (msg.type === 'restrictedReview' && (!fromContentScript || (sender.frameId != null && sender.frameId !== 0) ||
      typeof msg.url !== 'string' || (msg.url !== sender.url && !sameOriginHttpUrl(msg.url, sender.url)) || !Restricted?.siteForUrl?.(msg.url))) {
    sendResponse({ ok: false, error: 'Topic review is available only on eligible restricted pages.' });
    return false;
  }
  if (msg.type === 'restrictedStatus' && !['/blocked/blocked.html', '/restricted/restricted.html'].includes(extensionPagePath)) {
    sendResponse({ ok: false, error: 'Restricted status is available only on FocusLock boundary pages.' });
    return false;
  }
  if (['restrictedSearch', 'restrictedPlay'].includes(msg.type) && extensionPagePath !== '/restricted/restricted.html') {
    sendResponse({ ok: false, error: 'Search and playback are available only in the FocusLock restricted page.' });
    return false;
  }
  (async () => {
    if (['restrictedStatus', 'restrictedSearch', 'restrictedPlay', 'restrictedReview'].includes(msg.type)) {
      sendResponse(await restrictedNativeRequest(msg, sender));
      return;
    }
    const state = await ensureState();
    if (msg.type === 'verdict') {
      if (fromContentScript && sender.tab.id === mem.cur.tabId && mem.focused) await flushActiveSlice(nowMs());
      const cached = verdictFor(msg.url, state, nowMs());
      let effectiveState = state;
      let verdict = cached;
      if (cached.blocked || state.cloudSitesLoaded) {
        void refreshCloudBeforeVerdict().catch(() => {});
      } else {
        effectiveState = await refreshCloudBeforeVerdict();
        verdict = verdictFor(msg.url, effectiveState, nowMs());
      }
      const restrictedSite = restrictedSiteForVerdict(msg.url, verdict, effectiveState);
      let aiTracking = false;
      let aiRevision = '';
      let aiError = '';
      if (restrictedSite) {
        const ai = await getAiTopicPolicy();
        aiTracking = Boolean(ai.policy && ai.policy.sites.includes(restrictedSite));
        aiRevision = aiTracking ? ai.policy.revision : '';
        aiError = ai.error || '';
      }
      const watch = watchesSharedTarget(msg.url, effectiveState);
      sendResponse({
        ...verdict,
        restrictedSite,
        aiTracking,
        aiRevision,
        aiError,
        youtubeFilter: youtubeFilterForState(effectiveState),
        watch,
        pollMs: (restrictedSite || watch) ? 2000 : 10000,
      });
    } else if (msg.type === 'todayStats') {
      await flushActiveSlice(nowMs(), true);
      const key = Store.todayKey();
      sendResponse({ day: state.stats[key] || {}, blockedTotal: state.blockedTotal || 0, log: state.blockedLog.slice(0, 50) });
    } else if (msg.type === 'cloudAuthRefresh') {
      const auth = await self.FocusLockCloud.refreshAuth();
      if (auth.signedIn === false && (state.cloudAccountId || state.cloudSitesLoaded || state.cloudSites?.length || state.cloudPolicy)) {
        const sync = await syncCloud('account-change');
        if (sync.error || sync.signedIn) throw new Error('Account status is unavailable');
      }
      sendResponse(auth);
    } else if (msg.type === 'cloudSnapshot') {
      await flushActiveSlice(nowMs(), true);
      if (msg.sync) await syncCloud('manual');
      sendResponse(await self.FocusLockCloud.getSnapshot(await ensureState(), false));
    } else if (msg.type === 'cloudSignOut') {
      await flushActiveSlice(nowMs(), true);
      const result = await self.FocusLockCloud.signOut();
      const sync = await syncCloud('account-change');
      sendResponse(sync.error || sync.signedIn ? { ok: false } : result);
    } else if (msg.type === 'youtubeChannelsChanged') {
      // Popup edits are persisted directly through the store; reload the
      // worker copy and push the new filter to every open YouTube tab.
      mem.state = await Store.load();
      notifyRestrictedTabs();
      sendResponse({ ok: true, youtubeFilter: youtubeFilterForState(mem.state) });
    } else if (msg.type === 'permanentSiteAdded') {
      await syncCloud('edit');
      sendResponse({ ok: true });
    } else if (msg.type === 'setSharedSite') {
      try {
        await syncCloud('edit');
        if (strictIsActive(await ensureState()) && msg.isBlocked !== true) {
          sendResponse({ ok: false, error: 'Strict Mode is active. Boundaries are locked until it ends.' });
          return;
        }
        const result = await self.FocusLockCloud.setWebsiteBlocked(msg.domain, msg.isBlocked);
        if (result.ok) await syncCloud('boundary');
        sendResponse(result);
      } catch (e) { sendResponse({ ok: false, error: e?.message || 'Could not save website' }); }
    } else if (msg.type === 'setSharedApps') {
      try {
        await syncCloud('edit');
        if (strictIsActive(await ensureState()) && msg.isBlocked !== true) {
          sendResponse({ ok: false, error: 'Strict Mode is active. Boundaries are locked until it ends.' });
          return;
        }
        const result = await self.FocusLockCloud.setAppsBlocked(msg.packageNames, msg.isBlocked);
        if (result.ok) await syncCloud('boundary');
        sendResponse(result);
      } catch (e) { sendResponse({ ok: false, error: e?.message || 'Could not save applications' }); }
    } else if (msg.type === 'getDashboard') {
      await flushActiveSlice(nowMs(), true);
      await syncCloud('dashboard');
      sendResponse(await self.FocusLockCloud.getDashboard(msg.fromDate, msg.toDate));
    } else if (msg.type === 'focusGroupsSave') {
      await syncCloud('edit');
      if (strictIsActive(await ensureState())) {
        sendResponse({ ok: false, error: 'Merged boundaries cannot be edited during Strict Mode.' });
      } else {
        const result = await self.FocusLockCloud.saveGroups({ groups: msg.groups, updatedAt: msg.updatedAt });
        if (result.ok) await syncCloud('edit');
        sendResponse(result);
      }
    } else if (msg.type === 'frogStatus') {
      await maintainFeatures(false);
      const latest = await ensureState();
      sendResponse({ supported: true, ...self.FocusLockFeatures.frogState(latest.browserFrog, nowMs(),
        dailyFocusSeconds(latest, Store.todayKey(), latest.focusActiveAccountId || '')) });
    } else if (msg.type === 'featureStatus' || msg.type === 'featureRetry') {
      await maintainFeatures(msg.type === 'featureRetry');
      const latest = await ensureState();
      sendResponse({ ok: true, frog: self.FocusLockFeatures.frogState(latest.browserFrog, nowMs(),
        dailyFocusSeconds(latest, Store.todayKey(), latest.focusActiveAccountId || '')),
        timer: latest.focusTimer, pendingSessions: latest.pendingFocusSessions?.length || 0,
        strictPending: Boolean(latest.strictPending), strictMode: strictIsActive(latest), strictEndsAt: latest.strictEndsAt,
        strictSessionId: latest.cloudPrefs?.strictSessionId || '', accountId: latest.cloudAccountId || '',
        strictOriginAccountId: latest.strictOriginAccountId || '',
        strictWeekly: self.FocusLockFeatures.weeklyState(latest.strictWeekly) });
    } else if (msg.type === 'strictCommit') {
      sendResponse(await commitStrict(msg));
    } else if (msg.type === 'strictWeeklySave') {
      await featureSerial(async () => {
        await featureWrite(state => {
          const rule = self.FocusLockFeatures.weeklyState(msg.rule);
          if (rule.enabled && !rule.days.length) throw new Error('Choose at least one weekday.');
          // Preserve the consumed occurrence so approval never re-arms it.
          rule.lastWindow = state.strictWeekly?.lastWindow || '';
          state.strictWeekly = rule; return state;
        });
      });
      await maintainFeatures();
      sendResponse({ ok: true });
    } else if (msg.type === 'frogConfigure' || msg.type === 'frogSelect' || msg.type === 'frogTick') {
      sendResponse(await changeFrog(msg));
    } else if (msg.type === 'focusTimerStart') {
      sendResponse(await startFocusTimer(msg));
    } else if (msg.type === 'focusTimerFinish') {
      sendResponse(await finishFocusTimer(false));
    } else if (msg.type === 'guardianGet' || msg.type === 'guardianSave' || msg.type === 'guardianRequest') {
      if (msg.type === 'guardianSave' && strictIsActive(state)) throw new Error('A trusted person can only be changed before a commitment.');
      sendResponse(await self.FocusLockCloud.guardian(msg));
    } else if (msg.type === 'sharedRulesGet' || msg.type === 'sharedRuleSave') {
      if (msg.type === 'sharedRuleSave') {
        await syncCloud('edit');
        if (strictIsActive(await ensureState())) throw new Error('Shared boundaries cannot change during Strict Mode.');
      }
      const result = await self.FocusLockCloud.sharedRules(msg);
      if (result.ok && msg.type === 'sharedRuleSave') await syncCloud('boundary');
      sendResponse(result);
    } else if (msg.type === 'savePrefs') {
      try {
        const result = await self.FocusLockCloud.savePrefs(msg.prefs || {});
        if (result.ok) await syncCloud('edit');
        sendResponse(result);
      }
      catch (e) { sendResponse({ signedIn: true, ok: false, error: e && e.message ? e.message : 'Prefs save failed' }); }
    } else if (msg.type === 'addWorkRecord') {
      try {
        const result = await self.FocusLockCloud.addWorkRecord(msg.record || {});
        if (result.ok) await syncCloud('edit');
        sendResponse(result);
      }
      catch (e) { sendResponse({ signedIn: true, ok: false, error: e && e.message ? e.message : 'Work log failed' }); }
    } else if (msg.type === 'logFocusSession') {
      try {
        const result = await self.FocusLockCloud.logFocusSession(msg.session || {});
        if (result.ok) await syncCloud('edit');
        sendResponse(result);
      }
      catch (e) { sendResponse({ signedIn: true, ok: false, error: e && e.message ? e.message : 'Focus session failed' }); }
    } else if (msg.type === 'protectionStatus') {
      const t = nowMs();
      const idleTimeoutSec = (state.settings && state.settings.idleTimeoutSec) || 60;
      let idleState = 'active';
      try {
        idleState = await new Promise(res => chrome.idle.queryState(idleTimeoutSec, res));
      } catch (e) { /* idle api unavailable — assume active */ }
      let listsActive = 0;
      for (const l of state.lists) if (listIsActive(l, state, t).active) listsActive++;
      let cloudStatus = { signedIn: false, lastSyncAt: 0, lastError: '' };
      try { cloudStatus = await self.FocusLockCloud.status(); } catch (e) { /* not signed in / unavailable */ }
      sendResponse({
        engineRunning: true,
        focused: Boolean(mem.focused),
        idleState,
        idleTimeoutSec,
        listsActive,
        listsTotal: state.lists.length,
        nuclearActive: Boolean(state.cloudNuke?.isActive || (state.nuclear.active && state.nuclear.until > t)),
        sharedNukeActive: Boolean(state.cloudNuke?.isActive),
        strictActive: strictIsActive(state, t),
        nuclearUntil: state.nuclear && state.nuclear.until ? state.nuclear.until : 0,
        signedIn: Boolean(cloudStatus.signedIn),
        lastSyncAt: Number(cloudStatus.lastSyncAt) || 0,
        lastSyncError: cloudStatus.lastError || '',
        currentUrl: mem.cur.url || '',
        blockedTotal: state.blockedTotal || 0,
      });
    } else if (msg.type === 'snooze') {
      const domain = M.domainOf(msg.url);
      const target = domain && state.lists.some(list => listIsLocked(list) && list.enabled
        && (list.mode === 'whitelist' ? !M.matchesAny(msg.url, list.sites) : M.matchesAny(msg.url, list.sites))
        && !M.matchesAny(msg.url, list.exceptions || []));
      const sharedMode = self.FocusLockPolicy?.verdict(msg.url, state, nowMs())?.mode;
      if (!/^https?:\/\//i.test(msg.url || '') || !domain || target
          || ['group-limit', 'daily-limit', 'schedule', 'global-limit'].includes(sharedMode)
          || M.matchesAny(msg.url, state.permanentSites || [])
          || verdictFor(msg.url, state, nowMs()).mode === 'frog'
          || state.cloudNuke?.isActive || (state.nuclear.active && state.nuclear.until > nowMs())) {
        sendResponse({ ok: false, error: ['daily-limit', 'group-limit', 'global-limit'].includes(sharedMode)
          ? 'This shared daily limit cannot be paused.' : 'This block cannot be snoozed.' });
      } else {
        state.snoozes[domain] = nowMs() + 5 * 60000;
        await Store.save(state); mem.state = state;
        await recheckWebsites();
        sendResponse({ ok: true, until: state.snoozes[domain] });
      }
    } else if (msg.type === 'refresh') {
      mem.state = await Store.load();
      mem.lastFlushedDay = null;
      updateBadge(mem.state);
      await recheckWebsites();
      sendResponse({ ok: true });
    } else {
      sendResponse({ ok: false });
    }
  })().catch((error) => {
    console.warn('[focuslock] message failed', error);
    sendResponse({ ok: false, error: error?.message || 'FocusLock could not complete that request.' });
  });
  return true;
});

chrome.runtime.onInstalled.addListener(async () => {
  mem.state = null;
  await ensureState();
  // Maintenance (expiry, badge, slice flush) stays at 1 min. Cloud rules are
  // checked on navigation and periodically while the browser is idle.
  await chrome.alarms.create('focuslock-maint', { periodInMinutes: 1 });
  await chrome.alarms.create('focuslock-sync', { periodInMinutes: 4 * 60 });
  updateBadge(mem.state);
  await recheckWebsites();
  await syncCloud('installed');
});

chrome.runtime.onStartup.addListener(async () => {
  mem.state = null;
  await ensureState();
  await chrome.alarms.create('focuslock-maint', { periodInMinutes: 1 });
  await chrome.alarms.create('focuslock-sync', { periodInMinutes: 4 * 60 });
  updateBadge(mem.state);
  await recheckWebsites();
  await syncCloud('startup');
});

// Retry durable cloud work promptly when connectivity returns. All boundary
// enforcement continues locally while the network is unavailable.
if (typeof self.addEventListener === 'function') {
  self.addEventListener('online', () => { void syncCloud('reconnect').then(() => maintainFeatures()); });
}

// expose for tests
self.FocusLockEngine = { verdictFor, listIsActive, scheduleActive, minutesUsedToday, inRecurring, strictIsActive };

chrome.runtime.onSuspend?.addListener(() => {
  void flushActiveSlice(nowMs(), true);
});

// MV3 can create a fresh worker for any event, not only browser startup.
// Rehydrate account caches before attaching the authenticated live query.
if (self.FocusLockCloud.startLivePolicy) {
  void (async () => {
    const state = await ensureState();
    await maintainFeatures();
    await recheckWebsites();
    await self.FocusLockCloud.startLivePolicy({
      onPolicy: result => syncCloud('live', result),
      onIdentityChange: () => syncCloud('account-change'),
    }, state);
  })().catch(error => console.warn('[focuslock] live policy startup', error?.message || error));
}
