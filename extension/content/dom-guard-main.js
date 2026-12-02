/* MAIN-world helper for restricted YouTube & X pages:
   1. Prevents React/Polymer from throwing NotFoundError when FocusLock removes
      distracting DOM elements like uBlock Origin (:remove()).
   2. Dispatches an immediate custom event on history.pushState/replaceState so
      SPA route changes (especially on X) enforce without 250ms polling lag. */
(() => {
  'use strict';

  if (globalThis.__focuslockDomGuardInstalled) return;
  globalThis.__focuslockDomGuardInstalled = true;

  const isRestricted = () =>
    Boolean(document.documentElement?.hasAttribute('data-focuslock-restricted'));

  const wasRemovedByFocusLock = (node) =>
    Boolean(node && node.nodeType === 1 && node.getAttribute?.('data-focuslock-removed') === '1');

  const origRemoveChild = Node.prototype.removeChild;
  Node.prototype.removeChild = function (child) {
    if (child && child.parentNode !== this && isRestricted() && wasRemovedByFocusLock(child)) {
      return child;
    }
    return origRemoveChild.apply(this, arguments);
  };

  const origInsertBefore = Node.prototype.insertBefore;
  Node.prototype.insertBefore = function (newNode, refNode) {
    if (refNode && refNode.parentNode !== this && isRestricted() && wasRemovedByFocusLock(refNode)) {
      return this.appendChild(newNode);
    }
    return origInsertBefore.apply(this, arguments);
  };

  const notifyLocationChange = () => {
    try {
      window.dispatchEvent(new Event('focuslock:locationchange'));
    } catch (_) { /* ignore */ }
  };

  for (const method of ['pushState', 'replaceState']) {
    const orig = history[method];
    if (typeof orig !== 'function') continue;
    history[method] = function () {
      const result = orig.apply(this, arguments);
      notifyLocationChange();
      return result;
    };
  }
})();
