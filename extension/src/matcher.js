/* FocusLock pattern matcher — shared by SW, popup, options, content guard.
   Supported patterns (one per line in UI):
     youtube.com            -> matches youtube.com + any subdomain + any path
     *.youtube.com          -> any subdomain (and root)
     reddit.com/r/*         -> path wildcard
     *keyword*              -> URL substring keyword block
     https://example.com/x  -> full-URL prefix
     /regex-body/flags?     -> raw regex (advanced, e.g. /twitch\.tv\/videos/i)
*/
(function (root) {
  function normalizeUrl(urlStr) {
    try {
      const u = new URL(urlStr);
      const host = u.hostname.toLowerCase().replace(/\.$/, '');
      const shortHost = host.startsWith('www.') ? host.slice(4) : host;
      return {
        ok: true,
        protocol: u.protocol,
        host,
        shortHost,
        path: (u.pathname + u.search).toLowerCase(),
        full: urlStr.toLowerCase()
      };
    } catch (e) {
      return { ok: false };
    }
  }

  function isInternalUrl(urlStr) {
    return /^(chrome:|chrome-extension:|edge:|about:|brave:|opera:|view-source:)/i.test(urlStr || '');
  }

  function domainOf(urlStr) {
    try { return new URL(urlStr).hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, ''); }
    catch (e) { return ''; }
  }

  // Shared by the Boundaries "Add website" dialog and the Permalock panel.
  // Accepts a domain or URL, returns { value: host } or { error: message }.
  function parseDomainInput(raw) {
    let v = String(raw || '').trim().toLowerCase();
    if (!v) return { error: 'Enter a website.' };
    if (/^(chrome|chrome-extension|edge|about|javascript|data|file):/i.test(v)) return { error: 'That address cannot be blocked.' };
    v = v.replace(/^https?:\/\//, '').replace(/^www\./, '');
    const host = v.split('/')[0].split('?')[0].replace(/:\d+$/, '');
    if (!host) return { error: 'Enter a valid domain.' };
    if (!/^(\*\.)?[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/.test(host)) {
      return { error: 'Use a domain like example.com — wildcards like *.example.com are allowed.' };
    }
    return { value: host };
  }


  function escapeReg(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // Compile a single user pattern to a test function
  function compilePattern(raw) {
    if (typeof raw !== 'string' || raw.length > 2000) return null;
    let p = raw.trim();
    if (!p || p.startsWith('#')) return null;
    // raw regex: /body/flags
    if (p.length > 2 && p.startsWith('/') && p.lastIndexOf('/') > 0) {
      const last = p.lastIndexOf('/');
      try {
        const re = new RegExp(p.slice(1, last), p.slice(last + 1) || 'i');
        // Global/sticky regexes mutate lastIndex. Every verdict must start at
        // the same position, including repeated visits to the same URL.
        return { raw, test: (url) => { re.lastIndex = 0; return re.test(url); } };
      } catch (e) { return null; }
    }
    p = p.toLowerCase();
    // keyword: *word*  (both stars, no dots/slashes inside fear -> treat as substring)
    if (p.startsWith('*') && p.endsWith('*') && p.length > 2 && !p.slice(1, -1).includes('/')) {
      const kw = p.slice(1, -1).replace(/^\*\.*/, '').replace(/\.*\*$/, '');
      if (!kw) return null;
      return { raw, kind: 'keyword', kw, test: (url) => url.toLowerCase().includes(kw) };
    }
    // strip scheme
    p = p.replace(/^https?:\/\//, '').replace(/^www\./, '');
    const hasPath = p.includes('/');
    let [hostPart, ...pathParts] = p.split('/');
    const pathPart = pathParts.join('/');
    hostPart = hostPart.replace(/^\*\./, '').replace(/:\d+$/, '');
    if (!hostPart && !pathPart) return null;
    if (hostPart && !hostPart.includes('*') && !pathPart) {
      return {
        raw,
        kind: 'domain',
        domain: hostPart,
        test: (urlStr, parsed) => {
          const n = parsed || normalizeUrl(urlStr);
          if (!n.ok) return false;
          return n.host === hostPart || n.host.endsWith('.' + hostPart);
        },
      };
    }
    const hostRe = hostPart
      ? '(^|\\.)' + hostPart.split('*').map(escapeReg).join('.*')
      : '';
    const pathRe = pathPart
      ? escapeReg(pathPart).replace(/\\\*/g, '.*')
      : null;
    const compiledHost = hostPart ? new RegExp(hostRe + '$', 'i') : null;
    const compiledPath = pathRe !== null ? new RegExp('^/' + pathRe, 'i') : null;
    return {
      raw,
      kind: hostPart && !hostPart.includes('*') && compiledPath ? 'hostPath' : 'regex',
      domain: hostPart && !hostPart.includes('*') ? hostPart : '',
      test: (urlStr, parsed) => {
        const n = parsed || normalizeUrl(urlStr);
        if (!n.ok) return false;
        if (compiledHost && !compiledHost.test(n.host)) return false;
        if (compiledPath && !compiledPath.test('/' + n.path.replace(/^\//, ''))) return false;
        if (!hostPart && pathRe !== null) return n.full.includes(pathPart.replace(/\*/g, ''));
        return true;
      }
    };
  }

  function compileList(patterns) {
    return (Array.isArray(patterns) ? patterns : []).map(compilePattern).filter(Boolean);
  }

  function hostInSet(host, set) {
    if (!host || !set.size) return false;
    let cursor = host;
    while (cursor) {
      if (set.has(cursor)) return true;
      const dot = cursor.indexOf('.');
      if (dot === -1) break;
      cursor = cursor.slice(dot + 1);
    }
    return false;
  }

  function buildIndex(patterns) {
    const exactHosts = new Set();
    const hostRules = new Map();
    const fallback = [];
    for (const raw of Array.isArray(patterns) ? patterns : []) {
      const c = compilePattern(raw);
      if (!c) continue;
      if (c.kind === 'domain') exactHosts.add(c.domain);
      else if (c.kind === 'hostPath') {
        let bucket = hostRules.get(c.domain);
        if (!bucket) { bucket = []; hostRules.set(c.domain, bucket); }
        bucket.push(c);
      } else fallback.push(c);
    }
    return { exactHosts, hostRules, fallback };
  }

  const indexCache = new WeakMap();
  function compileIndex(patterns) {
    if (!Array.isArray(patterns) || patterns.length === 0) {
      return { exactHosts: new Set(), hostRules: new Map(), fallback: [] };
    }
    const cached = indexCache.get(patterns);
    if (cached) {
      if (Object.isFrozen(patterns)) return cached.index;
      if (cached.snapshot.length === patterns.length) {
        let same = true;
        for (let i = 0; i < patterns.length; i++) {
          if (patterns[i] !== cached.snapshot[i]) { same = false; break; }
        }
        if (same) return cached.index;
      }
    }
    const index = buildIndex(patterns);
    indexCache.set(patterns, { snapshot: patterns.slice(), index });
    return index;
  }

  function matchesParsed(index, urlStr, parsed) {
    if (!parsed || !parsed.ok) return false;
    if (index.exactHosts.size && hostInSet(parsed.host, index.exactHosts)) return true;
    if (index.hostRules.size) {
      let cursor = parsed.host;
      while (cursor) {
        const rules = index.hostRules.get(cursor);
        if (rules) {
          for (const rule of rules) {
            try { if (rule.test(urlStr, parsed)) return true; } catch (e) { /* ignore */ }
          }
        }
        const dot = cursor.indexOf('.');
        if (dot === -1) break;
        cursor = cursor.slice(dot + 1);
      }
    }
    for (const c of index.fallback) {
      try { if (c.test(urlStr, parsed)) return true; } catch (e) { /* ignore */ }
    }
    return false;
  }

  function matchesHostWithIndex(index, host) {
    if (!host) return false;
    const lower = host.toLowerCase().replace(/\.$/, '');
    if (index.exactHosts.size && hostInSet(lower, index.exactHosts)) return true;
    const probe = 'https://' + lower + '/';
    if (index.hostRules.size) {
      const parsed = { ok: true, protocol: 'https:', host: lower, shortHost: lower.startsWith('www.') ? lower.slice(4) : lower, path: '/', full: probe };
      let cursor = lower;
      while (cursor) {
        const rules = index.hostRules.get(cursor);
        if (rules) {
          for (const rule of rules) {
            try { if (rule.test(probe, parsed)) return true; } catch (e) { /* ignore */ }
          }
        }
        const dot = cursor.indexOf('.');
        if (dot === -1) break;
        cursor = cursor.slice(dot + 1);
      }
    }
    if (index.fallback.length) {
      const parsed = { ok: true, protocol: 'https:', host: lower, shortHost: lower.startsWith('www.') ? lower.slice(4) : lower, path: '/', full: probe };
      for (const c of index.fallback) {
        try { if (c.test(probe, parsed)) return true; } catch (e) { /* ignore */ }
      }
    }
    return false;
  }

  function matchesAny(urlStr, patterns, parsed) {
    if (!patterns || !patterns.length) return false;
    const n = parsed || normalizeUrl(urlStr);
    if (!n.ok) return false;
    if (patterns.length <= 4) {
      for (let i = 0; i < patterns.length; i++) {
        const c = compilePattern(patterns[i]);
        if (!c) continue;
        try { if (c.test(urlStr, n)) return true; } catch (e) { /* ignore */ }
      }
      return false;
    }
    return matchesParsed(compileIndex(patterns), urlStr, n);
  }

  root.FocusLockMatcher = {
    normalizeUrl, isInternalUrl, domainOf, parseDomainInput,
    compilePattern, compileList, compileIndex, matchesParsed, matchesHostWithIndex, matchesAny
  };
})(typeof self !== 'undefined' ? self : globalThis);
