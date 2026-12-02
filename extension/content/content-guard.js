// Fallback in-page guard: handles SPA navigations, immediate hard redirects,
// and live restricted YouTube/X uBlock-style DOM removal.
(() => {
  const Restrictor = globalThis.FocusLockSiteRestrictor;
  let inFlight = false;
  let queued = false;
  let watch = false;
  let wasRestricted = false;
  let timer;

  async function check() {
    if (inFlight) {
      queued = true;
      return;
    }
    inFlight = true;
    let retryMs = 2000;
    try {
      const url = location.href;
      if (/^(chrome|chrome-extension|about):/i.test(url)) {
        return;
      }
      const v = await chrome.runtime.sendMessage({ type: 'verdict', url });
      if (!v || v.ok === false) {
        // Never fail open and disable active DOM restrictions on a transient IPC error.
        retryMs = 300;
        return;
      }
      const isRestrictedSite = Boolean(v.restrictedSite);
      watch = v.watch === true || isRestrictedSite;
      if (v.blocked && !isRestrictedSite) {
        wasRestricted = false;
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
        Restrictor?.activate?.({
          site: v.restrictedSite,
          aiTracking: Boolean(v.aiTracking),
          aiRevision: v.aiRevision || '',
          aiError: v.aiError || '',
          onRouteChange: () => { void check(); },
        });
      } else {
        const needsReload = wasRestricted && Boolean(Restrictor?.hadDomRemovals?.());
        wasRestricted = false;
        Restrictor?.deactivate?.();
        if (needsReload) {
          location.reload();
          return;
        }
      }
    } catch (_) {
      /* extension context invalidated */
      retryMs = 500;
    } finally {
      inFlight = false;
      clearTimeout(timer);
      if (queued) {
        queued = false;
        void check();
      } else if ((watch || wasRestricted) && document.visibilityState === 'visible') {
        timer = setTimeout(check, retryMs);
      }
    }
  }

  chrome.runtime?.onMessage?.addListener?.((msg) => {
    if (msg?.type === 'focuslockStateChanged') void check();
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
