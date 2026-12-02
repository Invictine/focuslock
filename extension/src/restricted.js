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
    if (host === 'accounts.youtube.com' || host === 'consent.youtube.com') return '';
    if (['youtube.com', 'm.youtube.com', 'youtu.be'].includes(host) || host.endsWith('.youtube.com')) return 'youtube';
    if (['x.com', 'twitter.com'].includes(host) || host.endsWith('.x.com') || host.endsWith('.twitter.com')) return 'x';
    return '';
  }

  function youtubeIdFromHref(value, base = 'https://www.youtube.com') {
    if (typeof value !== 'string' || !value.trim()) return '';
    try {
      const url = new URL(value.trim(), base);
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      let id = '';
      if (host === 'youtu.be') {
        id = url.pathname.replace(/^\/+/, '').split('/')[0] || '';
      } else if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
        if (url.pathname === '/watch') id = url.searchParams.get('v') || '';
        else if (url.pathname.startsWith('/shorts/')) id = url.pathname.slice(8).split('/')[0] || '';
        else if (url.pathname.startsWith('/live/')) id = url.pathname.slice(6).split('/')[0] || '';
        else if (url.pathname.startsWith('/embed/')) id = url.pathname.slice(7).split('/')[0] || '';
      }
      return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : '';
    } catch (_) { return ''; }
  }

  function xIdFromHref(value, base = 'https://x.com') {
    if (typeof value !== 'string' || !value.trim()) return '';
    try {
      const url = new URL(value.trim(), base);
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      if (!['x.com', 'twitter.com'].includes(host) && !host.endsWith('.x.com') && !host.endsWith('.twitter.com')) return '';
      const parts = url.pathname.split('/').filter(Boolean);
      const mediaTabs = new Set(['video', 'photo', 'analytics']);
      let id = '';
      if (parts[1] === 'status' && (parts.length === 3 || (parts.length >= 4 && mediaTabs.has(parts[3])))) {
        id = parts[2];
      } else if (parts[0] === 'i' && parts[1] === 'web' && parts[2] === 'status'
          && (parts.length === 4 || (parts.length >= 5 && mediaTabs.has(parts[4])))) {
        id = parts[3];
      }
      return /^[0-9]{1,20}$/.test(id) ? id : '';
    } catch (_) { return ''; }
  }

  function youtubeRoute(value) {
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      const id = youtubeIdFromHref(url.href);
      if (host === 'youtu.be' && id) {
        return { kind: 'shorts-video', id, watchUrl: `https://www.youtube.com/watch?v=${id}` };
      }
      if (url.pathname === '/watch' && id) return { kind: 'watch', id };
      if (url.pathname.startsWith('/shorts/') && id) {
        const origin = host === 'm.youtube.com' ? 'https://m.youtube.com' : 'https://www.youtube.com';
        return { kind: 'shorts-video', id, watchUrl: `${origin}/watch?v=${id}` };
      }
      if (url.pathname === '/results') {
        return { kind: 'search', query: (url.searchParams.get('search_query') || '').trim() };
      }
      return { kind: 'home-or-feed' };
    } catch (_) { return { kind: 'home-or-feed' }; }
  }

  function xRoute(value) {
    try {
      const url = new URL(value);
      const path = url.pathname;
      if (path === '/login' || path.startsWith('/i/flow/login') || path.startsWith('/i/jf/onboarding')
          || path.startsWith('/account/access') || path.startsWith('/i/oauth2')) {
        return { kind: 'auth' };
      }
      const id = xIdFromHref(url.href);
      if (id) return { kind: 'status', id };
      if (path === '/search') {
        return { kind: 'search', query: (url.searchParams.get('q') || '').trim() };
      }
      return { kind: 'home-or-feed' };
    } catch (_) { return { kind: 'home-or-feed' }; }
  }

  function routeForUrl(url) {
    const site = siteForUrl(url);
    if (site === 'youtube') return { site, ...youtubeRoute(url) };
    if (site === 'x') return { site, ...xRoute(url) };
    return { site: '', kind: '' };
  }

  function cleanCandidateText(value, limit) {
    return String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
  }

  function sanitizeCandidates(candidates, site) {
    if (!Array.isArray(candidates) || !SITES.has(site)) return [];
    const out = [];
    const seen = new Set();
    for (const item of candidates) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!candidateUrl(id, site) || seen.has(id)) continue;
      const title = cleanCandidateText(item.title, 180);
      if (!title) continue;
      seen.add(id);
      out.push({ id, title, description: cleanCandidateText(item.description, 500) });
      if (out.length >= 4) break;
    }
    return out;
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

  root.FocusLockRestricted = {
    siteForUrl, normalizePolicy, eligibleBlock, validResult, candidateUrl, mediaUrl,
    youtubeIdFromHref, xIdFromHref, youtubeRoute, xRoute, routeForUrl, sanitizeCandidates,
  };
})(typeof self !== 'undefined' ? self : globalThis);
