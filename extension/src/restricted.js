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
      const channelIdentity = parseYoutubeChannelIdentity(url.href);
      if (channelIdentity) return { kind: 'channel', ...channelIdentity };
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

  /* ---- BlockTube-style YouTube channel filter (pure helpers) ---- */
  const YT_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
  const YT_HANDLE_RE = /^[A-Za-z0-9._-]{1,100}$/;
  const YT_SCROLL_ONLY_SURFACES = new Set([
    'home', 'feed', 'subscriptions', 'trending', 'browse', 'passive',
    'shorts', 'shorts-feed', 'shorts-shelf', 'reel-shelf', 'shelf',
    'watch-related', 'related', 'up-next', 'upnext', 'endscreen',
  ]);
  const YT_INTENTIONAL_SURFACES = new Set([
    'search', 'channel', 'watch-current', 'current', 'watch', 'direct',
  ]);

  function decodePathSegment(value) {
    try { return decodeURIComponent(value); } catch (_) { return value; }
  }

  function cleanYoutubeHandle(value) {
    if (typeof value !== 'string') return '';
    const handle = value.trim().replace(/^@/, '').toLowerCase();
    return YT_HANDLE_RE.test(handle) ? handle : '';
  }

  function cleanYoutubeChannelId(value) {
    if (typeof value !== 'string') return '';
    const id = value.trim();
    return YT_CHANNEL_ID_RE.test(id) ? id : '';
  }

  function cleanYoutubeSlug(value) {
    if (typeof value !== 'string') return '';
    let slug = value.trim().replace(/^\/+/, '');
    if (slug.startsWith('@')) return '';
    slug = slug.split('/')[0].toLowerCase();
    if (!slug || slug.length > 100 || /[\s@?#\\]/.test(slug)) return '';
    return slug;
  }

  function cleanYoutubeDisplayName(value) {
    return cleanCandidateText(value, 120);
  }

  function hasChannelIdentity(identity) {
    return Boolean(identity && (identity.handle || identity.channelId || identity.slug || identity.displayName));
  }

  // Parses a channel identity from a YouTube URL/href or bare token.
  // Accepts /@handle, /channel/UC..., /c/<slug>, /user/<slug>, full or
  // scheme-less youtube.com URLs, bare "@handle", and bare UC... ids.
  // Returns {} fields only (never a displayName); null when unrecognized.
  function parseYoutubeChannelIdentity(value, base = 'https://www.youtube.com') {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 2048) return null;
    const bareChannelId = cleanYoutubeChannelId(trimmed);
    if (bareChannelId) return { channelId: bareChannelId };
    if (/^@[A-Za-z0-9._-]{1,100}$/.test(trimmed)) {
      return { handle: trimmed.slice(1).toLowerCase() };
    }
    try {
      let candidate = trimmed;
      if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)
          && /^(www\.|m\.)?(youtube\.com|youtu\.be)(\/|$)/i.test(candidate)) {
        candidate = 'https://' + candidate;
      }
      const url = new URL(candidate, base);
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      const isYoutubeHost = host === 'youtube.com' || host.endsWith('.youtube.com');
      if (!isYoutubeHost) return null;
      const parts = url.pathname.split('/').filter(Boolean).map(decodePathSegment);
      if (!parts.length) return null;
      if (parts[0].startsWith('@')) {
        const handle = cleanYoutubeHandle(parts[0]);
        return handle ? { handle } : null;
      }
      if (parts[0] === 'channel') {
        const channelId = cleanYoutubeChannelId(parts[1] || '');
        return channelId ? { channelId } : null;
      }
      if (parts[0] === 'c' || parts[0] === 'user') {
        const slug = cleanYoutubeSlug(parts[1] || '');
        return slug ? { slug } : null;
      }
      return null;
    } catch (_) { return null; }
  }

  // Extracts validated identity fields from a string or object candidate.
  // Plain text without URL shape falls back to a displayName identity.
  function youtubeChannelIdentityOf(value) {
    if (typeof value === 'string') {
      const parsed = parseYoutubeChannelIdentity(value);
      if (parsed) return parsed;
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > 120 || /[/\\]/.test(trimmed)) return null;
      const displayName = cleanYoutubeDisplayName(trimmed);
      return displayName ? { displayName } : null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const identity = {};
    const handle = cleanYoutubeHandle(
      typeof value.handle === 'string' ? value.handle : '');
    if (handle) identity.handle = handle;
    const channelId = cleanYoutubeChannelId(
      typeof value.channelId === 'string' ? value.channelId : '');
    if (channelId) identity.channelId = channelId;
    const slugSource = typeof value.slug === 'string' ? value.slug : '';
    const slug = cleanYoutubeSlug(slugSource);
    if (slug) identity.slug = slug;
    else if (slugSource.trim().startsWith('@') && !identity.handle) {
      const slugHandle = cleanYoutubeHandle(slugSource);
      if (slugHandle) identity.handle = slugHandle;
    }
    const displayName = cleanYoutubeDisplayName(value.displayName);
    if (displayName) identity.displayName = displayName;
    if (hasChannelIdentity(identity)) return identity;
    const href = typeof value.href === 'string' ? value.href
      : typeof value.url === 'string' ? value.url
        : typeof value.value === 'string' ? value.value : '';
    if (href) {
      const parsed = parseYoutubeChannelIdentity(href);
      if (parsed) {
        return displayName ? { ...parsed, displayName } : parsed;
      }
    }
    return null;
  }

  function youtubeChannelRuleId(identity) {
    const base = identity.channelId || identity.handle || identity.slug || identity.displayName || 'channel';
    const slugified = String(base).toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
    return 'ytc_' + (slugified || 'channel');
  }

  function normalizeYoutubeChannelRule(input) {
    const identity = youtubeChannelIdentityOf(input);
    if (!identity || !hasChannelIdentity(identity)) return null;
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const id = typeof source.id === 'string' && source.id.trim()
      ? source.id.trim().slice(0, 128) : youtubeChannelRuleId(identity);
    return {
      id,
      ...identity,
      scope: source.scope === 'hard' ? 'hard' : 'scroll-only',
      enabled: source.enabled !== false,
    };
  }

  function sameYoutubeChannelIdentity(a, b) {
    if (!hasChannelIdentity(a) || !hasChannelIdentity(b)) return false;
    if (a.channelId && b.channelId && a.channelId === b.channelId) return true;
    if (a.handle && b.handle && a.handle === b.handle) return true;
    if (a.slug && b.slug && a.slug === b.slug) return true;
    const aStrong = a.channelId || a.handle || a.slug;
    const bStrong = b.channelId || b.handle || b.slug;
    if (!aStrong && !bStrong && a.displayName && b.displayName) {
      return a.displayName.toLowerCase() === b.displayName.toLowerCase();
    }
    return false;
  }

  function normalizeYoutubeChannels(value) {
    if (!Array.isArray(value)) return [];
    const out = [];
    for (const item of value.slice(0, 500)) {
      const rule = normalizeYoutubeChannelRule(item);
      if (!rule) continue;
      const existing = out.find((kept) => sameYoutubeChannelIdentity(kept, rule));
      if (existing) {
        for (const field of ['handle', 'channelId', 'slug', 'displayName']) {
          if (!existing[field] && rule[field]) existing[field] = rule[field];
        }
        if (rule.scope === 'hard') existing.scope = 'hard';
        continue;
      }
      out.push(rule);
      if (out.length >= 500) break;
    }
    return out;
  }

  function youtubeChannelIdentityKey(identity) {
    const clean = youtubeChannelIdentityOf(identity);
    if (!clean) return '';
    if (clean.channelId) return 'id:' + clean.channelId;
    if (clean.handle) return 'handle:' + clean.handle;
    if (clean.slug) return 'slug:' + clean.slug;
    return 'name:' + clean.displayName.toLowerCase();
  }

  // Matching priority: channelId > handle > slug > displayName. The first
  // tier present on both sides decides, so a stronger identifier that
  // differs prevents a weaker (displayName) match.
  function matchesYoutubeChannel(rule, candidate) {
    const expected = youtubeChannelIdentityOf(rule);
    const actual = youtubeChannelIdentityOf(candidate);
    if (!hasChannelIdentity(expected) || !hasChannelIdentity(actual)) return false;
    if (expected.channelId && actual.channelId) return expected.channelId === actual.channelId;
    if (expected.handle && actual.handle) return expected.handle === actual.handle;
    if (expected.slug && actual.slug) return expected.slug === actual.slug;
    if (expected.displayName && actual.displayName) {
      return expected.displayName.toLowerCase() === actual.displayName.toLowerCase();
    }
    return false;
  }

  function findYoutubeChannelRule(rules, candidate, options = {}) {
    if (!Array.isArray(rules)) return null;
    const enabledOnly = !options || options.enabledOnly !== false;
    for (const raw of rules) {
      const rule = normalizeYoutubeChannelRule(raw);
      if (!rule) continue;
      if (enabledOnly && !rule.enabled) continue;
      if (matchesYoutubeChannel(rule, candidate)) return rule;
    }
    return null;
  }

  function youtubeFilterRules(rules) {
    return normalizeYoutubeChannels(rules).filter((rule) => rule.enabled);
  }

  function youtubeFilterRevision(rules) {
    const normalized = normalizeYoutubeChannels(rules);
    const text = JSON.stringify(normalized);
    let hash = 5381;
    for (let i = 0; i < text.length; i += 1) {
      hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
    }
    return `ytc-${normalized.length}-${hash.toString(36)}`;
  }

  // Embodies the scope semantics:
  // - hard: hide everywhere (feeds, search, channel page, watch itself,
  //   related/up-next, Shorts) — checked for every known/unknown surface.
  // - scroll-only: hide only on passive discovery surfaces (home/feed/
  //   subscriptions/trending browse grids, Shorts feed & shelves, and
  //   watch-page related/up-next/endscreen). Search results, direct
  //   channel pages, and the currently-watched video are intentional
  //   surfaces and stay visible. With no explicit surface, the route
  //   kind decides: home-or-feed/shorts-video are passive, search/
  //   channel/watch are intentional, anything else is left alone.
  function shouldHideChannel(rule, routeKind, surface) {
    const normalized = normalizeYoutubeChannelRule(rule);
    if (!normalized || !normalized.enabled) return false;
    let route = routeKind;
    let surf = surface;
    if (route && typeof route === 'object') {
      if (!surf && typeof route.surface === 'string') surf = route.surface;
      route = route.kind;
    }
    if (normalized.scope === 'hard') return true;
    if (typeof surf === 'string' && surf) {
      const key = surf.toLowerCase();
      if (YT_INTENTIONAL_SURFACES.has(key)) return false;
      return YT_SCROLL_ONLY_SURFACES.has(key);
    }
    return route === 'home-or-feed' || route === 'shorts-video';
  }

  function normalizePolicy(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        !Array.isArray(value.sites) || value.sites.length > 2 ||
        !value.sites.every(site => typeof site === 'string' && SITES.has(site)) ||
        typeof value.revision !== 'string' || !value.revision || value.revision.length > 128) return null;
    return { sites: [...new Set(value.sites)], revision: value.revision };
  }

  function accountBlocksSite(url, state) {
    if (!state || typeof state.cloudAccountId !== 'string' || !state.cloudAccountId) return false;
    const host = hostFor(url);
    if (!host) return false;
    const matcher = root.FocusLockMatcher;
    return (Array.isArray(state.cloudSites) ? state.cloudSites : []).some(site => {
      if (!site || site.isBlocked !== true || typeof site.domain !== 'string') return false;
      const domain = site.domain.trim().toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
      if (!domain) return false;
      if (matcher?.matchesAny) return matcher.matchesAny(url, [domain]);
      return host === domain || host.endsWith('.' + domain);
    });
  }

  function eligibleBlock(url, verdict, state) {
    const site = siteForUrl(url);
    if (!site || !state || (state.permanentSites || []).some(pattern =>
      root.FocusLockMatcher?.matchesAny(url, [pattern]))) return false;
    if (!verdict?.blocked || !['blacklist', 'daily-limit', 'earned-time'].includes(verdict.mode)) return false;
    // Only sites whose block is enabled on the FocusLock account qualify. Local
    // Chrome lists and signed-out blocks keep their normal full-block behavior.
    if (!accountBlocksSite(url, state)) return false;
    // Shared/account and immutable boundary blocks never gain a media exception.
    const ordinarySharedSite = verdict.listId === '__shared' &&
      ((verdict.reason === 'account' && verdict.mode === 'blacklist') ||
       (verdict.reason === 'manual' && verdict.mode === 'earned-time'));
    const protectedMode = verdict.reason === 'frozen-lock' || String(verdict.reason || '').startsWith('schedule:');
    if (!ordinarySharedSite || verdict.reason === 'permanent' || protectedMode) return false;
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
    parseYoutubeChannelIdentity, youtubeChannelIdentityOf, normalizeYoutubeChannelRule,
    normalizeYoutubeChannels, youtubeChannelIdentityKey, matchesYoutubeChannel,
    findYoutubeChannelRule, youtubeFilterRules, youtubeFilterRevision, shouldHideChannel,
  };
})(typeof self !== 'undefined' ? self : globalThis);
