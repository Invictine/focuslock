/* Shared Android account-policy verdicts for the extension service worker. */
(function (root) {
  'use strict';

  const matcher = () => root.FocusLockMatcher || globalThis.FocusLockMatcher;
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  const finite = value => Number.isFinite(Number(value)) ? Number(value) : 0;
  const positiveSeconds = value => Math.max(0, finite(value));

  function dayKey(t) {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function normalizedHost(value) {
    const raw = String(value || '').trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    if (!raw) return '';
    if (!raw.includes('://') && !raw.includes('/') && !raw.includes(':')) return raw;
    try {
      const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
      return url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
    } catch (_) { return raw.split('/')[0].split(':')[0]; }
  }

  function hostMatches(host, key) {
    host = normalizedHost(host);
    key = normalizedHost(key);
    return Boolean(host && key && (host === key || host.endsWith(`.${key}`)));
  }

  function rawHostMatches(normHost, normKey) {
    return Boolean(normHost && normKey && (normHost === normKey || normHost.endsWith(`.${normKey}`)));
  }

  function getHost(url) {
    try { return new URL(url).hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, ''); }
    catch (_) { return ''; }
  }

  const cloudSiteIndexCache = new WeakMap();
  function getCloudSiteIndex(cloudSites) {
    if (!Array.isArray(cloudSites) || !cloudSites.length) return null;
    const len = cloudSites.length;
    const cached = cloudSiteIndexCache.get(cloudSites);
    if (cached) {
      if (cached.frozen && Object.isFrozen(cloudSites)) return cached.index;
      if (cached.len === len && cloudSites[0] === cached.firstRef && cloudSites[len - 1] === cached.lastRef) {
        let same = true;
        for (let i = 0; i < len; i++) {
          const s = cloudSites[i];
          if (s !== cached.refs[i] || (s && s.isBlocked === true) !== cached.blocked[i] || s?.domain !== cached.domains[i]) {
            same = false;
            break;
          }
        }
        if (same) return cached.index;
      }
    }
    const exactMap = new Map();
    const fallbackSites = [];
    const refs = new Array(len);
    const blocked = new Uint8Array(len);
    const domains = new Array(len);
    let allFrozen = Object.isFrozen(cloudSites);
    for (let i = 0; i < len; i++) {
      const site = cloudSites[i];
      if (allFrozen && site && !Object.isFrozen(site)) allFrozen = false;
      refs[i] = site;
      const isB = Boolean(site && site.isBlocked === true);
      blocked[i] = isB ? 1 : 0;
      domains[i] = site?.domain;
      if (!isB || typeof site.domain !== 'string') continue;
      const d = site.domain.trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
      if (d && !d.includes('/') && !d.includes('*') && !d.startsWith('/') && !d.includes(':')) {
        if (!exactMap.has(d)) exactMap.set(d, site);
      } else {
        fallbackSites.push(site);
      }
    }
    const index = { exactMap, fallbackSites };
    cloudSiteIndexCache.set(cloudSites, { frozen: allFrozen, len, firstRef: cloudSites[0], lastRef: cloudSites[len - 1], refs, blocked, domains, index });
    return index;
  }

  function selectedSite(url, state, parsedUrl) {
    const idx = getCloudSiteIndex(state.cloudSites);
    if (!idx) return undefined;
    const m = matcher();
    const parsed = parsedUrl || (m?.normalizeUrl ? m.normalizeUrl(url) : null);
    const fullHost = parsed?.ok ? parsed.host : getHost(url);
    if (fullHost && idx.exactMap.size) {
      let cursor = fullHost;
      while (cursor) {
        const hit = idx.exactMap.get(cursor);
        if (hit) return hit;
        const dot = cursor.indexOf('.');
        if (dot === -1) break;
        cursor = cursor.slice(dot + 1);
      }
    }
    for (let i = 0; i < idx.fallbackSites.length; i++) {
      const site = idx.fallbackSites[i];
      if (m ? m.matchesAny(url, [site.domain], parsed) : hostMatches(fullHost, site.domain)) return site;
    }
    return undefined;
  }

  function deltaForDay(current, baseline, date) {
    const day = record(current?.[date]) ? current[date] : null;
    if (!day) return 0;
    const before = record(baseline?.[date]) ? baseline[date] : null;
    let total = 0;
    for (const domain in day) {
      if (!Object.hasOwn(day, domain)) continue;
      const s = day[domain];
      if (typeof s !== 'number' || !(s > 0)) continue;
      const b = before ? before[domain] : 0;
      const bs = typeof b === 'number' && b > 0 ? b : 0;
      if (s > bs) total += s - bs;
    }
    return total;
  }

  function sumDayDelta(day, before) {
    let total = 0;
    for (const domain in day) {
      if (!Object.hasOwn(day, domain)) continue;
      const s = day[domain];
      const sv = typeof s === 'number' ? (s > 0 ? s : 0) : positiveSeconds(s);
      if (sv <= 0) continue;
      const b = before ? before[domain] : 0;
      const bv = typeof b === 'number' ? (b > 0 ? b : 0) : positiveSeconds(b);
      if (sv > bv) total += sv - bv;
    }
    return total;
  }

  // Historical days' objects are never mutated once the day rolls over; only
  // `today` is mutated in-place by active slice flushes. Caching past days by
  // (dayObj, baselineObj, todayKey) turns 60-day scans into a single day scan.
  const leisureSummaryCache = new WeakMap();
  function allPositiveDeltas(current, baseline, todayStr) {
    if (!record(current)) return 0;
    const today = todayStr || dayKey(Date.now());
    const cached = leisureSummaryCache.get(current);
    if (cached && cached.baseline === baseline && cached.today === today) {
      let keysMatch = true;
      let count = 0;
      for (const date in current) {
        if (!Object.hasOwn(current, date)) continue;
        count++;
        if (date !== today && cached.pastRefs.get(date) !== current[date]) {
          keysMatch = false;
          break;
        }
      }
      if (keysMatch && count === cached.dayCount) {
        const todayDay = record(current[today]) ? current[today] : null;
        const todayBefore = record(baseline?.[today]) ? baseline[today] : null;
        return cached.pastTotal + (todayDay ? sumDayDelta(todayDay, todayBefore) : 0);
      }
    }
    let pastTotal = 0;
    let todayTotal = 0;
    let dayCount = 0;
    const pastRefs = new Map();
    for (const date in current) {
      if (!Object.hasOwn(current, date)) continue;
      dayCount++;
      const day = current[date];
      if (!record(day)) continue;
      const before = record(baseline?.[date]) ? baseline[date] : null;
      const d = sumDayDelta(day, before);
      if (date === today) todayTotal += d;
      else {
        pastTotal += d;
        pastRefs.set(date, day);
      }
    }
    leisureSummaryCache.set(current, { baseline, today, pastTotal, dayCount, pastRefs });
    return pastTotal + todayTotal;
  }

  function effectiveBalance(state, todayStr) {
    const cloudState = state?.cloudPolicy?.state;
    if (!cloudState) return 0;
    return Math.max(0, positiveSeconds(cloudState.creditBalanceSeconds) -
      allPositiveDeltas(state.leisureStats, state.cloudLeisureBaseline, todayStr));
  }

  function selectedSiteFromIndex(url, state, parsedUrl) {
    return selectedSite(url, state, parsedUrl);
  }

  function policyUsage(state, date) {
    const usage = state.cloudUsage;
    return usage && usage.date === date ? usage : { date, targets: [], groups: [] };
  }

  function localTrackedDelta(state, date, key) {
    const local = record(state.stats?.[date]) ? state.stats[date] : {};
    const allBaselines = state.cloudUsageBaseline || {};
    const baseline = record(allBaselines[date]) ? allBaselines[date] : {};
    return Object.entries(local).reduce((sum, [domain, seconds]) => {
      if (!hostMatches(domain, key)) return sum;
      return sum + Math.max(0, positiveSeconds(seconds) - positiveSeconds(baseline[domain]));
    }, 0);
  }

  function groupUsageExceeded(url, state, cloudPolicy, usage, normHost) {
    const host = normHost || getHost(url);
    for (const group of Array.isArray(cloudPolicy.groups) ? cloudPolicy.groups : []) {
      const capMinutes = finite(group.dailyLimitMinutes);
      if (group.limitEnabled === false || capMinutes <= 0) continue;
      const members = Array.isArray(group.members) ? group.members : [];
      const websiteKeys = [];
      for (const member of members) {
        const kind = String(member?.targetKind || '').toLowerCase();
        if (kind === 'website' || kind === 'site') {
          const k = normalizedHost(member.targetKey);
          if (k) websiteKeys.push(k);
        }
      }
      if (!websiteKeys.some(key => rawHostMatches(host, key))) continue;

      const remote = Array.isArray(usage.groups)
        ? usage.groups.find(row => row?.groupId === group.groupId) : null;
      const remoteSeconds = positiveSeconds(remote?.trackedSeconds);
      const localDomains = record(state.stats?.[usage.date]) ? state.stats[usage.date] : {};
      const allBaselines = state.cloudUsageBaseline || {};
      const baseline = record(allBaselines[usage.date]) ? allBaselines[usage.date] : {};
      let localDelta = 0;
      for (const [domain, seconds] of Object.entries(localDomains)) {
        const nd = normalizedHost(domain);
        if (!websiteKeys.some(key => rawHostMatches(nd, key))) continue;
        localDelta += Math.max(0, positiveSeconds(seconds) - positiveSeconds(baseline[domain]));
      }
      if (remoteSeconds + localDelta >= capMinutes * 60) return group;
    }
    return null;
  }

  function targetLimitExceeded(url, state, cloudPolicy, usage, normHost) {
    const host = normHost || getHost(url);
    for (const limit of Array.isArray(cloudPolicy.limits) ? cloudPolicy.limits : []) {
      const kind = String(limit?.targetKind || '').toLowerCase();
      if (kind !== 'site' && kind !== 'website') continue;
      const limitKey = normalizedHost(limit.targetKey);
      if (!rawHostMatches(host, limitKey)) continue;
      if (limit.isBlockedNow === true) return limit;
      const capMinutes = finite(limit.dailyLimitMinutes);
      if (capMinutes <= 0) continue;
      const remoteSeconds = Array.isArray(usage.targets) ? usage.targets.reduce((sum, row) => {
        if (!['site', 'website'].includes(String(row?.targetKind || '').toLowerCase()) ||
            !rawHostMatches(normalizedHost(row.targetKey), limitKey)) return sum;
        return sum + positiveSeconds(row.trackedSeconds);
      }, 0) : 0;
      const used = remoteSeconds + localTrackedDelta(state, usage.date, limitKey);
      if (used >= capMinutes * 60) return limit;
    }
    return null;
  }

  function globalDailyCapExceeded(state, cloudState, date) {
    const capMinutes = finite(state.cloudPrefs?.globalDailyCapMinutes);
    if (capMinutes <= 0) return false;
    const remoteSeconds = cloudState.lastResetDate === date
      ? positiveSeconds(cloudState.totalScrollSecondsToday) : 0;
    const pendingLocalSpend = deltaForDay(state.leisureStats, state.cloudLeisureBaseline, date);
    return remoteSeconds + pendingLocalSpend >= capMinutes * 60;
  }

  function scheduleIsActive(schedule, t, site) {
    if (!schedule || schedule.isEnabled !== true) return false;
    const kind = String(schedule.targetKind || '').toLowerCase();
    if (kind === 'all' || kind === '*') {
      // Applies to all selected sites.
    } else if (kind === 'site' || kind === 'website') {
      if (!hostMatches(normalizedHost(site?.domain || ''), schedule.targetKey)) return false;
    } else if (kind === 'category') {
      if (!site?.category || String(site.category).toLowerCase() !== String(schedule.targetKey || '').toLowerCase()) return false;
    } else return false;

    const date = new Date(t);
    const minute = date.getHours() * 60 + date.getMinutes();
    const start = Math.max(0, Math.min(1439, Math.floor(finite(schedule.startMinute))));
    const end = Math.max(0, Math.min(1440, Math.floor(finite(schedule.endMinute))));
    const days = Array.isArray(schedule.days) ? schedule.days : [];
    if (start === end) return days.includes(date.getDay());
    if (start < end) return days.includes(date.getDay()) && minute >= start && minute < end;
    const previousDay = (date.getDay() + 6) % 7;
    return minute >= start ? days.includes(date.getDay()) : minute < end && days.includes(previousDay);
  }

  function domainSnoozed(state, host, t) {
    const domain = normalizedHost(host || '');
    const snoozes = record(state.snoozes) ? state.snoozes : {};
    const until = finite(snoozes[domain]);
    return until > t;
  }

  function block(mode, reason, listId, listName) {
    return { blocked: true, mode, reason, listId, listName };
  }

  function verdict(url, state, t, parsedUrl, precomputedSite) {
    state = record(state) ? state : {};
    t = Number.isFinite(t) ? t : Date.now();
    const m = matcher();
    if (!url || (m && m.isInternalUrl(url))) return null;
    const cloudPolicy = state.cloudPolicy;
    // Keep the legacy service-worker shared-boundary path authoritative until an
    // account policy snapshot has been explicitly loaded.
    if (!record(cloudPolicy)) return null;
    const parsed = parsedUrl || (m?.normalizeUrl ? m.normalizeUrl(url) : null);
    const host = parsed ? (parsed.ok ? parsed.shortHost : '') : getHost(url);
    if (!host) return null;

    if (m?.matchesAny(url, state.permanentSites || [], parsed)) {
      return block('permanent', 'permanent', '__permanent', 'Permanent block');
    }
    const authUrl = root.FocusLockCloud?.isAuthUrl?.(url) === true;
    if (state.cloudNuke?.isActive === true && !authUrl) {
      return block('shared-nuke', 'shared-nuclear', '__shared_nuclear', 'Shared Nuclear Block');
    }

    const date = dayKey(t);
    const usage = policyUsage(state, date);
    const matchedGroup = groupUsageExceeded(url, state, cloudPolicy, usage, host);
    if (matchedGroup) {
      return block('daily-limit', 'limit', `group:${matchedGroup.groupId}`, matchedGroup.name || 'Merged group limit');
    }
    const matchedLimit = targetLimitExceeded(url, state, cloudPolicy, usage, host);
    if (matchedLimit) {
      return block('daily-limit', 'limit', `limit:${matchedLimit.targetKind}:${matchedLimit.targetKey}`,
        matchedLimit.label || 'Daily limit');
    }

    const site = precomputedSite !== undefined ? precomputedSite : selectedSiteFromIndex(url, state, parsed);
    if (!site) return null;
    const cloudState = cloudPolicy.state || {};
    if (globalDailyCapExceeded(state, cloudState, date)) {
      return block('daily-limit', 'limit', '__global_daily_cap', 'Daily leisure cap');
    }
    const schedule = (Array.isArray(cloudPolicy.schedules) ? cloudPolicy.schedules : [])
      .find(row => scheduleIsActive(row, t, site));
    if (schedule) return block('schedule', 'schedule', schedule.scheduleId || '__schedule', schedule.label || 'Scheduled block');
    if (domainSnoozed(state, host, t)) return null;
    if (effectiveBalance(state, date) <= 0) {
      return block('earned-time', 'manual', '__shared', 'Leisure time used');
    }
    return null;
  }

  function isLeisure(url, state, t, parsedUrl) {
    state = record(state) ? state : {};
    t = Number.isFinite(t) ? t : Date.now();
    const m = matcher();
    if (!record(state.cloudPolicy) || !url || (m && m.isInternalUrl(url))) return false;
    const parsed = parsedUrl || (m?.normalizeUrl ? m.normalizeUrl(url) : null);
    if (m?.matchesAny(url, state.permanentSites || [], parsed)) return false;
    const authUrl = root.FocusLockCloud?.isAuthUrl?.(url) === true;
    if (state.cloudNuke?.isActive === true && !authUrl) return false;
    const site = selectedSiteFromIndex(url, state, parsed);
    const host = parsed ? (parsed.ok ? parsed.shortHost : '') : getHost(url);
    if (!site || domainSnoozed(state, host, t) || effectiveBalance(state, dayKey(t)) <= 0) return false;
    return verdict(url, state, t, parsed) === null;
  }

  root.FocusLockPolicy = { verdict, isLeisure, effectiveBalance, selectedSite };
})(typeof self !== 'undefined' ? self : globalThis);
