/* In-page DOM, route, and optional AI-topic enforcement for YouTube & X.
   Runs in Chrome's isolated content-script world alongside restricted.css. */
(function (root) {
  'use strict';

  const Restricted = root.FocusLockRestricted;
  const MAX_AI_REVIEWED = 12;
  const AI_BATCH_SIZE = 4;

  const state = {
    pendingTimer: null,
    active: false,
    site: '',
    aiTracking: false,
    aiRevision: '',
    aiError: '',
    lastUrl: '',
    observer: null,
    intersectionObserver: null,
    urlPollTimer: null,
    videoGuardHooked: new WeakSet(),
    searchSessionKey: '',
    searchInFlight: false,
    searchReviewedIds: new Set(),
    searchAllowedIds: new Set(),
    searchRejectedIds: new Set(),
    searchError: '',
    searchTotalChecked: 0,
    userScrolled: false,
    watchReviewedKey: '',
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

  function beginPending(url) {
    const route = Restricted?.routeForUrl?.(url);
    if (!route || !route.site || route.kind === 'auth') return;
    const el = docEl();
    if (!el) return;
    el.setAttribute('data-focuslock-pending', '1');
    clearTimeout(state.pendingTimer);
    state.pendingTimer = setTimeout(() => endPending(), 1500);
  }

  function endPending() {
    clearTimeout(state.pendingTimer);
    state.pendingTimer = null;
    docEl()?.removeAttribute('data-focuslock-pending');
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

  function clearChildren(selector) {
    for (const node of document.querySelectorAll(selector)) {
      if (node.firstChild) node.replaceChildren();
    }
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

  function removeElement(id) {
    document.getElementById(id)?.remove();
  }

  function cleanSearchInput(query) {
    return String(query || '').trim().slice(0, 300);
  }

  function submitRestrictedSearch(site, rawQuery) {
    const q = cleanSearchInput(rawQuery);
    if (!q) return;
    if (site === 'youtube') {
      const ytId = Restricted.youtubeIdFromHref(q);
      if (ytId) {
        location.assign(`${location.origin}/watch?v=${ytId}`);
        return;
      }
      location.assign(`${location.origin}/results?search_query=${encodeURIComponent(q)}`);
      return;
    }
    if (site === 'x') {
      const xId = Restricted.xIdFromHref(q);
      if (xId) {
        location.assign(`${location.origin}/i/status/${xId}`);
        return;
      }
      const hasVideoFilter = /\b(filter|has):videos\b/i.test(q);
      const effective = hasVideoFilter ? q : `${q} filter:videos`;
      location.assign(`${location.origin}/search?q=${encodeURIComponent(effective)}&src=typed_query`);
    }
  }

  function buildSearchForm(site, initialValue, placeholder) {
    const form = document.createElement('form');
    form.className = 'focuslock-search-form';
    const input = document.createElement('input');
    input.className = 'focuslock-search-input';
    input.type = 'search';
    input.maxLength = 300;
    input.autocomplete = 'off';
    input.placeholder = placeholder;
    input.setAttribute('aria-label', placeholder);
    input.value = initialValue || '';
    const button = document.createElement('button');
    button.className = 'focuslock-button';
    button.type = 'submit';
    button.textContent = 'Search';
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submitRestrictedSearch(site, input.value);
    });
    form.append(input, button);
    return { form, input };
  }

  function ensureHomePanel(site) {
    if (!document.body) return;
    let panel = document.getElementById('focuslock-restricted-panel');
    const needsSite = site === 'youtube' ? 'youtube' : 'x';
    if (panel && panel.dataset.site === needsSite) return;
    panel?.remove();
    panel = document.createElement('section');
    panel.id = 'focuslock-restricted-panel';
    panel.dataset.site = needsSite;
    const inner = document.createElement('div');
    inner.className = 'focuslock-bar-inner';
    const eyebrow = document.createElement('div');
    eyebrow.className = 'focuslock-eyebrow';
    eyebrow.textContent = `FocusLock · Restricted ${site === 'youtube' ? 'YouTube' : 'X'}`;
    const title = document.createElement('h2');
    title.className = 'focuslock-title';
    title.textContent = 'Search or open a video link';
    const copy = document.createElement('p');
    copy.className = 'focuslock-copy';
    copy.textContent = site === 'youtube'
      ? 'Homepage, feeds, Shorts, comments, and recommendations are disabled while YouTube is blocked in FocusLock.'
      : 'Home timeline, trends, replies, and sidebar feeds are disabled while X is blocked in FocusLock.';
    const { form } = buildSearchForm(
      site,
      '',
      site === 'youtube' ? 'Search YouTube or paste a video URL' : 'Search X videos or paste a post URL',
    );
    inner.append(eyebrow, title, copy, form);
    panel.append(inner);
    document.body.prepend(panel);
  }

  function ensureXBar(route) {
    if (!document.body || route.kind === 'auth') {
      removeElement('focuslock-x-bar');
      return;
    }
    let bar = document.getElementById('focuslock-x-bar');
    const queryValue = route.kind === 'search' ? route.query.replace(/\s*\bfilter:videos\b/gi, '').trim() : '';
    if (!bar) {
      bar = document.createElement('header');
      bar.id = 'focuslock-x-bar';
      const inner = document.createElement('div');
      inner.className = 'focuslock-bar-inner';
      const top = document.createElement('div');
      top.style.display = 'flex';
      top.style.justifyContent = 'space-between';
      top.style.alignItems = 'center';
      top.style.gap = '10px';
      const eyebrow = document.createElement('span');
      eyebrow.className = 'focuslock-eyebrow';
      eyebrow.id = 'focuslock-x-badge';
      top.append(eyebrow);
      const { form, input } = buildSearchForm('x', queryValue, 'Search X videos or paste a post URL');
      input.id = 'focuslock-x-search-input';
      inner.append(top, form);
      bar.append(inner);
      document.body.prepend(bar);
    }
    const badge = document.getElementById('focuslock-x-badge');
    const badgeText = state.aiTracking
      ? 'FocusLock · X Search & Video + AI Topic Filter'
      : 'FocusLock · X Search & Video Only';
    if (badge && badge.textContent !== badgeText) {
      badge.textContent = badgeText;
    }
    const input = document.getElementById('focuslock-x-search-input');
    if (input && document.activeElement !== input && route.kind === 'search' && !input.dataset.dirty) {
      input.value = queryValue;
    }
  }

  function ensureAiBar(mountParent, beforeNode) {
    if (!mountParent) return null;
    let bar = document.getElementById('focuslock-ai-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'focuslock-ai-bar';
      bar.setAttribute('role', 'status');
      bar.setAttribute('aria-live', 'polite');
      const text = document.createElement('span');
      text.id = 'focuslock-ai-bar-text';
      const btn = document.createElement('button');
      btn.id = 'focuslock-ai-more';
      btn.type = 'button';
      btn.className = 'focuslock-button secondary';
      btn.textContent = 'Check 4 more';
      btn.hidden = true;
      btn.addEventListener('click', () => void triggerNextAiBatch(true));
      bar.append(text, btn);
      if (beforeNode && beforeNode.parentElement === mountParent) {
        mountParent.insertBefore(bar, beforeNode);
      } else {
        mountParent.prepend(bar);
      }
    }
    return bar;
  }

  function updateAiBar(text, { error = false, showMore = false, busy = false } = {}) {
    const label = document.getElementById('focuslock-ai-bar-text');
    const btn = document.getElementById('focuslock-ai-more');
    const nextClass = error ? 'focuslock-error' : '';
    if (label) {
      if (label.textContent !== text) label.textContent = text;
      if (label.className !== nextClass) label.className = nextClass;
    }
    if (btn) {
      if (btn.hidden !== !showMore) btn.hidden = !showMore;
      if (btn.disabled !== busy) btn.disabled = busy;
    }
  }

  function ensurePlayerGate(mountParent, beforeNode) {
    if (!mountParent) return null;
    let gate = document.getElementById('focuslock-ai-player-gate');
    if (!gate) {
      gate = document.createElement('section');
      gate.id = 'focuslock-ai-player-gate';
      gate.setAttribute('role', 'status');
      gate.setAttribute('aria-live', 'polite');
      const eyebrow = document.createElement('div');
      eyebrow.className = 'focuslock-eyebrow';
      eyebrow.textContent = 'FocusLock · AI topic tracking';
      const msg = document.createElement('p');
      msg.className = 'focuslock-copy';
      msg.id = 'focuslock-ai-player-msg';
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'focuslock-button secondary';
      action.textContent = 'Back to search';
      action.addEventListener('click', () => {
        if (state.site === 'youtube') location.assign(`${location.origin}/`);
        else location.assign(`${location.origin}/home`);
      });
      gate.append(eyebrow, msg, action);
      if (beforeNode && beforeNode.parentElement === mountParent) {
        mountParent.insertBefore(gate, beforeNode);
      } else {
        mountParent.prepend(gate);
      }
    }
    return gate;
  }

  function setPlayerGateMessage(message, error = false) {
    const msg = document.getElementById('focuslock-ai-player-msg');
    const nextClass = error ? 'focuslock-copy focuslock-error' : 'focuslock-copy';
    if (msg) {
      if (msg.textContent !== message) msg.textContent = message;
      if (msg.className !== nextClass) msg.className = nextClass;
    }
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

  function extractYoutubeSearchCandidates() {
    const items = [];
    const seen = new Set();
    for (const card of document.querySelectorAll('ytd-video-renderer, ytm-video-with-context-renderer')) {
      const link = card.querySelector('a#video-title, a[href*="/watch?v="], a[href*="/shorts/"]');
      const href = link?.getAttribute('href') || '';
      const id = Restricted.youtubeIdFromHref(href, location.origin);
      if (!id || seen.has(id)) continue;
      // Rewrite Shorts result links to standard watch URLs so Shorts never open in swipe feed.
      if (href.includes('/shorts/')) {
        for (const a of card.querySelectorAll('a[href*="/shorts/"]')) {
          const sid = Restricted.youtubeIdFromHref(a.getAttribute('href'), location.origin);
          if (sid) a.setAttribute('href', `/watch?v=${sid}`);
        }
      }
      const title = (card.querySelector('#video-title')?.textContent || link?.textContent || '').trim();
      if (!title) continue;
      const channel = card.querySelector('#channel-name, ytd-channel-name')?.textContent?.trim() || '';
      const snippet = card.querySelector('.metadata-snippet-text, #description-text')?.textContent?.trim() || '';
      const description = [channel, snippet].filter(Boolean).join(' — ');
      seen.add(id);
      items.push({ id, title, description, node: card });
    }
    return items;
  }

  function extractXSearchCandidates() {
    const items = [];
    const seen = new Set();
    for (const article of document.querySelectorAll('article[data-testid="tweet"]')) {
      if (article.getAttribute('data-focuslock-x-video') !== '1') continue;
      const links = [...article.querySelectorAll('a[href*="/status/"]')];
      let id = '';
      for (const a of links) {
        id = Restricted.xIdFromHref(a.getAttribute('href'), location.origin);
        if (id) break;
      }
      if (!id || seen.has(id)) continue;
      const text = article.querySelector('[data-testid="tweetText"]')?.textContent?.trim() || '';
      const user = article.querySelector('[data-testid="User-Name"]')?.textContent?.trim() || '';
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
        item.node.closest('[data-testid="cellInnerDiv"]')?.setAttribute('data-focuslock-hidden', '1');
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
      const items = currentSearchCandidates(state.site);
      updateAiBar(
        `AI topic tracking: ${state.searchAllowedIds.size} of ${state.searchTotalChecked} checked videos matched your topics (limit ${MAX_AI_REVIEWED}).`,
        { showMore: false },
      );
      applyAiItemsState(items);
      return;
    }
    const items = currentSearchCandidates(state.site);
    applyAiItemsState(items);
    const unreviewed = items.filter((item) => !state.searchReviewedIds.has(item.id));
    if (!unreviewed.length) {
      if (state.searchTotalChecked > 0) {
        updateAiBar(
          `AI topic tracking: ${state.searchAllowedIds.size} of ${state.searchTotalChecked} checked videos matched your topics.`,
          { showMore: false },
        );
      }
      return;
    }
    if (!force && state.searchTotalChecked > 0 && !state.userScrolled) return;
    state.userScrolled = false;
    const remainingBudget = MAX_AI_REVIEWED - state.searchTotalChecked;
    const batch = unreviewed.slice(0, Math.min(AI_BATCH_SIZE, remainingBudget));
    if (!batch.length) return;

    const sessionKey = state.searchSessionKey;
    state.searchInFlight = true;
    updateAiBar(`AI topic tracking: checking ${batch.length} video${batch.length === 1 ? '' : 's'} against your topics…`, { busy: true });
    const response = await sendReview(state.site, batch.map(({ id, title, description }) => ({ id, title, description })));
    state.searchInFlight = false;
    if (!state.active || state.searchSessionKey !== sessionKey) return;

    if (!response?.ok || !response.decisions || response.revision !== state.aiRevision) {
      state.searchError = response?.error || 'AI topic review is unavailable.';
      updateAiBar(`${state.searchError} Unchecked videos stay hidden.`, { error: true, showMore: true });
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
    const latestItems = currentSearchCandidates(state.site);
    applyAiItemsState(latestItems);
    const moreRemaining = latestItems.some((item) => !state.searchReviewedIds.has(item.id)) && state.searchTotalChecked < MAX_AI_REVIEWED;
    updateAiBar(
      `AI topic tracking: ${state.searchAllowedIds.size} of ${state.searchTotalChecked} checked videos matched your topics.${moreRemaining ? ' Scroll or click for 4 more.' : ''}`,
      { showMore: moreRemaining },
    );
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
      const text = focal.querySelector('[data-testid="tweetText"]')?.textContent?.trim() || '';
      const user = focal.querySelector('[data-testid="User-Name"]')?.textContent?.trim() || '';
      const title = text || (user ? `${user} video post` : `X post ${route.id}`);
      return { id: route.id, title, description: user };
    }
    return null;
  }

  async function enforceWatchAiGate(site, route) {
    const key = `${state.aiRevision}:${site}:${route.id}`;
    if (state.watchDecisions.has(key)) {
      const allowed = state.watchDecisions.get(key) === true;
      setHtmlAttr('data-focuslock-video-gate', allowed ? 'approved' : 'rejected');
      if (allowed) {
        removeElement('focuslock-ai-player-gate');
      } else {
        const mount = site === 'youtube'
          ? (document.querySelector('ytd-watch-flexy #primary') || document.body)
          : (document.querySelector('[data-testid="primaryColumn"]') || document.body);
        ensurePlayerGate(mount, mount?.firstChild || null);
        setPlayerGateMessage('Blocked by AI topic tracking: this video does not match your allowed topics.', true);
        stopMedia();
      }
      return;
    }

    setHtmlAttr('data-focuslock-video-gate', 'pending');
    for (const v of document.querySelectorAll('video')) hookVideoGate(v);
    const mount = site === 'youtube'
      ? (document.querySelector('ytd-watch-flexy #primary') || document.body)
      : (document.querySelector('[data-testid="primaryColumn"]') || document.body);
    ensurePlayerGate(mount, mount?.firstChild || null);
    setPlayerGateMessage('Checking this video against your FocusLock topics…');

    if (state.watchInFlightKey === key) return;
    const candidate = extractWatchCandidate(site, route);
    if (!candidate) return;

    state.watchInFlightKey = key;
    const response = await sendReview(site, [candidate]);
    state.watchInFlightKey = '';
    if (!state.active || !state.aiTracking) return;

    if (!response?.ok || !response.decisions || response.revision !== state.aiRevision) {
      setHtmlAttr('data-focuslock-video-gate', 'rejected');
      setPlayerGateMessage(response?.error || 'AI topic check is unavailable. Playback stays blocked.', true);
      stopMedia();
      return;
    }
    const allowed = response.decisions[candidate.id] === true;
    state.watchDecisions.set(key, allowed);
    setHtmlAttr('data-focuslock-video-gate', allowed ? 'approved' : 'rejected');
    if (allowed) {
      removeElement('focuslock-ai-player-gate');
    } else {
      setPlayerGateMessage('Blocked by AI topic tracking: this video does not match your allowed topics.', true);
      stopMedia();
    }
  }

  function applyYoutubePass(route) {
    if (route.kind === 'shorts-video' && route.watchUrl && location.href !== route.watchUrl) {
      stopMedia();
      location.replace(route.watchUrl);
      return;
    }
    if (route.kind === 'home-or-feed') {
      ensureHomePanel('youtube');
      removeElement('focuslock-ai-bar');
      removeElement('focuslock-ai-player-gate');
      clearChildren('ytd-browse ytd-rich-grid-renderer #contents, ytd-browse ytd-section-list-renderer #contents, ytd-shorts');
      stopMedia();
      return;
    }
    removeElement('focuslock-restricted-panel');
    if (route.kind === 'watch') {
      removeElement('focuslock-ai-bar');
      clearChildren('#related #items, ytd-watch-next-secondary-results-renderer #items, #comments #contents, #chat');
      const autonext = document.querySelector('.ytp-autonext-toggle-button[aria-checked="true"]');
      if (autonext) { try { autonext.click(); } catch (_) { /* ignore */ } }
      stopStrayVideos('#movie_player, ytd-player');
      if (state.aiTracking) void enforceWatchAiGate('youtube', route);
      else {
        setHtmlAttr('data-focuslock-video-gate', 'approved');
        removeElement('focuslock-ai-player-gate');
      }
      return;
    }
    if (route.kind === 'search') {
      removeElement('focuslock-ai-player-gate');
      setHtmlAttr('data-focuslock-video-gate', null);
      stopMedia();
      // Rewrite any Shorts card links to standard /watch URLs
      for (const a of document.querySelectorAll('ytd-video-renderer a[href*="/shorts/"]')) {
        const sid = Restricted.youtubeIdFromHref(a.getAttribute('href'), location.origin);
        if (sid) a.setAttribute('href', `/watch?v=${sid}`);
      }
      if (state.aiTracking) {
        resetSearchSession(location.href);
        const container = document.querySelector('ytd-search #contents, ytd-search #container, ytm-search');
        if (container) {
          ensureAiBar(container.parentElement || container, container);
          void triggerNextAiBatch(state.searchTotalChecked === 0);
        }
      } else {
        removeElement('focuslock-ai-bar');
      }
    }
  }

  function isPromotedXArticle(article) {
    if (!article) return false;
    for (const span of article.querySelectorAll('span')) {
      if (span.textContent?.trim() === 'Ad' && !span.closest('[data-testid="tweetText"]')) return true;
    }
    return false;
  }

  function hasXVideo(article) {
    return Boolean(article?.querySelector('video, [data-testid="videoPlayer"], [data-testid="videoComponent"]'));
  }

  function applyXPass(route) {
    if (route.kind === 'auth') {
      removeElement('focuslock-x-bar');
      removeElement('focuslock-restricted-panel');
      removeElement('focuslock-ai-bar');
      removeElement('focuslock-ai-player-gate');
      setHtmlAttr('data-focuslock-video-gate', null);
      return;
    }
    ensureXBar(route);
    if (route.kind === 'home-or-feed') {
      ensureHomePanel('x');
      removeElement('focuslock-ai-bar');
      removeElement('focuslock-ai-player-gate');
      setHtmlAttr('data-focuslock-video-gate', null);
      clearChildren('[data-testid="primaryColumn"] [aria-label^="Timeline:"]');
      stopMedia();
      return;
    }
    removeElement('focuslock-restricted-panel');
    if (route.kind === 'search') {
      removeElement('focuslock-ai-player-gate');
      setHtmlAttr('data-focuslock-video-gate', null);
      for (const cell of document.querySelectorAll('[data-testid="primaryColumn"] [data-testid="cellInnerDiv"]')) {
        const article = cell.querySelector('article[data-testid="tweet"]');
        if (!article) {
          if (cell.querySelector('[data-testid="UserCell"], [data-testid="trend"]')) cell.setAttribute('data-focuslock-hidden', '1');
          continue;
        }
        if (isPromotedXArticle(article)) {
          article.setAttribute('data-focuslock-x-video', '0');
          cell.setAttribute('data-focuslock-hidden', '1');
          continue;
        }
        const isVideo = hasXVideo(article);
        article.setAttribute('data-focuslock-x-video', isVideo ? '1' : '0');
        if (!isVideo) cell.setAttribute('data-focuslock-hidden', '1');
        else if (!state.aiTracking) cell.removeAttribute('data-focuslock-hidden');
      }
      if (state.aiTracking) {
        resetSearchSession(location.href);
        const primary = document.querySelector('[data-testid="primaryColumn"]');
        if (primary) {
          ensureAiBar(primary, primary.firstChild);
          void triggerNextAiBatch(state.searchTotalChecked === 0);
        }
      } else {
        removeElement('focuslock-ai-bar');
      }
      return;
    }
    if (route.kind === 'status') {
      removeElement('focuslock-ai-bar');
      const cells = [...document.querySelectorAll('[data-testid="primaryColumn"] [data-testid="cellInnerDiv"]')];
      let focalArticle = null;
      for (const article of document.querySelectorAll('[data-testid="primaryColumn"] article[data-testid="tweet"]')) {
        const links = [...article.querySelectorAll('a[href*="/status/"]')];
        const isFocal = links.some((a) => Restricted.xIdFromHref(a.getAttribute('href'), location.origin) === route.id && a.querySelector('time'));
        if (isFocal) { focalArticle = article; break; }
      }
      if (!focalArticle) {
        // Fallback: check links even without <time> if DOM is still hydrating.
        for (const article of document.querySelectorAll('[data-testid="primaryColumn"] article[data-testid="tweet"]')) {
          if (article.getAttribute('tabindex') === '-1') { focalArticle = article; break; }
        }
      }
      if (focalArticle) {
        for (const cell of cells) {
          const article = cell.querySelector('article[data-testid="tweet"]');
          if (article === focalArticle) {
            article.setAttribute('data-focuslock-x-focal', '1');
            cell.removeAttribute('data-focuslock-hidden');
          } else {
            article?.removeAttribute('data-focuslock-x-focal');
            cell.setAttribute('data-focuslock-hidden', '1');
          }
        }
        stopStrayVideos('article[data-focuslock-x-focal="1"]');
        if (state.aiTracking) void enforceWatchAiGate('x', route);
        else {
          setHtmlAttr('data-focuslock-video-gate', 'approved');
          removeElement('focuslock-ai-player-gate');
        }
      }
    }
  }

  function applyPass() {
    if (!state.active) return;
    const route = currentRoute();
    if (!route.site || route.site !== state.site) {
      deactivate();
      return;
    }
    setHtmlAttr('data-focuslock-restricted', state.site);
    setHtmlAttr('data-focuslock-route', route.kind);
    setHtmlAttr('data-focuslock-ai', state.aiTracking ? 'on' : 'off');
    if (state.site === 'youtube') applyYoutubePass(route);
    else if (state.site === 'x') applyXPass(route);
  }

  function handleUrlTransition() {
    if (location.href === state.lastUrl) return;
    state.lastUrl = location.href;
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
      state.observer = new MutationObserver(() => {
        if (!state.active) return;
        handleUrlTransition();
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (state.active) applyPass();
        });
      });
      state.observer.observe(docEl() || document, { childList: true, subtree: true });
    }
    if (!state.urlPollTimer) {
      state.urlPollTimer = setInterval(handleUrlTransition, 250);
      window.addEventListener('scroll', onScrollEvent, { passive: true });
      window.addEventListener('wheel', onScrollEvent, { passive: true });
      window.addEventListener('touchmove', onScrollEvent, { passive: true });
    }
  }

  function stopObservers() {
    state.observer?.disconnect();
    state.observer = null;
    if (state.urlPollTimer) {
      clearInterval(state.urlPollTimer);
      state.urlPollTimer = null;
    }
    window.removeEventListener('scroll', onScrollEvent);
    window.removeEventListener('wheel', onScrollEvent);
    window.removeEventListener('touchmove', onScrollEvent);
  }

  function activate({ site, aiTracking, aiRevision, aiError, onRouteChange }) {
    const aiChanged = state.aiTracking !== Boolean(aiTracking) || state.aiRevision !== (aiRevision || '');
    state.active = true;
    state.site = site;
    state.aiTracking = Boolean(aiTracking);
    state.aiRevision = aiRevision || '';
    state.aiError = aiError || '';
    state.lastUrl = location.href;
    if (onRouteChange) state.onRouteChange = onRouteChange;
    if (aiChanged) {
      state.searchSessionKey = '';
      state.watchDecisions.clear();
    }
    startObservers();
    applyPass();
    if (state.aiTracking && state.aiError) {
      const route = currentRoute();
      if (route.kind === 'search') updateAiBar(`${state.aiError} Videos stay hidden.`, { error: true });
    }
  }

  function deactivate() {
    state.active = false;
    state.site = '';
    state.aiTracking = false;
    state.aiRevision = '';
    state.aiError = '';
    stopObservers();
    endPending();
    setHtmlAttr('data-focuslock-restricted', null);
    setHtmlAttr('data-focuslock-route', null);
    setHtmlAttr('data-focuslock-ai', null);
    setHtmlAttr('data-focuslock-video-gate', null);
    for (const node of document.querySelectorAll('[data-focuslock-hidden]')) node.removeAttribute('data-focuslock-hidden');
    for (const node of document.querySelectorAll('[data-focuslock-ai-item]')) node.removeAttribute('data-focuslock-ai-item');
    for (const node of document.querySelectorAll('[data-focuslock-x-video]')) node.removeAttribute('data-focuslock-x-video');
    for (const node of document.querySelectorAll('[data-focuslock-x-focal]')) node.removeAttribute('data-focuslock-x-focal');
    removeElement('focuslock-restricted-panel');
    removeElement('focuslock-x-bar');
    removeElement('focuslock-ai-bar');
    removeElement('focuslock-ai-player-gate');
  }

  root.FocusLockSiteRestrictor = {
    beginPending,
    endPending,
    activate,
    deactivate,
    stopMedia,
    submitRestrictedSearch,
    extractYoutubeSearchCandidates,
    extractXSearchCandidates,
  };
})(typeof self !== 'undefined' ? self : globalThis);
