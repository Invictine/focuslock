/* Narrow helpers for the extension-hosted, approved-video experience. */
(function (root) {
  'use strict';

  const SITES = new Set(['youtube', 'x']);
  function hostFor(url) {
    try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); }
    catch (_) { return ''; }
  }

  function siteForUrl(url) {
    const host = hostFor(url);
    if (['youtube.com', 'm.youtube.com'].includes(host) || host.endsWith('.youtube.com')) return 'youtube';
    if (['x.com', 'twitter.com'].includes(host) || host.endsWith('.x.com') || host.endsWith('.twitter.com')) return 'x';
    return '';
  }

  function normalizePolicy(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        !Array.isArray(value.sites) || value.sites.length > 2 ||
        !value.sites.every(site => typeof site === 'string' && SITES.has(site)) ||
        typeof value.revision !== 'string' || !value.revision || value.revision.length > 128) return null;
    return { sites: [...new Set(value.sites)], revision: value.revision };
  }

  function eligibleBlock(url, verdict, state) {
    const site = siteForUrl(url);
    if (!site || !state || (state.permanentSites || []).some(pattern =>
      root.FocusLockMatcher?.matchesAny(url, [pattern]))) return false;
    if (!verdict?.blocked || !['blacklist', 'daily-limit', 'earned-time'].includes(verdict.mode)) return false;
    // Shared/account and immutable boundary blocks never gain a media exception.
    const ordinarySharedSite = verdict.listId === '__shared' &&
      ((verdict.reason === 'account' && verdict.mode === 'blacklist') ||
       (verdict.reason === 'manual' && verdict.mode === 'earned-time'));
    const localList = Array.isArray(state.lists) && state.lists.some(list => list?.id === verdict.listId);
    const protectedLocalMode = verdict.reason === 'frozen-lock' || String(verdict.reason || '').startsWith('schedule:');
    if ((!ordinarySharedSite && !localList) || verdict.reason === 'permanent' || protectedLocalMode) return false;
    return site;
  }

  function validResult(result, site) {
    return !!result && typeof result === 'object' && !Array.isArray(result) &&
      typeof result.id === 'string' && result.id.length > 0 && result.id.length <= 512 &&
      typeof result.title === 'string' && result.title.trim().length > 0 && result.title.length <= 500 &&
      typeof result.grant === 'string' && result.grant.length > 0 && result.grant.length <= 4096 &&
      SITES.has(site);
  }

  function candidateUrl(id, site) {
    if (typeof id !== 'string') return '';
    if (site === 'youtube' && /^[a-zA-Z0-9_-]{11}$/.test(id)) {
      return 'https://www.youtube.com/watch?v=' + id;
    }
    if (site === 'x' && /^[0-9]{1,20}$/.test(id)) return 'https://x.com/i/status/' + id;
    return '';
  }

  function mediaUrl(value, site) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return '';
      const host = url.hostname.toLowerCase();
      const allowed = site === 'x' ? host === 'video.twimg.com'
        : site === 'youtube' && host.endsWith('.googlevideo.com');
      if (!allowed) return '';
      return url.href;
    } catch (_) { return ''; }
  }

  root.FocusLockRestricted = { siteForUrl, normalizePolicy, eligibleBlock, validResult, candidateUrl, mediaUrl };
})(typeof self !== 'undefined' ? self : globalThis);
