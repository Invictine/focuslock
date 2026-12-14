// Fallback in-page guard: handles SPA navigations, immediate hard redirects,
// and live restricted YouTube/X uBlock-style DOM removal. Also activates the
// BlockTube-style YouTube channel filter on pages where YouTube itself is
// not blocked (filter-only mode).
(() => {
  const Restrictor = globalThis.FocusLockSiteRestrictor;
  const Restricted = globalThis.FocusLockRestricted;
  let inFlight = false;
  let queued = false;
  let watch = false;
  let needsRetry = false;
  let wasRestricted = false;
  let wasFilterOnly = false;
  let timer;

  function enabledYoutubeFilter(v) {
    const raw = v?.youtubeFilter;
    if (!raw || !Array.isArray(raw.rules)) return { rules: [], revision: '' };
    const rules = Restricted?.normalizeYoutubeChannels
      ? Restricted.normalizeYoutubeChannels(raw.rules).filter((rule) => rule.enabled)
      : raw.rules.filter((rule) => rule && rule.enabled !== false);
    return { rules, revision: typeof raw.revision === 'string' ? raw.revision : '' };
  }

  async function check() {
    if (inFlight) {
      queued = true;
      return;
    }
    inFlight = true;
    needsRetry = false;
    let retryMs = 5000;
    try {
      const url = location.href;
      if (/^(chrome|chrome-extension|about):/i.test(url)) {
        return;
      }
      const v = await chrome.runtime.sendMessage({ type: 'verdict', url });
      if (!v || v.ok === false) {
        // Never fail open and disable active DOM restrictions on a transient IPC error.
        needsRetry = Boolean(chrome.runtime?.id);
        retryMs = 300;
        return;
      }
      if (Number.isFinite(v.pollMs) && v.pollMs >= 1000) retryMs = v.pollMs;
      const isRestrictedSite = Boolean(v.restrictedSite);
      const youtubeFilter = enabledYoutubeFilter(v);
      const hasYoutubeFilter = youtubeFilter.rules.length > 0
        && Restricted?.siteForUrl?.(url) === 'youtube';
      watch = v.watch === true || isRestrictedSite || hasYoutubeFilter;
      if (v.blocked && !isRestrictedSite) {
        wasRestricted = false;
        wasFilterOnly = false;
        Restrictor?.stopMedia?.();
        Restrictor?.deactivate?.();
        const dest = chrome.runtime.getURL('blocked/blocked.html')
          + '?url=' + encodeURIComponent(url.slice(0, 800))
          + '&list=' + encodeURIComponent(v.listName || '')
          + '&mode=' + encodeURIComponent(v.mode || '')
          + '&reason=' + encodeURIComponent(v.reason || '');
        location.replace(dest);
        watch = false;
        return;
      }
      if (isRestrictedSite) {
        wasRestricted = true;
        wasFilterOnly = false;
        Restrictor?.activate?.({
          site: v.restrictedSite,
          aiTracking: Boolean(v.aiTracking),
          aiRevision: v.aiRevision || '',
          aiError: v.aiError || '',
          youtubeFilter,
          onRouteChange: () => { void check(); },
        });
      } else if (hasYoutubeFilter) {
        // Filter-only: YouTube stays fully usable except cards/playback
        // from blocked channels. If restricted mode just lifted and it had
        // removed DOM, reload once to restore that DOM (the fresh page then
        // re-enters here with wasRestricted=false, so this cannot loop).
        const needsReload = wasRestricted && Boolean(Restrictor?.hadDomRemovals?.());
        wasRestricted = false;
        if (needsReload) {
          Restrictor?.deactivate?.();
          location.reload();
          return;
        }
        wasFilterOnly = true;
        Restrictor?.activate?.({
          site: 'youtube',
          filterOnly: true,
          youtubeFilter,
          onRouteChange: () => { void check(); },
        });
      } else {
        // Restore DOM removed by restricted mode or by the channel filter
        // once neither applies (fresh page re-checks cleanly; no loop).
        const needsReload = (wasRestricted || wasFilterOnly) && Boolean(Restrictor?.hadDomRemovals?.());
        wasRestricted = false;
        wasFilterOnly = false;
        Restrictor?.deactivate?.();
        if (needsReload) {
          location.reload();
          return;
        }
      }
    } catch (_) {
      needsRetry = Boolean(chrome.runtime?.id);
      retryMs = 500;
    } finally {
      inFlight = false;
      clearTimeout(timer);
      if (queued) {
        queued = false;
        void check();
      } else if ((watch || wasRestricted || needsRetry) && document.visibilityState === 'visible') {
        timer = setTimeout(check, retryMs);
      }
    }
  }

  chrome.runtime?.onMessage?.addListener?.((msg, _sender, sendResponse) => {
    if (msg?.type === 'getCurrentYoutubeChannel') {
      let channel = null;
      try { channel = Restrictor?.getCurrentYoutubeChannel?.() || null; }
      catch (_) { channel = null; }
      try { sendResponse({ ok: true, channel }); } catch (_) { /* popup closed */ }
      return false;
    }
    if (msg?.type === 'focuslockStateChanged') {
      void check();
      try { sendResponse({ ok: true }); } catch (_) { /* channel closed */ }
      return false;
    }
  });
  window.addEventListener('focuslock:locationchange', () => { void check(); });
  document.addEventListener('yt-navigate-finish', () => { void check(); });
  document.addEventListener('yt-page-data-updated', () => { void check(); });
  window.addEventListener('popstate', () => { void check(); });
  window.addEventListener('hashchange', () => { void check(); });
  document.addEventListener('visibilitychange', () => {
    clearTimeout(timer);
    if (document.visibilityState === 'visible') void check();
  });
  void check();
})();
