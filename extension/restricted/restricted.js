/* Extension-hosted approved-video search. No source-site document is loaded. */
(function () {
  'use strict';
  const params = new URLSearchParams(location.search);
  const originalUrl = params.get('url') || '';
  const query = document.getElementById('query');
  const status = document.getElementById('status');
  const results = document.getElementById('results');
  const searchButton = document.getElementById('searchButton');
  const moreButton = document.getElementById('moreButton');
  const loadSentinel = document.getElementById('loadSentinel');
  const player = document.getElementById('player');
  const backLink = document.getElementById('backLink');
  let site = '';
  let offset = 0;
  let pageCount = 0;
  let hasMore = false;
  let requestGeneration = 0;
  let policyRevision = '';
  let searchInFlight = false;
  let activeSearchQuery = '';
  let userScrolled = false;

  backLink.href = chrome.runtime.getURL('blocked/blocked.html') + '?url=' + encodeURIComponent(originalUrl);

  function stopPlayback() {
    player.pause();
    player.removeAttribute('src');
    player.load();
    player.hidden = true;
  }

  function setStatus(message, error = false) {
    status.textContent = message;
    status.style.color = error ? '#f2b2ad' : '';
  }

  function send(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ ...message, url: originalUrl, ...(site ? { site } : {}) }, response => {
        if (chrome.runtime.lastError) return resolve({ ok: false, error: 'FocusLock native review is unavailable.' });
        resolve(response || { ok: false, error: 'FocusLock did not return an approval.' });
      });
    });
  }

  function lockPage(message) {
    requestGeneration += 1;
    stopPlayback();
    searchButton.disabled = !originalUrl;
    moreButton.hidden = true;
    results.replaceChildren();
    setStatus(message, true);
  }

  async function revalidate() {
    if (document.visibilityState === 'hidden') { stopPlayback(); return false; }
    const response = await send({ type: 'restrictedStatus' });
    if (!response?.ok || !['youtube', 'x'].includes(response.site)) {
      lockPage(response?.error || 'This boundary no longer allows restricted browsing.');
      return false;
    }
    const nextRevision = response.policy?.revision || '';
    if (!nextRevision) {
      lockPage('FocusLock did not return a current policy revision.');
      return false;
    }
    if (policyRevision && policyRevision !== nextRevision) {
      requestGeneration += 1;
      stopPlayback();
      results.replaceChildren();
      moreButton.hidden = true;
      offset = 0;
      pageCount = 0;
      hasMore = false;
      setStatus('FocusLock rules changed. Search again to refresh approvals.');
    }
    policyRevision = nextRevision;
    site = response.site;
    searchButton.disabled = false;
    return true;
  }

  function renderResult(item) {
    const row = document.createElement('article');
    row.className = 'result';
    const title = document.createElement('h2');
    title.textContent = item.title;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Play approved video';
    button.addEventListener('click', async () => {
      const playGeneration = ++requestGeneration;
      button.disabled = true;
      stopPlayback();
      setStatus('Rechecking approval and FocusLock rules…');
      if (!await revalidate() || playGeneration !== requestGeneration) return;
      const response = await send({ type: 'restrictedPlay', id: item.id, grant: item.grant });
      if (playGeneration !== requestGeneration) return;
      if (!response?.ok || typeof response.mediaUrl !== 'string') {
        lockPage(response?.error || 'Video approval expired. Search again.');
        return;
      }
      if (response.revision !== policyRevision) {
        lockPage('FocusLock rules changed. Search again to refresh approvals.');
        return;
      }
      if (!await revalidate()) return;
      if (playGeneration !== requestGeneration || document.visibilityState === 'hidden') return;
      player.src = response.mediaUrl;
      player.hidden = false;
      try { await player.play(); setStatus('Playing an approved video.'); }
      catch (_) { setStatus('Tap the video controls to start playback.', true); }
      button.disabled = false;
    });
    row.append(title, button);
    results.append(row);
  }

  async function runSearch(nextOffset = 0) {
    if (searchInFlight || pageCount >= 3 && nextOffset > 0) return;
    if (nextOffset === 0) activeSearchQuery = query.value.trim();
    searchInFlight = true;
    moreButton.disabled = true;
    try {
      if (!await revalidate()) return;
      const generation = ++requestGeneration;
      searchButton.disabled = true;
      stopPlayback();
      if (nextOffset === 0) { results.replaceChildren(); pageCount = 0; }
      setStatus('Reviewing a small set of videos…');
      const response = await send({ type: 'restrictedSearch', query: activeSearchQuery, offset: nextOffset });
      if (generation !== requestGeneration) return;
      if (!response?.ok || !Array.isArray(response.results) || response.results.length > 4) {
        lockPage(response?.error || 'Search approval is unavailable.');
        return;
      }
      if (response.revision !== policyRevision) {
        lockPage('FocusLock rules changed. Search again to refresh approvals.');
        return;
      }
      for (const item of response.results) renderResult(item);
      offset = nextOffset + 4;
      pageCount += 1;
      hasMore = response.hasMore === true;
      moreButton.hidden = !hasMore || pageCount >= 3;
      searchButton.disabled = false;
      setStatus(response.results.length ? `${response.results.length} reviewed result${response.results.length === 1 ? '' : 's'}.` : 'No approved videos found.');
    } finally {
      searchInFlight = false;
      moreButton.disabled = !hasMore || pageCount >= 3;
    }
  }

  document.getElementById('searchForm').addEventListener('submit', event => {
    event.preventDefault();
    void runSearch(0);
  });
  moreButton.addEventListener('click', () => {
    if (hasMore && pageCount < 3) void runSearch(offset);
  });
  const maybeLoadOnScroll = () => {
    if (!userScrolled || !hasMore || pageCount >= 3 || searchInFlight) return;
    if (loadSentinel.getBoundingClientRect().top <= window.innerHeight + 120) void runSearch(offset);
  };
  window.addEventListener('scroll', () => { userScrolled = true; maybeLoadOnScroll(); }, { passive: true });
  window.addEventListener('wheel', () => { userScrolled = true; maybeLoadOnScroll(); }, { passive: true });
  window.addEventListener('touchmove', () => { userScrolled = true; maybeLoadOnScroll(); }, { passive: true });
  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) maybeLoadOnScroll();
    }, { rootMargin: '0px 0px 120px 0px' });
    observer.observe(loadSentinel);
  }
  player.addEventListener('error', () => {
    stopPlayback();
    setStatus('This approved video format could not play here. Search for another video.', true);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stopPlayback();
    else void revalidate();
  });
  window.addEventListener('focus', () => void revalidate());
  window.setInterval(() => { if (player.getAttribute('src')) void revalidate(); }, 15000);

  if (!originalUrl) lockPage('Missing the original FocusLock boundary.');
  else void revalidate().then(valid => { if (valid) setStatus('Search a topic or paste a public video URL.'); });
})();
