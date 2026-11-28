// Fallback in-page guard: handles SPA navigations, immediate hard redirects,
// and live restricted YouTube/X search-and-video mode.
(() => {
  const Restrictor = globalThis.FocusLockSiteRestrictor;
  let inFlight = false;
  let queued = false;
  let watch = false;
  let timer;

  Restrictor?.beginPending?.(location.href);

  async function check() {
    if (inFlight) {
      queued = true;
      return;
    }
    inFlight = true;
    try {
      const url = location.href;
      if (/^(chrome|chrome-extension|about):/i.test(url)) {
        Restrictor?.endPending?.();
        return;
      }
      const v = await chrome.runtime.sendMessage({ type: 'verdict', url });
      const isRestrictedSite = Boolean(v?.restrictedSite);
      watch = v?.watch === true || isRestrictedSite;
      if (v && v.blocked && !isRestrictedSite) {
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
        Restrictor?.activate?.({
          site: v.restrictedSite,
          aiTracking: Boolean(v.aiTracking),
          aiRevision: v.aiRevision || '',
          aiError: v.aiError || '',
          onRouteChange: () => { void check(); },
        });
      } else {
        Restrictor?.deactivate?.();
      }
    } catch (_) {
      /* extension context invalidated */
    } finally {
      Restrictor?.endPending?.();
      inFlight = false;
      clearTimeout(timer);
      if (queued) {
        queued = false;
        void check();
      } else if (watch && document.visibilityState === 'visible') {
        timer = setTimeout(check, 2000);
      }
    }
  }

  chrome.runtime?.onMessage?.addListener?.((msg) => {
    if (msg?.type === 'focuslockStateChanged') void check();
  });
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
