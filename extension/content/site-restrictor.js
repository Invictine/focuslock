/* In-page uBlock-style DOM removal and route enforcement for YouTube & X.
   Removes distracting elements directly from the DOM without injecting overlays. */
(function (root) {
  'use strict';

  const Restricted = root.FocusLockRestricted;
  const MAX_AI_REVIEWED = 12;
  const AI_BATCH_SIZE = 4;

  const state = {
    active: false,
    applying: false,
    site: '',
    restrictedMode: false,
    filterOnly: false,
    youtubeFilter: { rules: [], revision: '' },
    aiTracking: false,
    aiRevision: '',
    aiError: '',
    lastUrl: '',
    redirectingTo: '',
    removedCount: 0,
    observer: null,
    urlPollTimer: null,
    attrObserver: null,
    playerResizeObserver: null,
    playerObservedNodes: new WeakSet(),
    playerResizeRaf: 0,
    playerResizeTimer: null,
    lastPlayerResizeAt: 0,
    videoGuardHooked: new WeakSet(),
    searchSessionKey: '',
    searchInFlight: false,
    searchReviewedIds: new Set(),
    searchAllowedIds: new Set(),
    searchRejectedIds: new Set(),
    searchError: '',
    searchTotalChecked: 0,
    userScrolled: false,
    watchDecisions: new Map(), // `${revision}:${site}:${id}` -> boolean
    watchInFlightKey: '',
    onRouteChange: null,
  };

  function docEl() {
    return document.documentElement;
  }

  function currentRoute() {
    if (!Restricted) return { site: '', kind: '' };
    return Restricted.routeForUrl(location.href);
  }

  function setHtmlAttr(name, value) {
    const el = docEl();
    if (!el) return;
    if (value == null || value === '') {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else {
      const next = String(value);
      if (el.getAttribute(name) !== next) el.setAttribute(name, next);
    }
  }

  function removeDomElement(el) {
    if (!el || !el.isConnected) return false;
    const tag = el.tagName;
    if (tag === 'HTML' || tag === 'BODY' || tag === 'HEAD' || tag === 'MAIN') return false;
    try {
      el.setAttribute('data-focuslock-removed', '1');
      el.remove();
      state.removedCount += 1;
      return true;
    } catch (_) {
      return false;
    }
  }

  function removeMatching(selector, rootNode = document) {
    let count = 0;
    let nodes;
    try {
      nodes = rootNode.querySelectorAll(selector);
    } catch (_) {
      return 0;
    }
    for (const node of nodes) {
      if (removeDomElement(node)) count += 1;
    }
    return count;
  }

  function pauseAndMuteVideo(video) {
    if (!video) return;
    try {
      video.muted = true;
      if (!video.paused) video.pause();
    } catch (_) { /* ignore media state error */ }
  }

  function stopStrayVideos(exceptPlayerSelector) {
    for (const video of document.querySelectorAll('video')) {
      if (exceptPlayerSelector && video.closest(exceptPlayerSelector)) continue;
      pauseAndMuteVideo(video);
      try {
        if (video.getAttribute('src')) {
          video.removeAttribute('src');
          video.load();
        }
      } catch (_) { /* ignore */ }
    }
  }

  function stopMedia() {
    stopStrayVideos('');
  }

  function sendReview(site, candidates) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: 'restrictedReview', url: location.href, site, candidates },
          (response) => {
            if (chrome.runtime.lastError) {
              resolve({ ok: false, error: 'FocusLock AI topic check is unavailable.' });
              return;
            }
            resolve(response || { ok: false, error: 'FocusLock AI topic check did not respond.' });
          },
        );
      } catch (_) {
        resolve({ ok: false, error: 'FocusLock AI topic check is unavailable.' });
      }
    });
  }

  function hookVideoGate(video) {
    if (!video || state.videoGuardHooked.has(video)) return;
    state.videoGuardHooked.add(video);
    const guard = () => {
      if (!state.active || !state.aiTracking) return;
      const gate = docEl()?.getAttribute('data-focuslock-video-gate');
      if (gate !== 'approved') pauseAndMuteVideo(video);
    };
    video.addEventListener('play', guard, true);
    video.addEventListener('playing', guard, true);
    guard();
  }

  function isYoutubeVideoLockup(lockup) {
    if (!lockup) return false;
    return Boolean(lockup.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]'))
      && !lockup.querySelector('a[href*="/playlist?list="]');
  }

  function rewriteShortsLinks(container) {
    for (const a of container.querySelectorAll('a[href*="/shorts/"]')) {
      const sid = Restricted.youtubeIdFromHref(a.getAttribute('href'), location.origin);
      if (sid) a.setAttribute('href', `/watch?v=${sid}`);
    }
  }

  function extractYoutubeSearchCandidates() {
    const items = [];
    const seen = new Set();
    for (const card of document.querySelectorAll('ytd-video-renderer, ytm-video-with-context-renderer, yt-lockup-view-model')) {
      if (card.tagName === 'YT-LOCKUP-VIEW-MODEL' && !isYoutubeVideoLockup(card)) continue;
      const link = card.querySelector('a#video-title, a[href*="/watch?v="], a[href*="/shorts/"]');
      const href = link?.getAttribute('href') || '';
      const id = Restricted.youtubeIdFromHref(href, location.origin);
      if (!id || seen.has(id)) continue;
      if (href.includes('/shorts/')) rewriteShortsLinks(card);
      const title = (card.querySelector('#video-title, h3')?.textContent || link?.textContent || '').trim();
      if (!title) continue;
      const channel = card.querySelector('#channel-name, ytd-channel-name')?.textContent?.trim() || '';
      const snippet = card.querySelector('.metadata-snippet-text, #description-text')?.textContent?.trim() || '';
      const description = [channel, snippet].filter(Boolean).join(' — ');
      seen.add(id);
      items.push({ id, title, description, node: card });
    }
    return items;
  }

  function xPrimaryContainer() {
    const legacy = document.querySelector('[data-testid="primaryColumn"]');
    if (legacy) return legacy;
    const modern = document.querySelector('main:not(:has([data-testid="sidebarColumn"]))');
    return modern || document.querySelector('main');
  }

  function xSidebarContainer() {
    return document.querySelector('[data-testid="sidebarColumn"]') || document.querySelector('aside');
  }

  function xTopLevelArticles(rootNode = document) {
    const out = [];
    for (const article of rootNode.querySelectorAll('article[data-testid="tweet"], article')) {
      if (!article.parentElement?.closest('article')) out.push(article);
    }
    return out;
  }

  function xArticleTextAndAuthor(article) {
    const text = (article.querySelector('[data-testid="tweetText"]')?.textContent
      || article.querySelector('[lang]')?.textContent
      || article.textContent || '').trim();
    const user = (article.querySelector('[data-testid="User-Name"]')?.textContent
      || article.querySelector('a[href^="/"]:not([href*="/status/"]):not([href="/"])')?.textContent
      || '').trim();
    return { text, user };
  }

  function extractXSearchCandidates() {
    const items = [];
    const seen = new Set();
    for (const article of xTopLevelArticles(xPrimaryContainer() || document)) {
      if (article.getAttribute('data-focuslock-x-video') !== '1') continue;
      const links = [...article.querySelectorAll('a[href*="/status/"]')];
      let id = '';
      for (const a of links) {
        id = Restricted.xIdFromHref(a.getAttribute('href'), location.origin);
        if (id) break;
      }
      if (!id || seen.has(id)) continue;
      const { text, user } = xArticleTextAndAuthor(article);
      const title = text || (user ? `${user} video post` : `X video post ${id}`);
      seen.add(id);
      items.push({ id, title, description: user, node: article });
    }
    return items;
  }

  function applyAiItemsState(items) {
    for (const item of items) {
      if (state.searchAllowedIds.has(item.id)) {
        item.node.setAttribute('data-focuslock-ai-item', 'allowed');
      } else if (state.searchRejectedIds.has(item.id)) {
        item.node.setAttribute('data-focuslock-ai-item', 'rejected');
        const cell = item.node.closest('[data-testid="cellInnerDiv"], [data-href*="/status/"]');
        removeDomElement(cell || item.node);
      } else {
        item.node.setAttribute('data-focuslock-ai-item', 'pending');
      }
    }
  }

  function currentSearchCandidates(site) {
    return site === 'youtube' ? extractYoutubeSearchCandidates() : extractXSearchCandidates();
  }

  async function triggerNextAiBatch(force = false) {
    if (!state.active || !state.aiTracking || state.searchInFlight) return;
    const route = currentRoute();
    if (route.kind !== 'search') return;
    if (state.searchTotalChecked >= MAX_AI_REVIEWED) {
      applyAiItemsState(currentSearchCandidates(state.site));
      return;
    }
    const items = currentSearchCandidates(state.site);
    applyAiItemsState(items);
    const unreviewed = items.filter((item) => !state.searchReviewedIds.has(item.id));
    if (!unreviewed.length) return;
    if (!force && state.searchTotalChecked > 0 && !state.userScrolled) return;
    state.userScrolled = false;
    const remainingBudget = MAX_AI_REVIEWED - state.searchTotalChecked;
    const batch = unreviewed.slice(0, Math.min(AI_BATCH_SIZE, remainingBudget));
    if (!batch.length) return;

    const sessionKey = state.searchSessionKey;
    state.searchInFlight = true;
    const response = await sendReview(state.site, batch.map(({ id, title, description }) => ({ id, title, description })));
    state.searchInFlight = false;
    if (!state.active || state.searchSessionKey !== sessionKey) return;

    if (!response?.ok || !response.decisions || response.revision !== state.aiRevision) {
      state.searchError = response?.error || 'AI topic review is unavailable.';
      return;
    }
    state.searchError = '';
    for (const item of batch) {
      state.searchReviewedIds.add(item.id);
      state.searchTotalChecked += 1;
      const allowed = response.decisions[item.id] === true;
      if (allowed) state.searchAllowedIds.add(item.id);
      else state.searchRejectedIds.add(item.id);
      state.watchDecisions.set(`${state.aiRevision}:${state.site}:${item.id}`, allowed);
    }
    applyAiItemsState(currentSearchCandidates(state.site));
  }

  function resetSearchSession(url) {
    const key = `${state.aiRevision}:${url}`;
    if (state.searchSessionKey === key) return;
    state.searchSessionKey = key;
    state.searchInFlight = false;
    state.searchReviewedIds.clear();
    state.searchAllowedIds.clear();
    state.searchRejectedIds.clear();
    state.searchError = '';
    state.searchTotalChecked = 0;
    state.userScrolled = false;
  }

  function extractWatchCandidate(site, route) {
    if (site === 'youtube' && route.kind === 'watch') {
      const flexy = document.querySelector('ytd-watch-flexy');
      if (flexy && flexy.getAttribute('video-id') && flexy.getAttribute('video-id') !== route.id) {
        return null;
      }
      const heading = document.querySelector('ytd-watch-metadata h1, #title h1, .slim-video-metadata-header h2')?.textContent?.trim();
      const metaTitle = document.querySelector('meta[name="title"]')?.getAttribute('content')?.trim();
      const docTitle = document.title && document.title !== 'YouTube'
        ? document.title.replace(/\s*-\s*YouTube$/, '').trim() : '';
      const title = heading || metaTitle || docTitle;
      if (!title) return null;
      const channel = document.querySelector('ytd-watch-metadata #channel-name, ytd-channel-name')?.textContent?.trim() || '';
      const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute('content')?.trim() || '';
      return { id: route.id, title, description: [channel, metaDesc].filter(Boolean).join(' — ') };
    }
    if (site === 'x' && route.kind === 'status') {
      const focal = document.querySelector('article[data-focuslock-x-focal="1"]');
      if (!focal) return null;
      const { text, user } = xArticleTextAndAuthor(focal);
      const title = text || (user ? `${user} video post` : `X post ${route.id}`);
      return { id: route.id, title, description: user };
    }
    return null;
  }

  function removeRejectedWatchPlayer(site) {
    stopMedia();
    if (site === 'youtube') {
      removeMatching('#movie_player, ytd-player, .html5-video-player');
    } else if (site === 'x') {
      removeMatching('[data-testid="videoPlayer"], [data-testid="videoComponent"], video');
    }
  }

  /* ---- BlockTube-style YouTube channel filtering ---- */
  const YT_CHANNEL_CARD_SELECTOR = [
    'ytd-rich-item-renderer',
    'ytm-rich-item-renderer',
    'ytd-video-renderer',
    'ytd-grid-video-renderer',
    'ytm-video-with-context-renderer',
    'yt-lockup-view-model',
    'shorts-lockup-view-model',
    'ytd-shorts-lockup-view-model',
    'ytm-shorts-lockup-view-model',
    'ytd-reel-item-renderer',
    'ytm-reel-item-renderer',
    'ytd-reel-video-renderer',
    'ytd-compact-video-renderer',
    'ytm-compact-video-renderer',
    'ytd-compact-autoplay-renderer',
    'ytd-channel-renderer',
    'ytm-channel-renderer',
    'ytd-playlist-panel-video-renderer',
  ].join(', ');

  function cleanChannelText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  function mergeChannelIdentity(target, source) {
    if (!source) return target;
    if (source.channelId && !target.channelId) target.channelId = source.channelId;
    if (source.handle && !target.handle) target.handle = source.handle;
    if (source.slug && !target.slug) target.slug = source.slug;
    if (source.displayName && !target.displayName) target.displayName = source.displayName;
    return target;
  }

  function hasChannelIdentity(identity) {
    return Boolean(identity && (identity.handle || identity.channelId || identity.slug || identity.displayName));
  }

  function extractYoutubeChannelCandidate(containerEl) {
    if (!containerEl || !Restricted?.parseYoutubeChannelIdentity) return null;
    const identity = {};
    let anchors = [];
    try { anchors = [...containerEl.querySelectorAll('a[href]')]; } catch (_) { return null; }
    for (const a of anchors) {
      const href = a.getAttribute('href') || '';
      if (!href.includes('/@') && !href.includes('/channel/') && !href.includes('/c/') && !href.includes('/user/')) continue;
      const parsed = Restricted.parseYoutubeChannelIdentity(href, location.origin);
      if (!parsed) continue;
      mergeChannelIdentity(identity, parsed);
      if (identity.channelId && identity.handle) break;
    }
    for (const sel of ['#channel-name a', 'ytd-channel-name a', '#channel-name', 'ytd-channel-name', '.yt-name a', '.yt-name']) {
      let el = null;
      try { el = containerEl.querySelector(sel); } catch (_) { el = null; }
      const text = cleanChannelText(el?.textContent);
      if (text) {
        identity.displayName = text;
        if (text.startsWith('@')) {
          const parsed = Restricted.parseYoutubeChannelIdentity(text, location.origin);
          if (parsed) mergeChannelIdentity(identity, parsed);
        }
        break;
      }
    }
    return hasChannelIdentity(identity) ? identity : null;
  }

  function extractCurrentYoutubeChannel() {
    if (!Restricted) return null;
    const route = currentRoute();
    const identity = {};
    if (route.kind === 'channel') {
      mergeChannelIdentity(identity, {
        handle: route.handle, channelId: route.channelId, slug: route.slug,
      });
    }
    const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute('href') || '';
    if (canonical) {
      mergeChannelIdentity(identity, Restricted.parseYoutubeChannelIdentity(canonical, location.origin));
    }
    const scopes = route.kind === 'watch'
      ? ['ytd-watch-metadata ytd-channel-name', 'ytd-watch-metadata #channel-name', '#owner', 'ytd-channel-name']
      : route.kind === 'channel'
        ? ['ytd-c4-tabbed-header-renderer', 'ytd-channel-header-renderer', '#channel-header', '#page-header']
        : route.kind === 'shorts-video'
          ? ['ytd-reel-player-overlay-renderer', '#channel-name', 'ytd-shorts #channel-name']
          : [];
    for (const sel of scopes) {
      let el = null;
      try { el = document.querySelector(sel); } catch (_) { el = null; }
      if (!el) continue;
      mergeChannelIdentity(identity, extractYoutubeChannelCandidate(el));
      if (identity.displayName && (identity.handle || identity.channelId || identity.slug)) break;
    }
    if (!hasChannelIdentity(identity) && (route.kind === 'watch' || route.kind === 'shorts-video')) {
      for (const a of document.querySelectorAll('ytd-channel-name a[href], #owner a[href], a#avatar-link[href]')) {
        const parsed = Restricted.parseYoutubeChannelIdentity(a.getAttribute('href') || '', location.origin);
        if (!parsed) continue;
        mergeChannelIdentity(identity, parsed);
        mergeChannelIdentity(identity, { displayName: cleanChannelText(a.textContent) || undefined });
        break;
      }
    }
    return hasChannelIdentity(identity) ? identity : null;
  }

  function enabledYoutubeFilterRules() {
    if (!Restricted?.normalizeYoutubeChannels) return [];
    return Restricted.normalizeYoutubeChannels(state.youtubeFilter?.rules).filter((rule) => rule.enabled);
  }

  function findHidingYoutubeRule(rules, candidate, routeKind, surface) {
    if (!candidate || !Restricted?.matchesYoutubeChannel) return null;
    for (const rule of rules) {
      if (Restricted.matchesYoutubeChannel(rule, candidate)
          && Restricted.shouldHideChannel(rule, routeKind, surface)) {
        return rule;
      }
    }
    return null;
  }

  function youtubeCardWrapper(card) {
    return card.closest?.('ytd-rich-item-renderer, ytm-rich-item-renderer') || card;
  }

  function youtubeCardSurface(card, route) {
    if (route.kind === 'search') return 'search';
    if (route.kind === 'channel') return 'channel';
    if (route.kind === 'shorts-video') return 'shorts-feed';
    if (route.kind === 'watch') return 'watch-related';
    try {
      if (card.closest('ytd-reel-shelf-renderer, ytm-reel-shelf-renderer, grid-shelf-view-model, ytd-rich-shelf-renderer, ytd-shorts, ytm-shorts-lockup-view-model, shorts-lockup-view-model, ytd-shorts-lockup-view-model')) {
        return 'shorts-shelf';
      }
    } catch (_) { /* fall through to home */ }
    return 'home';
  }

  function applyYoutubeChannelCards(route, rules) {
    if (!rules?.length) return 0;
    let cards;
    try { cards = document.querySelectorAll(YT_CHANNEL_CARD_SELECTOR); } catch (_) { return 0; }
    let hidden = 0;
    for (const card of cards) {
      if (!card.isConnected) continue;
      const surface = youtubeCardSurface(card, route);
      const candidate = extractYoutubeChannelCandidate(card);
      const rule = findHidingYoutubeRule(rules, candidate, route.kind, surface);
      if (!rule) continue;
      const wrapper = youtubeCardWrapper(card);
      if (!wrapper?.isConnected) continue;
      try { wrapper.setAttribute('data-focuslock-yt-channel-hidden', '1'); } catch (_) { /* ignore */ }
      if (removeDomElement(wrapper)) hidden += 1;
    }
    return hidden;
  }

  function removeBlockedShortsPlayer() {
    stopMedia();
    removeMatching('ytd-shorts, #shorts-player, ytd-reel-video-renderer, ytm-shorts-lockup-view-model');
  }

  // Filter-only mode: YouTube is not otherwise restricted, so nothing here
  // may remove guides/chips/feeds wholesale — only cards/current playback
  // belonging to blocked channels.
  function applyYoutubeChannelPass(route) {
    const rules = enabledYoutubeFilterRules();
    if (!rules.length) return;

    if (route.kind === 'watch' || route.kind === 'shorts-video') {
      const current = extractCurrentYoutubeChannel();
      const surface = route.kind === 'shorts-video' ? 'shorts-feed' : 'watch-current';
      const rule = findHidingYoutubeRule(rules, current, route.kind, surface);
      if (rule) {
        if (route.kind === 'watch') removeRejectedWatchPlayer('youtube');
        else removeBlockedShortsPlayer();
        if (route.kind === 'shorts-video') return;
      }
    }

    if (route.kind === 'channel') {
      const page = extractCurrentYoutubeChannel();
      const rule = findHidingYoutubeRule(rules, page, route.kind, 'channel');
      if (rule) {
        stopMedia();
        removeMatching('ytd-browse, ytm-browse, ytd-channel-header-renderer, ytd-c4-tabbed-header-renderer, #channel-header');
        return;
      }
    }

    applyYoutubeChannelCards(route, rules);
    if (route.kind === 'shorts-video') stopStrayVideos('ytd-shorts');
  }

  function youtubeWatchPlayerNeedsResize() {
    const mp = document.querySelector('#movie_player');
    if (!mp) return false;
    const mpRect = mp.getBoundingClientRect();
    if (mpRect.width <= 0 || mpRect.height <= 0) return false;
    const video = mp.querySelector('video.html5-main-video, video');
    if (video) {
      const vRect = video.getBoundingClientRect();
      if (vRect.width <= 0 || vRect.height <= 0) return true;
      if (vRect.width > mpRect.width + 2 || vRect.height > mpRect.height + 2) return true;
      if (vRect.width < mpRect.width - 2 && vRect.height < mpRect.height - 2) return true;
      const leftGap = vRect.left - mpRect.left;
      const rightGap = mpRect.right - vRect.right;
      if (Math.abs(leftGap - rightGap) > 4) return true;
    }
    const chromeBottom = mp.querySelector('.ytp-chrome-bottom');
    if (chromeBottom) {
      const cbRect = chromeBottom.getBoundingClientRect();
      if (cbRect.width > 0 && Math.abs(cbRect.width - (mpRect.width - 24)) > 16) return true;
    }
    return false;
  }

  function dispatchYoutubeResizeIfNeeded(force = false) {
    if (!state.active || state.site !== 'youtube') return;
    if (currentRoute().kind !== 'watch') return;
    if (state.aiTracking && docEl()?.getAttribute('data-focuslock-video-gate') !== 'approved') return;
    if (!force && !youtubeWatchPlayerNeedsResize()) return;
    const now = Date.now();
    if (now - state.lastPlayerResizeAt < 120) return;
    state.lastPlayerResizeAt = now;
    try {
      window.dispatchEvent(new Event('resize'));
    } catch (_) { /* ignore */ }
  }

  function scheduleYoutubeWatchResize(force = false) {
    if (typeof requestAnimationFrame === 'function' && !state.playerResizeRaf) {
      state.playerResizeRaf = requestAnimationFrame(() => {
        state.playerResizeRaf = 0;
        dispatchYoutubeResizeIfNeeded(force);
      });
    }
    if (!state.playerResizeTimer) {
      state.playerResizeTimer = setTimeout(() => {
        state.playerResizeTimer = null;
        dispatchYoutubeResizeIfNeeded(false);
      }, 200);
    }
  }

  function observeYoutubeWatchPlayer() {
    if (typeof ResizeObserver === 'undefined') return;
    if (!state.playerResizeObserver) {
      state.playerResizeObserver = new ResizeObserver(() => {
        if (!state.active || state.site !== 'youtube') return;
        scheduleYoutubeWatchResize(false);
      });
    }
    for (const sel of ['#movie_player', '#player-full-bleed-container', 'ytd-watch-flexy #primary']) {
      const el = document.querySelector(sel);
      if (el && !state.playerObservedNodes.has(el)) {
        state.playerObservedNodes.add(el);
        state.playerResizeObserver.observe(el);
      }
    }
  }

  async function enforceWatchAiGate(site, route) {
    const key = `${state.aiRevision}:${site}:${route.id}`;
    if (state.watchDecisions.has(key)) {
      const allowed = state.watchDecisions.get(key) === true;
      setHtmlAttr('data-focuslock-video-gate', allowed ? 'approved' : 'rejected');
      if (allowed && site === 'youtube') scheduleYoutubeWatchResize(true);
      if (!allowed) removeRejectedWatchPlayer(site);
      return;
    }

    setHtmlAttr('data-focuslock-video-gate', 'pending');
    for (const v of document.querySelectorAll('video')) hookVideoGate(v);

    if (state.watchInFlightKey === key) return;
    const candidate = extractWatchCandidate(site, route);
    if (!candidate) return;

    state.watchInFlightKey = key;
    const response = await sendReview(site, [candidate]);
    state.watchInFlightKey = '';
    if (!state.active || !state.aiTracking) return;

    if (!response?.ok || !response.decisions || response.revision !== state.aiRevision) {
      setHtmlAttr('data-focuslock-video-gate', 'rejected');
      removeRejectedWatchPlayer(site);
      return;
    }
    const allowed = response.decisions[candidate.id] === true;
    state.watchDecisions.set(key, allowed);
    setHtmlAttr('data-focuslock-video-gate', allowed ? 'approved' : 'rejected');
    if (allowed && site === 'youtube') scheduleYoutubeWatchResize(true);
    if (!allowed) removeRejectedWatchPlayer(site);
  }

  function applyYoutubePass(route) {
    if (state.filterOnly) {
      applyYoutubeChannelPass(route);
      return;
    }
    if (route.kind === 'shorts-video' && route.watchUrl && location.href !== route.watchUrl) {
      stopMedia();
      if (state.redirectingTo !== route.watchUrl) {
        state.redirectingTo = route.watchUrl;
        location.replace(route.watchUrl);
      }
      return;
    }

    removeMatching([
      'ytd-mini-guide-renderer',
      'ytd-guide-renderer',
      '#guide',
      '#guide-button',
      'tp-yt-app-drawer',
      'ytm-pivot-bar-renderer',
      'ytd-notification-topbar-button-renderer',
      'ytd-topbar-menu-button-renderer:has(a[href*="/upload"])',
      'yt-button-view-model:has(a[href*="/upload"])',
      'ytd-shorts',
      'ytm-shorts-lockup-view-model',
      'ytd-reel-shelf-renderer',
      'ytm-reel-shelf-renderer',
      'grid-shelf-view-model',
      'ytd-rich-shelf-renderer',
      'ytd-horizontal-card-list-renderer',
      'ytd-feed-filter-chip-bar-renderer',
      '#chips-wrapper',
      'ytd-ad-slot-renderer',
      'ytd-promoted-sparkles-web-renderer',
      'ytd-search-pyv-renderer',
      'ytd-statement-banner-renderer',
      'ytd-brand-video-singleton-renderer',
      'yt-mealbar-promo-renderer',
      '#mouseover-overlay',
      'ytd-video-preview',
    ].join(', '));

    if (route.kind === 'home-or-feed' || route.kind === 'channel') {
      // Restricted mode has always treated channel pages like passive
      // feeds (browse removed below, plus the cosmetic CSS). Channel
      // filtering is moot once the browse surface is gone.
      removeMatching('ytd-browse, ytm-browse, ytd-rich-grid-renderer');
      stopMedia();
      return;
    }

    if (route.kind === 'watch') {
      // Capture the current channel before the removals below delete the
      // owner/channel-name subtree it is read from.
      const hardRule = Restricted?.shouldHideChannel
        ? findHidingYoutubeRule(enabledYoutubeFilterRules(), extractCurrentYoutubeChannel(), route.kind, 'watch-current')
        : null;
      const removed = removeMatching([
        '#secondary',
        '#secondary-inner',
        '#related',
        'ytd-watch-next-secondary-results-renderer',
        '#panels-full-bleed-container',
        '#squeezeback-constraining-container',
        '#panels',
        '#inline-panels',
        '#playlist',
        'ytd-playlist-panel-renderer',
        '#comments',
        'ytd-comments',
        'ytm-comment-section-renderer',
        '#chat',
        '#chat-container',
        'ytd-live-chat-frame',
        'ytd-merch-shelf-renderer',
        '#ticket-shelf',
        '#bottom-row',
        '#actions',
        '#description',
        'ytd-watch-metadata #owner',
        'ytd-watch-metadata #info-container',
        '.html5-endscreen',
        '.ytp-endscreen-content',
        '.ytp-ce-element',
        '.ytp-pause-overlay',
        '.ytp-suggestion-set',
      ].join(', '));
      const autonext = document.querySelector('.ytp-autonext-toggle-button[aria-checked="true"]');
      if (autonext) {
        try { autonext.click(); } catch (_) { /* ignore */ }
      }
      removeMatching('.ytp-autonext-toggle-button');
      if (hardRule) {
        // Hard channel rule: block playback of this video outright, ahead
        // of any AI topic gate (which must not resurrect the player).
        setHtmlAttr('data-focuslock-video-gate', 'rejected');
        removeRejectedWatchPlayer('youtube');
        return;
      }
      stopStrayVideos('#movie_player, ytd-player');
      observeYoutubeWatchPlayer();
      scheduleYoutubeWatchResize(removed > 0);
      if (state.aiTracking) void enforceWatchAiGate('youtube', route);
      else setHtmlAttr('data-focuslock-video-gate', 'approved');
      return;
    }

    if (route.kind === 'search') {
      setHtmlAttr('data-focuslock-video-gate', null);
      stopMedia();
      removeMatching([
        'ytd-shelf-renderer',
        'ytd-channel-renderer',
        'ytd-playlist-renderer',
        'ytd-radio-renderer',
        'ytd-movie-renderer',
        'ytd-clarification-renderer',
        'ytd-info-panel-container-renderer',
        'ytd-secondary-search-container-renderer',
      ].join(', '));
      for (const lockup of document.querySelectorAll('yt-lockup-view-model')) {
        if (!isYoutubeVideoLockup(lockup)) removeDomElement(lockup);
      }
      for (const card of document.querySelectorAll('ytd-video-renderer, ytm-video-with-context-renderer, yt-lockup-view-model')) {
        rewriteShortsLinks(card);
      }
      // Channel filter on top of restricted search: hard rules hide even
      // in search; scroll-only rules intentionally allow search results.
      // Runs before the AI batch so blocked cards never become candidates.
      applyYoutubeChannelCards(route, enabledYoutubeFilterRules());
      if (state.aiTracking) {
        resetSearchSession(location.href);
        void triggerNextAiBatch(state.searchTotalChecked === 0);
      }
    }
  }

  function isPromotedXArticle(article) {
    if (!article) return false;
    if (article.querySelector('[data-testid="placementTracking"]')) return true;
    for (const span of article.querySelectorAll('span')) {
      if (span.textContent?.trim() === 'Ad' && !span.closest('[data-testid="tweetText"]')) return true;
    }
    return false;
  }

  function hasXVideo(article) {
    return Boolean(article?.querySelector('video, [data-testid="videoPlayer"], [data-testid="videoComponent"], [data-testid="playButton"], [data-icon="icon-player-play"]'));
  }

  function topLevelXArticle(cell) {
    const articles = cell.querySelectorAll('article[data-testid="tweet"], article');
    for (const article of articles) {
      if (!article.parentElement?.closest('article')) return article;
    }
    return null;
  }

  function cleanXHeader() {
    for (const navRoot of document.querySelectorAll('header[role="banner"], [data-app-frame-nav]')) {
      const keepLinks = new Set(
        navRoot.querySelectorAll('a[href="/explore"], a[data-testid="AppTabBar_Explore_Link"], a[href="/search"], h1 a, a[aria-label="X"]'),
      );
      for (const item of [...navRoot.querySelectorAll('nav a, nav button, a[href], button, a[data-testid="SideNav_NewTweet_Button"], [data-testid="SideNav_AccountSwitcher_Button"]')]) {
        if (!keepLinks.has(item) && ![...keepLinks].some((keep) => item.contains(keep))) {
          removeDomElement(item);
        }
      }
      removeMatching('a[href="/i/grok"], button[aria-label*="Grok" i]', navRoot);
    }
  }

  function cleanXSidebar(keepSearch) {
    const sidebar = xSidebarContainer();
    if (!sidebar) return;
    const searchForm = keepSearch ? sidebar.querySelector('form[role="search"]') : null;
    if (!searchForm) {
      removeDomElement(sidebar);
      return;
    }
    let branch = searchForm;
    while (branch && branch.parentElement) {
      const parent = branch.parentElement;
      for (const sibling of [...parent.children]) {
        if (sibling !== branch && !sibling.contains(searchForm)) {
          removeDomElement(sibling);
        }
      }
      if (parent === sidebar) break;
      branch = parent;
    }
  }

  function preserveVirtualCellOrder(cell) {
    const transform = cell.style?.transform || '';
    const match = transform.match(/translateY\(\s*(-?\d+(?:\.\d+)?)px\s*\)/i);
    if (!match) return;
    const order = String(Math.max(0, Math.round(Number(match[1]))));
    if (cell.style.order !== order) cell.style.order = order;
  }

  function applyXPass(route) {
    if (route.kind === 'auth') {
      setHtmlAttr('data-focuslock-video-gate', null);
      return;
    }

    removeMatching([
      '[data-testid="DMDrawer"]',
      '[data-testid="GrokDrawer"]',
      '[data-testid="BottomBar"]',
      '[data-bottom-bar]',
      '[data-testid="inline_reply_offscreen"]',
      '[data-testid="placementTracking"]',
      '[data-testid="inlinePrompt"]',
      '[data-testid="trend"]',
      '[data-testid="UserCell"]',
      'aside[aria-label*="Subscribe" i]',
      'nav[aria-label="Footer"]',
      '[aria-label="Timeline: Trending now"]',
      '[aria-label="Who to follow"]',
    ].join(', '));
    cleanXHeader();

    const primary = xPrimaryContainer();

    if (route.kind === 'home-or-feed') {
      setHtmlAttr('data-focuslock-video-gate', null);
      const primaryHasSearch = Boolean(primary?.querySelector('form[role="search"]'));
      if (primary) {
        removeMatching('[aria-label^="Timeline:"], [role="tablist"], [data-href*="/status/"]', primary);
        if (!primaryHasSearch) {
          removeMatching('[data-testid="cellInnerDiv"]', primary);
          for (const article of xTopLevelArticles(primary)) removeDomElement(article);
          for (const composeLink of primary.querySelectorAll('a[href="/compose/post"]')) removeDomElement(composeLink);
        }
        for (const textarea of primary.querySelectorAll('[data-testid="tweetTextarea_0"]')) {
          const box = textarea.closest('[data-testid="cellInnerDiv"]') || textarea.closest('div[aria-label]') || textarea.parentElement;
          removeDomElement(box || textarea);
        }
      }
      cleanXSidebar(!primaryHasSearch);
      stopMedia();
      return;
    }

    cleanXSidebar(false);

    if (route.kind === 'search') {
      setHtmlAttr('data-focuslock-video-gate', null);
      removeMatching('[role="tablist"] a[href*="f=user"], [role="tablist"] a[href*="f=list"]', primary || document);
      const searchRoot = primary || document;
      const handledRows = new Set();
      for (const cell of [...searchRoot.querySelectorAll('[data-testid="cellInnerDiv"]')]) {
        handledRows.add(cell);
        const article = topLevelXArticle(cell);
        if (!article) {
          if (cell.querySelector('[data-testid="UserCell"], [data-testid="trend"], [data-testid="inlinePrompt"], [data-testid="placementTracking"]')) {
            removeDomElement(cell);
          } else {
            preserveVirtualCellOrder(cell);
          }
          continue;
        }
        if (isPromotedXArticle(article) || !hasXVideo(article)) {
          removeDomElement(cell);
          continue;
        }
        preserveVirtualCellOrder(cell);
        article.setAttribute('data-focuslock-x-video', '1');
      }
      for (const article of xTopLevelArticles(searchRoot)) {
        const wrapper = article.closest('[data-testid="cellInnerDiv"], [data-href*="/status/"]');
        if (wrapper && handledRows.has(wrapper)) continue;
        if (isPromotedXArticle(article) || !hasXVideo(article)) {
          removeDomElement(wrapper || article);
          continue;
        }
        article.setAttribute('data-focuslock-x-video', '1');
      }
      stopStrayVideos('article[data-focuslock-x-video="1"]');
      if (state.aiTracking) {
        resetSearchSession(location.href);
        void triggerNextAiBatch(state.searchTotalChecked === 0);
      }
      return;
    }

    if (route.kind === 'status') {
      const statusRoot = primary || document;
      const legacyCells = [...statusRoot.querySelectorAll('[data-testid="cellInnerDiv"]')];
      const topArticles = xTopLevelArticles(statusRoot);
      let focalArticle = null;
      for (const article of topArticles) {
        const links = [...article.querySelectorAll('a[href*="/status/"]')];
        const isFocal = links.some((a) => Restricted.xIdFromHref(a.getAttribute('href'), location.origin) === route.id
          && (Boolean(a.querySelector('time')) || article.getAttribute('role') !== 'none'));
        if (isFocal) { focalArticle = article; break; }
      }
      if (!focalArticle) {
        for (const article of topArticles) {
          if (article.getAttribute('tabindex') === '-1') { focalArticle = article; break; }
        }
      }
      if (!focalArticle) {
        const matching = topArticles.filter((article) => [...article.querySelectorAll('a[href*="/status/"]')]
          .some((a) => Restricted.xIdFromHref(a.getAttribute('href'), location.origin) === route.id));
        if (matching.length === 1) focalArticle = matching[0];
      }
      if (focalArticle) {
        const focalCell = focalArticle.closest('[data-testid="cellInnerDiv"], [data-href*="/status/"]') || focalArticle;
        focalArticle.setAttribute('data-focuslock-x-focal', '1');
        focalCell.setAttribute('data-focuslock-x-focal-cell', '1');
        preserveVirtualCellOrder(focalCell);
        for (const cell of legacyCells) {
          if (cell !== focalCell) removeDomElement(cell);
        }
        for (const article of topArticles) {
          if (article === focalArticle) continue;
          const wrapper = article.closest('[data-testid="cellInnerDiv"], [data-href*="/status/"]') || article;
          if (!wrapper.contains(focalArticle) && !focalArticle.contains(wrapper)) {
            removeDomElement(wrapper);
          }
        }
        stopStrayVideos('article[data-focuslock-x-focal="1"]');
        if (state.aiTracking) void enforceWatchAiGate('x', route);
        else setHtmlAttr('data-focuslock-video-gate', 'approved');
      }
    }
  }

  function applyPass() {
    if (!state.active || state.applying) return;
    state.applying = true;
    try {
      const route = currentRoute();
      if (!route.site || route.site !== state.site) {
        deactivate();
        return;
      }
      if (state.restrictedMode) {
        setHtmlAttr('data-focuslock-restricted', state.site);
        setHtmlAttr('data-focuslock-yt-filter', null);
      } else {
        // Filter-only: never set the restricted attribute — its CSS would
        // hide the whole YouTube surface (guide, browse grids, ...).
        setHtmlAttr('data-focuslock-restricted', null);
        setHtmlAttr('data-focuslock-yt-filter', 'on');
      }
      setHtmlAttr('data-focuslock-route', route.kind);
      setHtmlAttr('data-focuslock-ai', state.aiTracking ? 'on' : 'off');
      if (state.site === 'youtube') applyYoutubePass(route);
      else if (state.site === 'x') applyXPass(route);
    } finally {
      state.applying = false;
    }
  }

  function handleUrlTransition() {
    if (location.href === state.lastUrl) return;
    state.lastUrl = location.href;
    state.redirectingTo = '';
    if (state.active) {
      applyPass();
      state.onRouteChange?.();
    }
  }

  function onScrollEvent() {
    if (!state.active || !state.aiTracking) return;
    state.userScrolled = true;
    const doc = document.documentElement;
    if (!doc) return;
    if (window.scrollY + window.innerHeight >= doc.scrollHeight - 360) {
      void triggerNextAiBatch(false);
    }
  }

  function startObservers() {
    if (!state.observer && typeof MutationObserver !== 'undefined') {
      let scheduled = false;
      state.observer = new MutationObserver((mutations) => {
        if (!state.active || state.applying) return;
        const hasAdditions = mutations.some((m) => m.addedNodes && m.addedNodes.length > 0);
        handleUrlTransition();
        if (!hasAdditions || scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (state.active) applyPass();
        });
      });
      state.observer.observe(docEl() || document, { childList: true, subtree: true });
    }
    if (!state.attrObserver && typeof MutationObserver !== 'undefined' && docEl()) {
      let attrScheduled = false;
      const attrsMatchExpected = () => {
        const el = docEl();
        if (!el) return true;
        const expectedRestricted = state.restrictedMode ? state.site : null;
        if ((el.getAttribute('data-focuslock-restricted') || null) !== expectedRestricted) return false;
        if ((el.getAttribute('data-focuslock-yt-filter') || null) !== (state.restrictedMode ? null : 'on')) return false;
        if ((el.getAttribute('data-focuslock-ai') || null) !== (state.aiTracking ? 'on' : 'off')) return false;
        const route = currentRoute();
        return !route.kind || el.getAttribute('data-focuslock-route') === route.kind;
      };
      state.attrObserver = new MutationObserver(() => {
        if (!state.active || state.applying || attrScheduled || attrsMatchExpected()) return;
        attrScheduled = true;
        queueMicrotask(() => {
          attrScheduled = false;
          if (state.active && !attrsMatchExpected()) applyPass();
        });
      });
      state.attrObserver.observe(docEl(), {
        attributes: true,
        attributeFilter: ['data-focuslock-restricted', 'data-focuslock-yt-filter', 'data-focuslock-route', 'data-focuslock-ai', 'data-focuslock-video-gate'],
      });
    }
    if (!state.urlPollTimer) {
      state.urlPollTimer = setInterval(handleUrlTransition, 250);
      window.addEventListener('focuslock:locationchange', handleUrlTransition);
      window.addEventListener('scroll', onScrollEvent, { passive: true });
      window.addEventListener('wheel', onScrollEvent, { passive: true });
      window.addEventListener('touchmove', onScrollEvent, { passive: true });
    }
  }

  function stopObservers() {
    state.observer?.disconnect();
    state.observer = null;
    state.attrObserver?.disconnect();
    state.attrObserver = null;
    state.playerResizeObserver?.disconnect();
    state.playerResizeObserver = null;
    state.playerObservedNodes = new WeakSet();
    if (state.playerResizeRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(state.playerResizeRaf);
      state.playerResizeRaf = 0;
    }
    if (state.playerResizeTimer) {
      clearTimeout(state.playerResizeTimer);
      state.playerResizeTimer = null;
    }
    if (state.urlPollTimer) {
      clearInterval(state.urlPollTimer);
      state.urlPollTimer = null;
    }
    window.removeEventListener('focuslock:locationchange', handleUrlTransition);
    window.removeEventListener('scroll', onScrollEvent);
    window.removeEventListener('wheel', onScrollEvent);
    window.removeEventListener('touchmove', onScrollEvent);
  }

  function activate({ site, aiTracking, aiRevision, aiError, onRouteChange, filterOnly, youtubeFilter }) {
    const nextAi = Boolean(aiTracking);
    const nextRev = aiRevision || '';
    const nextErr = aiError || '';
    const nextFilterOnly = Boolean(filterOnly);
    const nextRules = Restricted?.normalizeYoutubeChannels?.(youtubeFilter?.rules) || [];
    const nextFilterRev = youtubeFilter?.revision
      || Restricted?.youtubeFilterRevision?.(nextRules) || '';
    const urlChanged = state.lastUrl !== location.href;
    const aiChanged = state.aiTracking !== nextAi || state.aiRevision !== nextRev;
    const filterChanged = state.youtubeFilter.revision !== nextFilterRev
      || JSON.stringify(state.youtubeFilter.rules) !== JSON.stringify(nextRules);
    const siteChanged = !state.active || state.site !== site
      || state.filterOnly !== nextFilterOnly || state.restrictedMode === nextFilterOnly;
    state.active = true;
    state.site = site;
    state.filterOnly = nextFilterOnly;
    state.restrictedMode = !nextFilterOnly;
    state.youtubeFilter = { rules: nextRules, revision: nextFilterRev };
    state.aiTracking = nextAi;
    state.aiRevision = nextRev;
    state.aiError = nextErr;
    state.lastUrl = location.href;
    state.redirectingTo = '';
    if (onRouteChange) state.onRouteChange = onRouteChange;
    if (aiChanged) {
      state.searchSessionKey = '';
      state.watchDecisions.clear();
    }
    const rootEl = docEl();
    const attrsMissing = !rootEl
      || (state.restrictedMode ? rootEl.getAttribute('data-focuslock-restricted') !== site : rootEl.getAttribute('data-focuslock-yt-filter') !== 'on')
      || !rootEl.getAttribute('data-focuslock-route');
    startObservers();
    if (siteChanged || aiChanged || urlChanged || filterChanged || attrsMissing) applyPass();
  }

  function deactivate() {
    state.active = false;
    state.site = '';
    state.restrictedMode = false;
    state.filterOnly = false;
    state.redirectingTo = '';
    state.youtubeFilter = { rules: [], revision: '' };
    state.aiTracking = false;
    state.aiRevision = '';
    state.aiError = '';
    stopObservers();
    setHtmlAttr('data-focuslock-restricted', null);
    setHtmlAttr('data-focuslock-yt-filter', null);
    setHtmlAttr('data-focuslock-route', null);
    setHtmlAttr('data-focuslock-ai', null);
    setHtmlAttr('data-focuslock-video-gate', null);
    for (const node of document.querySelectorAll('[data-focuslock-hidden]')) node.removeAttribute('data-focuslock-hidden');
    for (const node of document.querySelectorAll('[data-focuslock-yt-channel-hidden]')) node.removeAttribute('data-focuslock-yt-channel-hidden');
    for (const node of document.querySelectorAll('[data-focuslock-ai-item]')) node.removeAttribute('data-focuslock-ai-item');
    for (const node of document.querySelectorAll('[data-focuslock-x-video]')) node.removeAttribute('data-focuslock-x-video');
    for (const node of document.querySelectorAll('[data-focuslock-x-focal]')) node.removeAttribute('data-focuslock-x-focal');
    for (const node of document.querySelectorAll('[data-focuslock-x-focal-cell]')) node.removeAttribute('data-focuslock-x-focal-cell');
  }

  root.FocusLockSiteRestrictor = {
    activate,
    deactivate,
    stopMedia,
    hadDomRemovals: () => state.removedCount > 0,
    extractYoutubeSearchCandidates,
    extractXSearchCandidates,
    getCurrentYoutubeChannel: extractCurrentYoutubeChannel,
    extractYoutubeChannelCandidate,
  };
})(typeof self !== 'undefined' ? self : globalThis);
