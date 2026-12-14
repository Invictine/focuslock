/* FocusLock dashboard */
(function () {
  const S = self.FocusLockStore;
  const M = self.FocusLockMatcher;
  const $ = (id) => document.getElementById(id);
  const toast = (t) => { const el = $('toast'); el.textContent = t; el.style.display = 'block'; clearTimeout(el._h); el._h = setTimeout(() => el.style.display = 'none', 2600); };

  // Check writes against the latest state, so stale controls cannot bypass a
  // frozen list or Strict Mode's boundary lock.
  const storeLoad = S.load.bind(S);
  const storeUpdate = S.update.bind(S);
  const storeSave = S.save.bind(S);
  const strictActive = (candidate) => candidate?.strictMode === true
    && (!Number(candidate.strictEndsAt) || Number(candidate.strictEndsAt) > Date.now());
  const boundarySnapshot = (candidate) => JSON.stringify({
    lists: (candidate?.lists || []).map((list) => ({ ...list,
      lockedUntil: Number(list.lockedUntil) > Date.now() ? list.lockedUntil : 0 })),
    schedules: (candidate?.schedules || []).filter((schedule) =>
      !['timer', 'frozen', 'pomodoro'].includes(schedule.type) || Number(schedule.endTs) > Date.now()),
    permanentSites: permanentSitesOf(candidate),
  });
  const onlyAddsBoundaries = (before, after) => {
    const oldState = JSON.parse(boundarySnapshot(before));
    const nextState = JSON.parse(boundarySnapshot(after));
    const nextLists = new Map(nextState.lists.map((list) => [list.id, list]));
    const oldIds = new Set(oldState.lists.map((list) => list.id));
    for (const oldList of oldState.lists) {
      const next = nextLists.get(oldList.id);
      if (!next) return false;
      if ((oldList.sites || []).some((site) => !(next.sites || []).includes(site))) return false;
      if (oldList.enabled === true && next.enabled !== true) return false;
      if (oldList.mode === 'whitelist' && oldList.enabled !== next.enabled) return false;
      if (JSON.stringify(oldList.sites || []) !== JSON.stringify(next.sites || []) && oldList.mode !== 'blacklist') return false;
      const oldRest = { ...oldList }; delete oldRest.sites; delete oldRest.enabled;
      const nextRest = { ...next }; delete nextRest.sites; delete nextRest.enabled;
      if (JSON.stringify(oldRest) !== JSON.stringify(nextRest)) return false;
    }
    for (const list of nextState.lists) {
      if (!oldIds.has(list.id) && (list.enabled !== true || list.mode !== 'blacklist' || !list.sites?.length)) return false;
    }
    if (JSON.stringify(oldState.schedules) !== JSON.stringify(nextState.schedules)) return false;
    const permanent = new Set(nextState.permanentSites);
    return oldState.permanentSites.every((domain) => permanent.has(domain));
  };
  function assertEditableState(before, after) {
    if (strictActive(before) && boundarySnapshot(before) !== boundarySnapshot(after)
        && !onlyAddsBoundaries(before, after)) {
      throw new Error('Strict Mode is active. Boundaries are locked until it ends.');
    }
    for (const locked of before.lists || []) {
      if (!(Number(locked.lockedUntil) > Date.now())) continue;
      const updated = (after.lists || []).find((item) => item.id === locked.id);
      if (!updated || JSON.stringify(updated) !== JSON.stringify(locked)) {
        throw new Error(`“${locked.name || 'This'}” is frozen and cannot be changed until its timer ends.`);
      }
    }
  }
  const permanentSitesOf = (candidate) => S.normalizePermanentSites(candidate?.permanentSites);
  // Permalock is append-only: every write path must keep each existing domain.
  function assertPermanentPreserved(before, after) {
    const kept = new Set(permanentSitesOf(after));
    if (permanentSitesOf(before).some((domain) => !kept.has(domain))) {
      throw new Error('Permanent blocks cannot be removed.');
    }
  }
  S.update = (mutator) => storeUpdate(async (before) => {
    const snapshot = JSON.parse(JSON.stringify(before));
    const after = (await mutator(before)) || before;
    assertEditableState(snapshot, after);
    assertPermanentPreserved(snapshot, after);
    return after;
  });
  S.save = async (after) => {
    const before = await storeLoad();
    assertEditableState(before, after);
    assertPermanentPreserved(before, after);
    if (before.nuclear?.active && before.nuclear.until > Date.now()
      && JSON.stringify(before.nuclear) !== JSON.stringify(after.nuclear)) {
      throw new Error('Stop the active Nuclear block before importing or resetting settings.');
    }
    return storeSave(after);
  };
  window.addEventListener('unhandledrejection', (event) => {
    event.preventDefault();
    toast(event.reason?.message || 'FocusLock could not save that change.');
  });
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  let state = null;
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  let rSel = [1, 2, 3, 4, 5];

  // Focus credit settings — local cache mirrored to cross-platform userPrefs.
  // Field-level last-writer-wins uses the per-field *_UpdatedAt ms timestamps.
  const FOCUS_PREFS_KEY = 'focuslock.focus.prefs.v1';
  const FOCUS_DEFAULT_RATIO = 4;
  const FOCUS_DEFAULT_BONUS = 5;
  const FOCUS_RATIO_RANGE = [1, 20];
  const FOCUS_BONUS_RANGE = [0, 60];
  let dashboard = null;
  let focusPrefs = { ratio: FOCUS_DEFAULT_RATIO, bonus: FOCUS_DEFAULT_BONUS, ratioUpdatedAt: 0, bonusUpdatedAt: 0 };
  let focusError = '';
  let prefsPushTimer = null;
  const timer = { targetMin: 25, startTs: 0, handle: null };

  // Boundaries surfaces (applications + editable websites).
  let boundarySurface = 'sites';
  let siteSearch = '';
  let siteCategory = 'all';
  let searchHandle = null;
  let createGroupBaseVersion = 0;

  async function refresh() {
    try {
      state = await S.load();
      focusPrefs = await loadFocusPrefs();
      renderLists(); renderSched(); renderStats(); renderSettings(); renderBoundaries(); renderPermalock();
      void refreshProtection();
      await chrome.runtime.sendMessage({ type: 'refresh' }).catch(() => {});
    } catch (error) {
      toast(error?.message ? `FocusLock could not load your settings: ${error.message}` : 'FocusLock could not load your settings. Reload this page to try again.');
    }
  }

  // ---- tabs ----
  function selectTab(tab) {
    if (tab === 'permalock') { selectTab('blocks'); showBoundaryRoute('permalock'); return; }
    const titles = { stats: 'Focus', sched: 'Focus', blocks: 'Boundaries', strict: 'Strict', settings: 'Settings', account: 'Account' };
    if (!titles[tab]) tab = 'stats';
    document.querySelectorAll('section.tab').forEach(section => section.classList.toggle('on', section.id === 'tab-' + tab));
    document.querySelectorAll('button[data-tab]').forEach(button => {
      const selected = button.dataset.tab === tab || (button.closest('header') && button.dataset.tab === 'stats' && tab === 'sched');
      button.classList.toggle('on', Boolean(selected));
      if (selected) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    $('pageTitle').textContent = titles[tab];
    $('focusViews').hidden = tab !== 'stats' && tab !== 'sched';
    if (tab === 'blocks') showBoundaryRoute('hub');
    if (tab === 'stats' || tab === 'sched' || tab === 'blocks') void refreshFocus();
    if (tab === 'settings' || tab === 'account') void refreshProtection();
  }
  document.querySelectorAll('button[data-tab]').forEach(button => {
    button.onclick = () => selectTab(button.dataset.tab);
  });
  $('focusConnect')?.addEventListener('click', () => selectTab('account'));
  const query = new URLSearchParams(location.search);
  selectTab(query.has('account') ? 'account' : query.get('tab') || 'stats');
  if (query.has('permalock')) { selectTab('blocks'); showBoundaryRoute('permalock'); }

  // ---- block lists ----
  function lockInfo(l) {
    if (l.lockedUntil > Date.now()) {
      const m = Math.ceil((l.lockedUntil - Date.now()) / 60000);
      return `<span class="badge lock">❄ frozen ${m}m</span>`;
    }
    return '';
  }

  function renderLists() {
    const box = $('lists');
    box.innerHTML = '';
    for (const l of state.lists) {
      const strict = strictActive(state);
      const frozen = l.lockedUntil > Date.now();
      const locked = frozen || strict;
      const div = document.createElement('div');
      div.className = 'card';
      div.dataset.listId = l.id;
      div.innerHTML = `
        <details class="list-editor">
        <summary class="listhead">
          <input data-f="name" value="${esc(l.name)}" style="font-weight:700;max-width:220px" ${locked ? 'disabled' : ''} />
          <span class="badge ${l.enabled ? 'on' : ''}">${l.enabled ? '● active' : '○ off'}</span>
          <span class="badge">${esc(l.mode)}</span>${lockInfo(l)}
          <span style="flex:1"></span>
          <button data-a="toggle" ${locked ? 'disabled' : ''}>${l.enabled ? 'Disable' : 'Enable'}</button>
          <button data-a="del" class="red" ${locked ? 'disabled' : ''}>Delete</button>
        </summary>
        <div class="list-editor-body">
        <div class="grid2">
          <div><label>Sites / patterns (one per line)</label><textarea data-f="sites" ${frozen ? 'disabled' : ''}>${esc(l.sites.filter(site => !isPermanentSite(site, state)).join('\n'))}</textarea></div>
          <div><label>Exceptions — never block (one per line)</label><textarea data-f="exceptions" ${locked ? 'disabled' : ''}>${esc((l.exceptions || []).join('\n'))}</textarea></div>
        </div>
        <div class="grid2">
          <div><label>Mode</label><select data-f="mode" ${locked ? 'disabled' : ''}>
            <option value="blacklist" ${l.mode === 'blacklist' ? 'selected' : ''}>Blacklist — block these</option>
            <option value="whitelist" ${l.mode === 'whitelist' ? 'selected' : ''}>Allow-only — block everything else</option>
          </select></div>
          <div><label>Daily limit (minutes on these sites, 0 = off)</label><input data-f="dailyLimitMin" type="number" min="0" max="1440" value="${l.dailyLimitMin || 0}" ${locked ? 'disabled' : ''} /></div>
        </div>
        <label style="margin-top:10px"><input data-f="alwaysOn" type="checkbox" style="width:auto" ${l.alwaysOn ? 'checked' : ''} ${locked ? 'disabled' : ''} /> Always on when no schedule matches</label>
        <div class="btnrow"><button data-a="save" class="go" ${frozen ? 'disabled' : ''}>Save list</button></div>
        </div></details>`;
      div.querySelector('[data-a="toggle"]').onclick = async () => {
        const latest = await storeLoad();
        if (strictActive(latest)) return toast('Strict Mode is active. Settings are locked until it ends.');
        if (Number(latest.lists.find(item => item.id === l.id)?.lockedUntil) > Date.now()) return toast('Frozen — cannot disable until timer ends.');
        if (l.enabled && state.security.hash) {
          const pw = prompt('Password to disable protection:');
          if (!await S.verifyPassword(state, pw || '')) return toast('Wrong password.');
        }
        await S.update(async (st) => { st.lists.find(x => x.id === l.id).enabled = !l.enabled; return st; });
        await refresh(); toast('Updated.');
      };
      div.querySelector('[data-a="del"]').onclick = async () => {
        if (!confirm('Delete "' + l.name + '"?')) return;
        const latest = await S.load();
        if (strictActive(latest)) return toast('Strict Mode is active. Settings are locked until it ends.');
        const current = latest.lists.find((item) => item.id === l.id);
        if (!current) return toast('This list no longer exists. Refresh the page and try again.');
        if (current.lockedUntil > Date.now()) return toast('This list is frozen and cannot be changed until its timer ends.');
        if (current.enabled && latest.security?.hash) {
          const pw = prompt('Password to delete this active boundary:');
          if (!(await S.verifyPassword(latest, pw || ''))) return toast('Wrong password.');
        }
        await S.update(async (st) => { st.lists = st.lists.filter(x => x.id !== l.id); st.schedules = st.schedules.filter(s => s.listId !== l.id); return st; });
        await refresh();
      };
      div.querySelector('[data-a="save"]').onclick = async () => {
        const g = (f) => div.querySelector(`[data-f="${f}"]`);
        const sites = g('sites').value.split('\n').map(s => s.trim()).filter(Boolean);
        const exceptions = g('exceptions').value.split('\n').map(s => s.trim()).filter(Boolean);
        await S.update(async (st) => {
          const t = st.lists.find(x => x.id === l.id);
          t.name = g('name').value.trim() || t.name;
          t.sites = sites; t.exceptions = exceptions; t.mode = g('mode').value;
          t.dailyLimitMin = Math.max(0, Number(g('dailyLimitMin').value) || 0);
          t.alwaysOn = g('alwaysOn').checked;
          return st;
        });
        await refresh(); toast('List saved.');
      };
      box.appendChild(div);
    }
  }

  $('newList').onclick = async () => {
    await S.update(async (st) => {
      st.lists.push({ id: S.uid('list'), name: 'New block', mode: 'blacklist', enabled: true, alwaysOn: true, sites: ['example.com'], exceptions: [], lockedUntil: 0, dailyLimitMin: 0 });
      return st;
    });
    await refresh();
  };

  $('addPreset').onclick = async () => {
    const name = prompt('Preset? (social / video / news / shopping)', 'social') || 'social';
    const sites = S.PRESETS[name] || S.PRESETS.social;
    await S.update(async (st) => {
      st.lists.push({ id: S.uid('list'), name: 'Preset: ' + name, mode: 'blacklist', enabled: true, alwaysOn: true, sites: [...sites], exceptions: [], lockedUntil: 0, dailyLimitMin: 0 });
      return st;
    });
    await refresh(); toast('Preset added.');
  };

  $('exportBtn').onclick = async () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'focuslock-backup.json'; a.click();
  };
  $('importBtn').onclick = () => $('importFile').click();
  $('importFile').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (!data.lists) throw new Error('bad file');
      const fresh = Object.assign(S.defaultState(), data);
      // Import may add permanent blocks but can never drop one: union the
      // imported list with whatever this device already enforces.
      const current = await storeLoad();
      fresh.permanentSites = S.normalizePermanentSites([
        ...(current.permanentSites || []),
        ...(Array.isArray(fresh.permanentSites) ? fresh.permanentSites : []),
      ]);
      await S.save(fresh);
      await refresh(); toast('Imported.');
    } catch (err) { toast(err?.message || 'Import failed.'); }
  };

  // ---- schedules ----
  function fillListSelects() {
    for (const id of ['qList', 'pList', 'rList']) {
      $(id).innerHTML = state.lists.map(l => `<option value="${l.id}">${esc(l.name)}</option>`).join('');
    }
  }

  function renderSched() {
    fillListSelects();
    const box = $('schedList');
    if (!state.schedules.length) { box.innerHTML = '<p class="mut">No schedules yet. Start a timer above.</p>'; return; }
    const t = Date.now();
    box.innerHTML = '';
    for (const s of [...state.schedules].sort((a, b) => (a.endTs || 0) - (b.endTs || 0))) {
      const list = state.lists.find(l => l.id === s.listId);
      const active = s.type === 'recurring' ? true : (t >= s.startTs && t < s.endTs);
      const left = s.endTs ? Math.max(0, Math.ceil((s.endTs - t) / 60000)) + 'm left' : '';
      const frozen = s.type === 'frozen' || s.locked;
      const d = document.createElement('div');
      d.className = 'sched';
      d.innerHTML = `<b>${esc(s.name || s.type)}</b> → ${esc(list ? list.name : '?')}
        <span class="badge ${active ? 'on' : ''}">${active ? '● live' : '○ idle'}</span>
        ${frozen ? '<span class="badge lock">❄ locked</span>' : ''} <span class="mut">${esc(s.type)} ${esc(left)}</span>
        <div class="mut">${s.type === 'recurring' ? esc((s.days || []).map(x => DAYS[x]).join(', ')) + ' ' + esc(s.start || '') + '–' + esc(s.end || '') : new Date(s.startTs).toLocaleString() + ' → ' + new Date(s.endTs).toLocaleString()}</div>`;
      if (!frozen || s.endTs <= t) {
        const b = document.createElement('button'); b.textContent = 'Delete'; b.className = 'ghost'; b.style.marginTop = '8px';
        b.onclick = async () => { await S.update(async (st) => { st.schedules = st.schedules.filter(x => x.id !== s.id); return st; }); await refresh(); };
        d.appendChild(b);
      }
      box.appendChild(d);
    }
  }

  $('qStart').onclick = async () => {
    const mins = Math.max(1, Number($('qMin').value) || 25);
    await S.update(async (st) => {
      st.schedules.push({ id: S.uid('sch'), listId: $('qList').value, type: 'timer', name: mins + '-min focus', startTs: Date.now(), endTs: Date.now() + mins * 60000 });
      const l = st.lists.find(x => x.id === $('qList').value); if (l) l.enabled = true;
      return st;
    });
    await refresh(); toast('Timer started.');
  };
  $('qFrozen').onclick = async () => {
    if (!confirm('Frozen lock cannot be undone early. Continue?')) return;
    const mins = Math.max(1, Number($('qMin').value) || 25);
    await S.update(async (st) => {
      const l = st.lists.find(x => x.id === $('qList').value); if (l) { l.enabled = true; l.lockedUntil = Date.now() + mins * 60000; }
      st.schedules.push({ id: S.uid('sch'), listId: $('qList').value, type: 'frozen', name: 'Frozen ' + mins + 'm', startTs: Date.now(), endTs: Date.now() + mins * 60000, locked: true });
      return st;
    });
    await refresh(); toast('Frozen. No escape. ❄');
  };
  $('pStart').onclick = async () => {
    const f = Number($('pFocus').value) || 25, br = Number($('pBreak').value) || 5, r = Number($('pRounds').value) || 4;
    const total = (f + br) * r;
    await S.update(async (st) => {
      st.schedules.push({ id: S.uid('sch'), listId: $('pList').value, type: 'pomodoro', name: `Pomodoro ${f}/${br}×${r}`, startTs: Date.now(), endTs: Date.now() + total * 60000, focusMin: f, breakMin: br, rounds: r });
      const l = st.lists.find(x => x.id === $('pList').value); if (l) l.enabled = true;
      return st;
    });
    await refresh(); toast('Pomodoro started.');
  };

  // recurring day picker
  (function () {
    const box = $('rDays');
    DAYS.forEach((d, i) => {
      const b = document.createElement('button');
      b.textContent = d; if (rSel.includes(i)) b.classList.add('on');
      b.onclick = () => { rSel = rSel.includes(i) ? rSel.filter(x => x !== i) : [...rSel, i]; b.classList.toggle('on'); };
      box.appendChild(b);
    });
  })();
  $('rAdd').onclick = async () => {
    await S.update(async (st) => {
      st.schedules.push({ id: S.uid('sch'), listId: $('rList').value, type: 'recurring', name: $('rName').value || 'Schedule', days: [...rSel], start: $('rStart').value, end: $('rEnd').value });
      return st;
    });
    await refresh(); toast('Schedule added.');
  };

  // ---- stats ----
  function fmt(s) { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? h + 'h ' + m + 'm' : m + 'm ' + (s % 60) + 's'; }
  function renderStats() {
    const key = S.todayKey();
    const day = state.stats[key] || {};
    const entries = Object.entries(day).sort((a, b) => b[1] - a[1]);
    const total = entries.reduce((a, [, s]) => a + s, 0);
    $('statSum').textContent = entries.length ? `${fmt(total)} tracked today across ${entries.length} sites.` : 'No usage tracked yet today. Browse a little (productively).';
    const max = entries.length ? entries[0][1] : 1;
    $('statTable').innerHTML = entries.slice(0, 30).map(([d, s]) =>
      `<table><tr><td style="width:32%">${esc(d)}</td><td><div class="bar"><i style="width:${Math.round(s / max * 100)}%"></i></div></td><td style="width:90px">${fmt(s)}</td></tr></table>`).join('');
    $('blockSum').textContent = `Lifetime blocks: ${state.blockedTotal || 0}`;
    $('blockLog').innerHTML = (state.blockedLog || []).slice(0, 20).map(e =>
      `<div class="sched">🚫 <b>${esc(e.domain)}</b> <span class="mut">${new Date(e.ts).toLocaleTimeString()} · ${esc(e.listName || '')}</span></div>`).join('') || '<p class="mut">Nothing blocked yet. Suspiciously productive…</p>';
  }
  $('clearStats').onclick = async () => {
    if (!confirm('Clear all usage stats?')) return;
    await S.update(async (st) => { st.stats = {}; st.blockedLog = []; st.blockedTotal = 0; return st; });
    await refresh();
  };

  // ---- settings ----
  function renderSettings() {
    const ratio = effectiveRatio();
    const bonus = effectiveBonus();
    if ($('ratioRange')) {
      $('ratioRange').value = String(ratio);
      $('ratioValue').textContent = String(ratio);
      if ($('ratioValueOut')) $('ratioValueOut').textContent = ratio + ' : 1';
    }
    if ($('bonusRange')) {
      $('bonusRange').value = String(bonus);
      $('bonusValue').textContent = String(bonus);
      if ($('bonusValueOut')) $('bonusValueOut').textContent = '+' + bonus + ' min';
    }
    // refreshFocus() may call this before Store.load() resolves — state-independent
    // slider sync above still applies.
    if (!state) return;
    $('pwState').textContent = state.security.hash ? '🔒 Password is set.' : 'No password set.';
    $('nucAllow').value = (state.nuclear.allow || []).join('\n');
    $('idleSec').value = (state.settings && state.settings.idleTimeoutSec) || 60;
    renderLockdown();
    renderTickTick();
  }
  $('pwSet').onclick = async () => {
    if ($('pw1').value !== $('pw2').value) return toast('Passwords do not match.');
    if ($('pw1').value.length < 4) return toast('Use at least 4 characters.');
    await S.update(async (st) => { await S.setPassword(st, $('pw1').value); return st; });
    $('pw1').value = $('pw2').value = '';
    await refresh(); toast('Password set.');
  };
  $('pwClear').onclick = async () => {
    const pw = prompt('Current password to remove lock:') || '';
    if (!await S.verifyPassword(state, pw)) return toast('Wrong password.');
    await S.update(async (st) => { st.security.salt = ''; st.security.hash = ''; return st; });
    await refresh();
  };
  $('nucSave').onclick = async () => {
    const allow = $('nucAllow').value.split('\n').map(s => s.trim()).filter(Boolean);
    await S.update(async (st) => { st.nuclear.allow = allow; return st; });
    await refresh(); toast('Allow-list saved.');
  };
  $('nucStart').onclick = async () => {
    await S.update(async (st) => { st.nuclear = { active: true, until: Date.now() + 30 * 60000, allow: st.nuclear.allow || [] }; return st; });
    await refresh(); toast('☢ Nuclear active 30m.');
  };
  $('nucStop').onclick = async () => {
    if (state.security.hash) {
      const pw = prompt('Password to stop Nuclear early:');
      if (!await S.verifyPassword(state, pw || '')) return toast('Wrong password.');
    } else if (!confirm('Stop Nuclear early?')) return;
    await S.update(async (st) => { st.nuclear.active = false; return st; });
    await refresh();
  };
  $('saveTrack').onclick = async () => {
    const v = Math.min(600, Math.max(15, Number($('idleSec').value) || 60));
    await S.update(async (st) => { st.settings.idleTimeoutSec = v; return st; });
    await refresh(); toast('Saved.');
  };
  $('resetAll').onclick = async () => {
    if (!confirm('Reset ALL FocusLock data? Permanent blocks stay.')) return;
    const current = await storeLoad();
    const fresh = S.defaultState();
    // Reset clears everything except Permalock: permanence has no removal path,
    // not even a full reset.
    fresh.permanentSites = S.normalizePermanentSites(current.permanentSites || []);
    await S.save(fresh);
    await refresh();
  };

  // ---- lockdown, protection checklist, sync & notifications ----
  let protection = null;
  let notifyLevel = 'unknown';

  function relTime(ts) {
    if (!ts) return 'never';
    const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }
  function fmtCountdown(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    return (h ? h + 'h ' : '') + m + 'm ' + String(s).padStart(2, '0') + 's';
  }

  function renderLockdown() {
    const badge = $('lockdownBadge'); if (!badge) return;
    if (!state) { badge.textContent = '…'; return; }
    const t = Date.now();
    const strict = strictActive(state);
    const frozen = state.lists.filter(l => l.lockedUntil > t);
    const nuclear = state.nuclear && state.nuclear.active && state.nuclear.until > t;
    const enabled = state.lists.filter(l => l.enabled).length;
    badge.classList.toggle('lock', Boolean(frozen.length || nuclear || strict));
    if (strict) {
      badge.textContent = 'Strict Mode';
      $('lockdownRemaining').textContent = 'Strict Mode · ' + (state.strictEndsAt ? fmtCountdown(Number(state.strictEndsAt) - t) : 'active');
      $('lockdownDetail').textContent = 'New boundaries and permanent blocks are allowed; existing rules stay protected.';
    } else if (frozen.length) {
      const until = Math.max.apply(null, frozen.map(l => l.lockedUntil));
      badge.textContent = 'Frozen';
      $('lockdownRemaining').textContent = 'Frozen · ' + fmtCountdown(until - t);
      $('lockdownDetail').textContent = frozen.length + ' of ' + state.lists.length + ' lists frozen. Cannot be undone early.';
    } else if (nuclear) {
      badge.textContent = 'Nuclear';
      $('lockdownRemaining').textContent = 'Nuclear · ' + fmtCountdown(state.nuclear.until - t);
      $('lockdownDetail').textContent = 'Everything is blocked except the allow-list.';
    } else {
      badge.textContent = enabled ? enabled + ' active' : 'Off';
      $('lockdownRemaining').textContent = 'No active lockdown';
      $('lockdownDetail').textContent = enabled ? enabled + ' of ' + state.lists.length + ' lists enabled.' : 'Every list is editable.';
    }
    $('lockdownLists').innerHTML = state.lists.map(l => {
      const locked = l.lockedUntil > t || strict;
      const status = strict ? '🔒 Strict Mode' : locked ? '❄ ' + fmtCountdown(l.lockedUntil - t) : (l.enabled ? '● active' : '○ off');
      return '<span class="badge ' + (l.enabled ? 'on' : '') + (locked ? ' lock' : '') + '">' + esc(l.name) + ' · ' + esc(status) + '</span>';
    }).join('');
  }

  $('lockdownStart').onclick = async () => {
    if (!state) return;
    const mins = Math.max(1, Math.min(1440, Number($('lockdownMin').value) || 30));
    if (!confirm('Lock every list for ' + mins + ' minutes? Frozen locks cannot be undone early.')) return;
    await S.update(async (st) => {
      const now = Date.now(), until = now + mins * 60000;
      for (const l of st.lists) {
        if (l.lockedUntil > now) continue;
        l.enabled = true; l.lockedUntil = until;
        st.schedules.push({ id: S.uid('sch'), listId: l.id, type: 'frozen', name: 'Lockdown ' + mins + 'm', startTs: now, endTs: until, locked: true });
      }
      return st;
    });
    await refresh();
    toast('Boundaries locked for ' + mins + ' minutes.');
  };

  function renderTickTick() {
    const el = $('tickStatus'); if (!el) return;
    el.textContent = 'Task bonus +' + effectiveBonus() + ' min applies to work you log here and to tasks completed in Android.';
  }
  $('openTickTick').onclick = () => chrome.tabs.create({ url: 'https://ticktick.com/webapp/' });

  function renderProtection() {
    const box = $('protectionList'); if (!box) return;
    const p = protection;
    if (!p) { box.innerHTML = '<p class="mut">Background tracker is not responding.</p>'; return; }
    const urlLabel = p.currentUrl ? (M.domainOf(p.currentUrl) || 'Chrome page') : 'Chrome page';
    const items = [
      { label: 'Tracking active', ok: p.engineRunning && p.focused, detail: p.focused ? 'Chrome focused · ' + urlLabel : 'Chrome not focused', state: p.engineRunning ? 'Running' : 'Offline' },
      { label: 'Idle gating', ok: p.idleTimeoutSec > 0 && p.idleState === 'active', detail: 'Pauses after ' + p.idleTimeoutSec + 's idle · now ' + p.idleState, state: p.idleState === 'active' ? 'Active' : 'Idle' },
      { label: 'Boundaries active', ok: p.listsActive > 0 || p.nuclearActive, detail: p.listsActive + ' of ' + p.listsTotal + ' lists active' + (p.nuclearActive ? ' · Nuclear on' : ''), state: p.listsActive > 0 ? 'Enforcing' : 'Idle' },
      { label: 'Account sync', ok: p.signedIn, detail: p.signedIn ? (p.lastSyncAt ? 'Last sync ' + relTime(p.lastSyncAt) : 'Awaiting first sync') : 'Sign in to sync across devices', state: p.signedIn ? 'On' : 'Off' },
    ];
    box.innerHTML = items.map(it =>
      '<div class="check-row"><span class="check-dot ' + (it.ok ? '' : 'off') + '"></span><div><strong>' + esc(it.label) + '</strong><span class="mut">' + esc(it.detail) + '</span></div><span class="check-state">' + esc(it.state) + '</span></div>').join('');
  }

  function renderSyncStatus() {
    const box = $('syncList'); if (!box) return;
    const p = protection;
    const signedIn = Boolean(p && p.signedIn);
    const rows = [
      { label: 'Account', value: signedIn ? 'Signed in' : 'Signed out', ok: signedIn },
      { label: 'Auto-sync', value: signedIn ? 'Every four hours; edits and reconnect sync promptly' : 'Off until signed in', ok: signedIn },
      { label: 'Last sync', value: (p && p.lastSyncAt) ? relTime(p.lastSyncAt) : 'Not yet', ok: Boolean(p && p.lastSyncAt) },
      { label: 'Notifications', value: notifyLevel === 'granted' ? 'Enabled' : String(notifyLevel || 'unknown'), ok: notifyLevel === 'granted' },
    ];
    box.innerHTML = rows.map(r =>
      '<div class="check-row"><span class="check-dot ' + (r.ok ? '' : 'off') + '"></span><div><strong>' + esc(r.label) + '</strong></div><span class="check-state">' + esc(r.value) + '</span></div>').join('');
  }

  async function refreshProtection() {
    try {
      protection = await chrome.runtime.sendMessage({ type: 'protectionStatus' });
    } catch (e) { protection = null; }
    notifyLevel = await new Promise(res => {
      try { chrome.notifications.getPermissionLevel(level => res(level || 'unknown')); }
      catch (e) { res('unknown'); }
    });
    renderProtection();
    renderSyncStatus();
  }

  // Only tick the visible countdown. Rebuilding badges every second while the
  // dashboard is idle or hidden causes avoidable DOM work.
  let wasCountdownActive = false;
  let wasStrictActive = false;
  setInterval(() => {
    if (document.hidden || !state) return;
    const now = Date.now();
    const activeNuclear = state.nuclear?.active && state.nuclear.until > now;
    const frozenList = state.lists.some(list => list.lockedUntil > now);
    const strict = strictActive(state);
    const countdownActive = Boolean(activeNuclear || frozenList || strict);
    if (countdownActive || wasCountdownActive) renderLockdown();
    if (strict !== wasStrictActive) {
      applyStrictUiLock();
      if (!strict) updateCreateGroupButton();
      wasStrictActive = strict;
    }
    wasCountdownActive = countdownActive;
  }, 1000);
  setInterval(() => { if (!document.hidden) void refreshProtection(); }, 30000);

  // ---- Focus overview: cloud dashboard, rings, graph, work log, timer ----
  function focusDefaults() {
    return { ratio: FOCUS_DEFAULT_RATIO, bonus: FOCUS_DEFAULT_BONUS, ratioUpdatedAt: 0, bonusUpdatedAt: 0 };
  }
  function numOr(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  function clampRatio(value) {
    return Math.min(FOCUS_RATIO_RANGE[1], Math.max(FOCUS_RATIO_RANGE[0], Math.round(numOr(value, FOCUS_DEFAULT_RATIO))));
  }
  function clampBonus(value) {
    return Math.min(FOCUS_BONUS_RANGE[1], Math.max(FOCUS_BONUS_RANGE[0], Math.round(numOr(value, FOCUS_DEFAULT_BONUS))));
  }
  function effectiveRatio() { return clampRatio(focusPrefs.ratio); }
  function effectiveBonus() { return clampBonus(focusPrefs.bonus); }

  // Mirrors Android CreditBankRepository.calculateEarnedMinutes: floor(min/ratio) + bonus, min 1.
  function earnedLeisure(workMinutes, workRatio, taskBonusMinutes) {
    const minutes = Math.max(0, Math.floor(Number(workMinutes) || 0));
    const ratio = Number(workRatio) || 0;
    const bonus = Math.max(0, Math.floor(Number(taskBonusMinutes) || 0));
    const fromTime = ratio > 0 ? Math.floor(minutes / ratio) : minutes;
    const fromBonus = minutes > 0 ? bonus : 0;
    return Math.max(1, fromTime + fromBonus);
  }

  async function loadFocusPrefs() {
    try {
      const got = await chrome.storage.local.get(FOCUS_PREFS_KEY);
      const saved = got && got[FOCUS_PREFS_KEY] ? got[FOCUS_PREFS_KEY] : {};
      return {
        ratio: saved.ratio != null ? clampRatio(saved.ratio) : FOCUS_DEFAULT_RATIO,
        bonus: saved.bonus != null ? clampBonus(saved.bonus) : FOCUS_DEFAULT_BONUS,
        ratioUpdatedAt: numOr(saved.ratioUpdatedAt, 0),
        bonusUpdatedAt: numOr(saved.bonusUpdatedAt, 0),
      };
    } catch (e) { return focusDefaults(); }
  }

  async function saveFocusPrefsCache(prefs) {
    try { await chrome.storage.local.set({ [FOCUS_PREFS_KEY]: prefs }); } catch (e) { /* cache best-effort */ }
  }

  // Per-field last-writer-wins against the remote userPrefs doc. Remote wins only when
  // its field timestamp is strictly newer; otherwise the local value is pushed.
  async function syncFocusPrefs(remotePrefs) {
    const local = await loadFocusPrefs();
    const next = { ...local };
    const push = {};
    const remoteRatioAt = remotePrefs ? numOr(remotePrefs.workRatioUpdatedAt, 0) : 0;
    const remoteBonusAt = remotePrefs ? numOr(remotePrefs.taskBonusMinutesUpdatedAt, 0) : 0;

    if (remotePrefs && remotePrefs.workRatio != null && remoteRatioAt > numOr(local.ratioUpdatedAt, 0)) {
      next.ratio = clampRatio(remotePrefs.workRatio);
      next.ratioUpdatedAt = remoteRatioAt;
    } else if (numOr(local.ratioUpdatedAt, 0) > remoteRatioAt || (!remotePrefs && numOr(local.ratioUpdatedAt, 0) > 0)) {
      push.workRatio = local.ratio;
      push.workRatioUpdatedAt = local.ratioUpdatedAt;
    }

    if (remotePrefs && remotePrefs.taskBonusMinutes != null && remoteBonusAt > numOr(local.bonusUpdatedAt, 0)) {
      next.bonus = clampBonus(remotePrefs.taskBonusMinutes);
      next.bonusUpdatedAt = remoteBonusAt;
    } else if (numOr(local.bonusUpdatedAt, 0) > remoteBonusAt || (!remotePrefs && numOr(local.bonusUpdatedAt, 0) > 0)) {
      push.taskBonusMinutes = local.bonus;
      push.taskBonusMinutesUpdatedAt = local.bonusUpdatedAt;
    }

    focusPrefs = next;
    await saveFocusPrefsCache(next);
    if (Object.keys(push).length) void pushFocusPrefs(push);
    return next;
  }

  function setPrefsSyncState(message) {
    const el = $('prefsSyncState');
    if (el) el.textContent = message;
  }

  function prefsFieldsSnapshot() {
    const payload = {};
    if (numOr(focusPrefs.ratioUpdatedAt, 0) > 0) {
      payload.workRatio = effectiveRatio();
      payload.workRatioUpdatedAt = focusPrefs.ratioUpdatedAt;
    }
    if (numOr(focusPrefs.bonusUpdatedAt, 0) > 0) {
      payload.taskBonusMinutes = effectiveBonus();
      payload.taskBonusMinutesUpdatedAt = focusPrefs.bonusUpdatedAt;
    }
    return payload;
  }

  async function pushFocusPrefs(fields) {
    const payload = { ...(fields || prefsFieldsSnapshot()), updatedAt: Date.now() };
    if (payload.workRatio === undefined && payload.taskBonusMinutes === undefined) return;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'savePrefs', prefs: payload });
      if (res && res.ok) setPrefsSyncState('Synced across devices.');
      else if (res && res.signedIn === false) setPrefsSyncState('Saved on this device · sign in to sync.');
      else setPrefsSyncState('Saved on this device.');
    } catch (e) { setPrefsSyncState('Saved on this device.'); }
  }

  function schedulePrefsPush() {
    if (prefsPushTimer) clearTimeout(prefsPushTimer);
    prefsPushTimer = setTimeout(() => { prefsPushTimer = null; void pushFocusPrefs(); }, 450);
  }

  function updateFocusSetting(field, value) {
    const now = Date.now();
    if (field === 'ratio') {
      focusPrefs.ratio = clampRatio(value);
      focusPrefs.ratioUpdatedAt = now;
    } else if (field === 'bonus') {
      focusPrefs.bonus = clampBonus(value);
      focusPrefs.bonusUpdatedAt = now;
    }
    void saveFocusPrefsCache(focusPrefs);
    setPrefsSyncState('Saving…');
    renderSettings();
    renderFocus();
    schedulePrefsPush();
  }

  if ($('ratioRange')) $('ratioRange').addEventListener('input', (e) => updateFocusSetting('ratio', e.target.value));
  if ($('bonusRange')) $('bonusRange').addEventListener('input', (e) => updateFocusSetting('bonus', e.target.value));

  function fmtClock(totalSeconds) {
    const s = Math.max(0, Math.round(totalSeconds));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }
  function fmtMinSec(seconds) {
    const total = Math.max(0, Math.floor(seconds));
    const m = Math.floor(total / 60), s = total % 60;
    return m ? m + 'm ' + s + 's' : s + 's';
  }
  function setRing(id, pct) {
    const el = $(id); if (!el) return;
    const len = 2 * Math.PI * 52;
    el.style.strokeDasharray = String(len);
    el.style.strokeDashoffset = String(len * (1 - Math.min(1, Math.max(0, pct))));
  }

  async function refreshFocus() {
    focusPrefs = await loadFocusPrefs();
    let remotePrefs = null;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'getDashboard' });
      if (res && res.signedIn && res.dashboard) {
        dashboard = res.dashboard; focusError = '';
        remotePrefs = res.dashboard.prefs || null;
      } else if (res && res.signedIn) { dashboard = null; focusError = ''; }
      else { dashboard = null; focusError = 'signed-out'; }
    } catch (e) {
      dashboard = null; focusError = (e && e.message) ? e.message : 'unavailable';
    }
    if (remotePrefs || focusError === '') {
      focusPrefs = await syncFocusPrefs(remotePrefs);
    }
    renderFocus();
    renderSettings();
    renderBoundaries();
  }

  function renderFocus() {
    const st = dashboard && dashboard.state ? dashboard.state : null;
    const sessions = dashboard && Array.isArray(dashboard.sessions) ? dashboard.sessions : [];
    const records = dashboard && Array.isArray(dashboard.records) ? dashboard.records : [];
    const ratio = effectiveRatio();

    const workMin = st ? Number(st.totalWorkSecondsToday || 0) / 60 : 0;
    const taskCount = st ? Math.max(0, Math.round(Number(st.tasksCompletedToday || 0))) : 0;
    const balanceSec = st ? Number(st.creditBalanceSeconds || 0) : 0;
    const scrollSec = st ? Number(st.totalScrollSecondsToday || 0) : 0;
    const focusPct = (workMin / 120) * 100;
    const taskPct = (taskCount / 7) * 100;
    const signedOut = focusError === 'signed-out';
    for (const id of ['cloudWorkCard', 'cloudBalanceCard', 'cloudGraphCard', 'cloudBankCard', 'cloudRecentCard']) {
      const card = $(id); if (card) card.hidden = signedOut;
    }
    $('focusConnectNotice').hidden = !signedOut;

    $('focusRatioBadge').textContent = 'Work : scroll ' + ratio + ':1';
    setRing('focusRing', focusPct);
    setRing('taskRing', taskPct);
    $('focusPct').textContent = Math.round(Math.min(100, focusPct)) + '%';
    $('focusGoal').textContent = Math.round(workMin) + ' / 120 min today';
    $('taskCount').textContent = String(taskCount);
    $('taskGoal').textContent = taskCount + ' / 7 done';

    if (!dashboard) {
      $('balanceCaption').textContent = focusError === 'signed-out'
        ? 'Sign in to sync your Focus balance.'
        : 'Focus sync is unavailable right now.';
      $('leisureDetail').textContent = 'Real balance appears after your first sync.';
      $('scrollBankCaption').textContent = focusError === 'signed-out'
        ? 'Sign in to see your scroll bank.'
        : 'Scroll bank unavailable.';
    } else {
      $('balanceCaption').textContent = fmtMinSec(balanceSec) + ' of leisure banked at ' + ratio + ':1.';
      $('leisureDetail').textContent = st
        ? 'Worked ' + Math.round(workMin) + ' min · scrolled ' + Math.round(scrollSec / 60) + ' min today.'
        : 'No focus state yet today.';
      $('scrollBankCaption').textContent = balanceSec > 0
        ? fmtMinSec(balanceSec) + ' left in the bank.'
        : 'Empty bank — log work to earn leisure.';
    }
    const bankGoal = Math.max(effectiveRatio() * 60, balanceSec, 1);
    $('scrollBankBar').style.width = Math.max(0, Math.min(100, balanceSec / bankGoal * 100)) + '%';

    renderHourGraph(sessions);
    renderRecentWork(records);
    renderWorkPreview();
  }

  function renderHourGraph(sessions) {
    const hours = new Array(24).fill(0);
    const today = S.todayKey();
    for (const s of sessions) {
      const ts = Number(s.timestamp) || 0;
      if (!ts || S.todayKey(new Date(ts)) !== today) continue;
      const h = new Date(ts).getHours();
      hours[h] += Math.max(0, Number(s.durationMinutes) || 0);
    }
    const max = Math.max.apply(null, hours.concat([1]));
    const hasSessions = hours.some((minutes) => minutes > 0);
    $('hourEmpty').hidden = hasSessions;
    $('hourGraph').hidden = !hasSessions;
    $('hourAxis').hidden = !hasSessions;
    $('hourGraph').innerHTML = hours.map((m, h) => {
      const pct = m ? Math.max(3, m / max * 100) : 0;
      return '<div class="hour-col" title="' + String(h).padStart(2, '0') + ':00 — ' + Math.round(m) + ' min"><i style="height:' + pct.toFixed(1) + '%"></i></div>';
    }).join('');
    $('hourAxis').innerHTML = [0, 6, 12, 18, 23].map(h => '<span>' + String(h).padStart(2, '0') + '</span>').join('');
  }

  function renderRecentWork(records) {
    const box = $('recentWork');
    if (!records.length) {
      $('recentSum').textContent = 'Nothing logged yet.';
      box.innerHTML = '<p class="mut">No work logged yet. Add your first block above.</p>';
      return;
    }
    const totalEarned = records.reduce((a, r) => a + Math.max(0, Number(r.earnedMinutesCredited) || 0), 0);
    $('recentSum').textContent = records.length + ' entries · ' + Math.round(totalEarned) + ' min leisure earned.';
    box.innerHTML = records.slice(0, 12).map(r => {
      const mins = Math.round(Number(r.durationMinutes) || 0);
      const earned = Math.round(Number(r.earnedMinutesCredited) || 0);
      const when = r.timestamp ? new Date(Number(r.timestamp)).toLocaleString() : '';
      return '<div class="sched"><b>' + esc(r.title) + '</b> <span class="mut">' + mins + ' min → +' + earned + ' min leisure' + (when ? ' · ' + esc(when) : '') + '</span></div>';
    }).join('');
  }

  function renderWorkPreview() {
    const el = $('workPreview'); if (!el) return;
    const minutes = Math.floor(Number($('workMinutes').value) || 0);
    if (!minutes) { el.textContent = ''; return; }
    const earned = earnedLeisure(minutes, effectiveRatio(), effectiveBonus());
    el.textContent = '≈ +' + earned + ' min leisure';
  }

  $('workTitle').addEventListener('input', renderWorkPreview);
  $('workMinutes').addEventListener('input', renderWorkPreview);
  $('workLog').onclick = async () => {
    const title = $('workTitle').value.trim();
    const minutes = Math.floor(Number($('workMinutes').value) || 0);
    if (!title) return toast('Add a short title for the work.');
    if (minutes < 1 || minutes > 480) return toast('Minutes must be between 1 and 480.');
    const earned = earnedLeisure(minutes, effectiveRatio(), effectiveBonus());
    $('workLog').disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'addWorkRecord',
        record: { title, durationMinutes: minutes, timestamp: Date.now(), source: 'manual-task', earnedMinutesCredited: earned },
      });
      if (res && res.ok) {
        $('workTitle').value = '';
        await refreshFocus();
        toast('Logged ' + minutes + ' min · +' + earned + ' min leisure.');
      } else {
        toast(res && res.signedIn === false ? 'Sign in to log work.' : 'Could not log work.');
      }
    } catch (e) { toast('Could not log work.'); }
    finally { $('workLog').disabled = false; }
  };

  // The worker owns session identity, timing and upload retries. Closing this
  // page cannot discard a running session or create a second credit event.
  let timerSnapshot = null;
  let pendingTimerSessions = 0;
  function renderDurableTimer() {
    const elapsed = self.FocusLockFeatures.elapsed(timerSnapshot);
    $('timerClock').textContent = fmtClock(timerSnapshot ? timerSnapshot.targetMinutes * 60 - elapsed : timer.targetMin * 60);
    $('timerState').textContent = timerSnapshot ? (elapsed < 300 ? 'In focus · credit starts at 5 min' : 'In focus · safe to close this page') : pendingTimerSessions ? 'Session saved · account upload pending' : 'Ready';
    $('timerStart').disabled = Boolean(timerSnapshot);
    $('timerFinish').disabled = !timerSnapshot;
    document.querySelectorAll('#timerPresets button').forEach(b => {
      b.disabled = Boolean(timerSnapshot);
      b.classList.toggle('on', Number(b.dataset.min) === (timerSnapshot?.targetMinutes || timer.targetMin));
    });
  }
  async function restoreTimer() {
    try {
      const result = await chrome.runtime.sendMessage({ type: 'featureStatus' });
      if (result?.ok) {
        timerSnapshot = result.timer || null;
        pendingTimerSessions = result.pendingSessions || 0;
      }
    } catch (_) { /* saved worker session stays intact */ }
    renderDurableTimer();
  }
  document.querySelectorAll('#timerPresets button').forEach(b => { b.onclick = () => {
    if (timerSnapshot) return;
    timer.targetMin = Number(b.dataset.min); renderDurableTimer();
  }; });
  $('timerStart').onclick = async () => {
    $('timerStart').disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'focusTimerStart', minutes: timer.targetMin, ratio: effectiveRatio() });
      if (!result?.ok) throw new Error(result?.error || 'Could not start the session.');
      timerSnapshot = result.timer; renderDurableTimer();
    } catch (error) { toast(error.message); await restoreTimer(); }
  };
  $('timerFinish').onclick = async () => {
    $('timerFinish').disabled = true;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'focusTimerFinish' });
      if (!result?.ok) throw new Error(result?.error || 'Could not finish the session.');
      toast(result.minutes < 5 ? 'Session finished. Credit starts at 5 minutes.'
        : result.localOnly ? 'Session finished on Chrome. Sign in before starting to earn shared credit.'
        : result.pending ? 'Session saved. Account upload is pending.' : 'Focus session saved to your account.');
      timerSnapshot = null; renderDurableTimer(); await refreshFocus();
    } catch (error) { toast(error.message); await restoreTimer(); }
  };
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[S.KEY]) {
      timerSnapshot = self.FocusLockFeatures.timerState(changes[S.KEY].newValue?.focusTimer);
      pendingTimerSessions = changes[S.KEY].newValue?.pendingFocusSessions?.length || 0;
      renderDurableTimer();
    }
  });
  setInterval(() => { if (!document.hidden && timerSnapshot) { renderDurableTimer(); if (self.FocusLockFeatures.elapsed(timerSnapshot) >= timerSnapshot.targetMinutes * 60) void restoreTimer(); } }, 1000);
  void restoreTimer();
  // ---- Boundaries: applications (synced, read-only) + editable websites ----
  function syncedApps() { return dashboard && Array.isArray(dashboard.apps) ? dashboard.apps : []; }
  function syncedSites() { return dashboard && Array.isArray(dashboard.sites) ? dashboard.sites : []; }
  function syncedGroups() { return dashboard && Array.isArray(dashboard.groups) ? dashboard.groups : []; }

  var boundaryRoute = 'hub';
  function showBoundaryRoute(route) {
    const known = ['sites', 'apps', 'groups', 'permalock', 'location'];
    boundaryRoute = known.includes(route) ? route : 'hub';
    const isHub = boundaryRoute === 'hub';
    $('boundaryHub').hidden = !isHub;
    $('boundaryCommitmentsTitle').hidden = !isHub;
    $('permalockHubTile').hidden = !isHub;
    $('boundaryLocationTitle').hidden = !isHub;
    document.querySelector('#tab-blocks > [data-boundary-route="location"]')?.toggleAttribute('hidden', !isHub);
    $('boundaryDetail').hidden = isHub;
    document.querySelectorAll('#surface-apps,#surface-sites,#surface-groups,#surface-permalock,#surface-location').forEach(section => {
      section.hidden = isHub || section.id !== 'surface-' + boundaryRoute;
    });
    const titles = { sites: 'Everyday websites', apps: 'Applications', groups: 'Groups', permalock: 'Permanent commitments', location: 'Blocking location' };
    $('boundaryDetailTitle').textContent = titles[boundaryRoute] || 'Boundaries';
  }
  function setSurface(surface) {
    boundarySurface = ['apps', 'groups'].includes(surface) ? surface : 'sites';
    showBoundaryRoute(boundarySurface);
  }
  document.querySelectorAll('[data-boundary-route]').forEach(button => button.addEventListener('click', () => showBoundaryRoute(button.dataset.boundaryRoute)));
  document.querySelectorAll('[data-boundary-back]').forEach(button => button.addEventListener('click', () => showBoundaryRoute('hub')));
  showBoundaryRoute('hub');

  function isPermanentSite(site, candidate = state) {
    const text = String(site || '').trim().toLowerCase().replace(/^\*\./, '');
    const host = M.domainOf(/^https?:\/\//i.test(text) ? text : 'https://' + text) || text.split(/[\/*]/)[0];
    return permanentSitesOf(candidate).some(domain => host === domain || host.endsWith('.' + domain));
  }

  function categoryFor(site, list) {
    const cleaned = String(site).replace(/^https?:\/\//, '').replace(/^\*\./, '');
    const host = (M.domainOf('https://' + cleaned + '/') || cleaned.split('/')[0]).toLowerCase();
    const hit = syncedSites().find(s => s.domain && s.domain.toLowerCase() === host);
    return (hit && hit.category) ? hit.category : (list ? list.name : 'Custom');
  }

  function allSiteRows() {
    const rows = [];
    if (!state) return rows;
    if (dashboard) {
      return syncedSites().filter(s => !isPermanentSite(s.domain)).map(s => ({ site: s.domain, listId: '__shared', listName: 'Shared boundaries', enabled: Boolean(s.isBlocked), category: s.category || 'Web' }))
        .sort((a, b) => a.site.localeCompare(b.site));
    }
    for (const l of state.lists) {
      const locked = l.lockedUntil > Date.now();
      for (const site of l.sites) {
        if (isPermanentSite(site)) continue;
        rows.push({ site, listId: l.id, listName: l.name, enabled: Boolean(l.enabled) && !locked, category: categoryFor(site, l) });
      }
    }
    return rows.sort((a, b) => a.site.localeCompare(b.site));
  }

  function siteCategoryList(rows) {
    const set = new Set();
    for (const r of rows) if (r.category) set.add(r.category);
    return [...set].sort((a, b) => a.localeCompare(b));
  }

  function renderBoundaries() {
    if (!$('appCount')) return;
    const apps = syncedApps();
    const rows = allSiteRows();
    const groups = syncedGroups();
    const strict = strictActive(state || {});
    for (const id of ['newList', 'addPreset', 'presetSocial', 'presetVideo', 'presetUnblock', 'addSite', 'createGroup']) {
      const control = $(id); if (control) control.disabled = strict;
    }
    $('appCount').textContent = apps.filter(a => a.isBlocked).length + ' blocked';
    $('siteCount').textContent = rows.filter(row => row.enabled).length + ' blocked';
    $('groupCount').textContent = groups.length + (groups.length === 1 ? ' group' : ' groups');
    $('permaCount').textContent = permanentSitesOf(state).length + ' permanent';
    renderApps(apps);
    renderGroups(groups);
    renderSiteChips(rows);
    renderSiteRows(rows);
    const listSelect = $('addSiteList');
    if (listSelect && state) listSelect.innerHTML = state.lists.map(l => '<option value="' + esc(l.id) + '">' + esc(l.name) + '</option>').join('');
    applyStrictUiLock();
  }

  function applyStrictUiLock() {
    const locked = strictActive(state || {});
    for (const id of ['newList', 'addPreset', 'presetSocial', 'presetVideo', 'addSite']) {
      const control = $(id); if (control) control.disabled = false;
    }
    for (const id of ['presetUnblock', 'createGroup']) { const control = $(id); if (control) control.disabled = locked; }
    document.querySelectorAll('#lists [data-a], #lists [data-f], #siteRows [data-del], #groupList [data-group-save], #groupList [data-group-remove], #groupList [data-group-limit-enabled], #groupList [data-group-limit-min], #groupList [data-group-block]').forEach((control) => {
      const list = control.closest('#lists [data-list-id]');
      const frozen = Boolean(list && Number(state?.lists?.find((item) => item.id === list.dataset.listId)?.lockedUntil) > Date.now());
      const groupLimit = control.matches('[data-group-limit-min]') && !control.closest('[data-group-id]')?.querySelector('[data-group-limit-enabled]')?.checked;
      const additiveEditor = control.matches('#lists [data-f="sites"], #lists [data-a="save"]');
      const sharedBlock = control.matches('#siteRows [data-del]') && control.textContent.trim() === 'Block';
      // The group Block switch stays usable under Strict only when clicking it
      // blocks (not all resolvable members blocked yet) — same additive spirit
      // as sharedBlock; unblocking stays locked. A group with no resolvable
      // members has nothing to toggle.
      const groupBlockCard = control.matches('[data-group-block]') ? control.closest('[data-group-id]') : null;
      const groupBlockState = groupBlockCard
        ? groupBlockStateOf(syncedGroups().find((item) => String(item.groupId) === groupBlockCard.dataset.groupId))
        : null;
      const groupBlockAdditive = Boolean(groupBlockState && !groupBlockState.allBlocked);
      const groupBlockEmpty = Boolean(groupBlockCard && (!groupBlockState || groupBlockState.total === 0));
      control.disabled = (locked && !additiveEditor && !sharedBlock && !groupBlockAdditive) || frozen || groupLimit || groupBlockEmpty;
    });
    const createSave = $('createGroupSave'); if (createSave) createSave.disabled = locked || $('groupTargetOptions')?.querySelectorAll('[data-group-member]:checked').length < 2 || !$('groupName')?.value.trim();
    const permaInput = $('permaInput'); if (permaInput) permaInput.disabled = false;
    const permaAdd = $('permaAdd'); if (permaAdd) permaAdd.disabled = false;
  }

  function renderApps(apps) {
    const box = $('appList'); if (!box) return;
    if (!dashboard) { box.innerHTML = '<p class="mut">Sign in to sync the shared application list.</p>'; return; }
    if (!apps.length) { box.innerHTML = '<p class="mut">No applications synced yet. Block apps in the Windows or Android app and they appear here.</p>'; return; }
    box.innerHTML = apps.map(a => {
      const on = Boolean(a.isBlocked);
      return '<div class="app-row"><div><strong>' + esc(a.appName || a.packageName) + '</strong>'
        + '<span class="mut">' + esc(a.category || 'App') + ' · ' + esc(a.packageName) + '</span></div>'
        + '<span class="badge ' + (on ? 'on' : '') + '">' + (on ? '● blocked' : '○ allowed') + '</span></div>';
    }).join('');
  }

  function renderGroups(groups) {
    const box = $('groupList'); if (!box) return;
    if (!dashboard) { box.innerHTML = '<div class="card"><p class="mut">Sign in and sync to see shared target groups.</p></div>'; return; }
    if (!groups.length) { box.innerHTML = '<div class="card"><p class="mut">No target groups yet. Create a group in the Android app to combine app and website limits.</p></div>'; return; }
    box.innerHTML = groups.map((group) => {
      const id = esc(group.groupId);
      const members = Array.isArray(group.members) ? group.members : [];
      const enabled = group.limitEnabled !== false && Number(group.dailyLimitMinutes) > 0;
      const memberMarkup = members.map((member) => {
        const kind = member.targetKind === 'website' ? 'Website' : 'App';
        return '<span class="badge">' + esc(kind) + ' · ' + esc(member.targetLabel || member.targetKey) + '</span>';
      }).join('');
      const blockState = groupBlockStateOf(group);
      return '<div class="card group-card" data-group-id="' + id + '">'
        + '<div class="listhead"><div><h2>' + esc(group.name || 'Target group') + '</h2><p class="d">' + esc(group.category || 'Shared usage group') + ' · ' + members.length + ' member' + (members.length === 1 ? '' : 's') + '</p></div></div>'
        + '<div class="chips" aria-label="Group members">' + (memberMarkup || '<span class="mut">No members</span>') + '</div>'
        + '<label><input type="checkbox" data-group-block ' + (blockState.allBlocked ? 'checked' : '') + (blockState.total ? '' : ' disabled') + ' /> Block all</label>'
        + '<div class="grid2 group-limit-controls"><label><input type="checkbox" data-group-limit-enabled ' + (enabled ? 'checked' : '') + ' /> Daily limit enabled</label>'
        + '<label>Minutes per day<input type="number" min="1" max="1440" step="1" data-group-limit-min value="' + (Number(group.dailyLimitMinutes) > 0 ? esc(group.dailyLimitMinutes) : '') + '" placeholder="No limit" ' + (enabled ? '' : 'disabled') + ' /></label></div>'
        + '<div class="btnrow"><button type="button" class="go" data-group-save ' + (strictActive(state || {}) ? 'disabled' : '') + '>Save limit</button><button type="button" class="ghost" data-group-remove ' + (strictActive(state || {}) ? 'disabled' : '') + '>Remove group</button></div>'
        + '</div>';
    }).join('');
    // indeterminate is a property, not an attribute: ON iff every resolvable
    // member is blocked, OFF iff none is, MIXED (indeterminate) otherwise.
    for (const card of box.querySelectorAll('[data-group-id]')) {
      const input = card.querySelector('[data-group-block]');
      if (!input) continue;
      const blockState = groupBlockStateOf(groups.find((item) => String(item.groupId) === card.dataset.groupId));
      input.checked = blockState.allBlocked;
      input.indeterminate = blockState.mixed;
      input.disabled = blockState.total === 0;
    }
  }

  function groupMemberIdentity(kind, key) {
    const normalized = String(key || '').trim().toLowerCase();
    return kind === 'website' ? normalized.replace(/^www\./, '') : normalized;
  }

  // Members that can actually be toggled from here: website members present in
  // the synced site list (permanent blocks excluded — they can never unblock)
  // and app members present in the synced app list.
  function resolvableGroupMembers(group) {
    const sitesByKey = new Map(syncedSites()
      .filter((site) => site.domain && !isPermanentSite(site.domain))
      .map((site) => [groupMemberIdentity('website', site.domain), site]));
    const appsByKey = new Map(syncedApps()
      .filter((app) => app.packageName)
      .map((app) => [groupMemberIdentity('app', app.packageName), app]));
    const websites = [];
    const apps = [];
    for (const member of Array.isArray(group?.members) ? group.members : []) {
      if (member.targetKind === 'website') {
        const site = sitesByKey.get(groupMemberIdentity('website', member.targetKey));
        if (site && !websites.includes(site)) websites.push(site);
      } else if (member.targetKind === 'app') {
        const app = appsByKey.get(groupMemberIdentity('app', member.targetKey));
        if (app && !apps.includes(app)) apps.push(app);
      }
    }
    return { websites, apps };
  }

  function groupBlockStateOf(group) {
    const { websites, apps } = resolvableGroupMembers(group);
    const rows = [...websites, ...apps];
    const blocked = rows.filter((row) => Boolean(row.isBlocked)).length;
    return {
      websites,
      apps,
      total: rows.length,
      allBlocked: rows.length > 0 && blocked === rows.length,
      mixed: blocked > 0 && blocked < rows.length,
    };
  }

  // Website rows toggled together when any member site row is toggled singly:
  // every resolvable website member of every group containing that site.
  function groupWebsitesForSite(domain) {
    const key = groupMemberIdentity('website', domain);
    const rows = new Map();
    for (const group of syncedGroups()) {
      const contains = (Array.isArray(group.members) ? group.members : [])
        .some((member) => member.targetKind === 'website' && groupMemberIdentity('website', member.targetKey) === key);
      if (!contains) continue;
      for (const site of resolvableGroupMembers(group).websites) {
        rows.set(groupMemberIdentity('website', site.domain), site);
      }
    }
    return [...rows.values()];
  }

  function groupCandidates() {
    if (!dashboard) return [];
    const candidates = [];
    for (const app of syncedApps()) {
      const key = String(app.packageName || '').trim();
      if (key) candidates.push({ targetKind: 'app', targetKey: key, targetLabel: app.appName || key });
    }
    for (const site of syncedSites()) {
      const key = String(site.domain || '').trim();
      if (key) candidates.push({ targetKind: 'website', targetKey: key, targetLabel: key });
    }
    const seen = new Set();
    return candidates.filter((member) => {
      const id = member.targetKind + ':' + groupMemberIdentity(member.targetKind, member.targetKey);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  function currentGroupOwners() {
    const owners = new Map();
    for (const group of syncedGroups()) {
      for (const member of Array.isArray(group.members) ? group.members : []) {
        const id = member.targetKind + ':' + groupMemberIdentity(member.targetKind, member.targetKey);
        if (!owners.has(id)) owners.set(id, group.name || 'another group');
      }
    }
    return owners;
  }

  function groupUpdateVersion() {
    return Math.max(Date.now(), Number(dashboard?.groupsUpdatedAt || 0) + 1);
  }

  async function fetchLatestGroups() {
    const response = await chrome.runtime.sendMessage({ type: 'getDashboard' });
    if (!response?.signedIn || !response.dashboard) throw new Error('Sign in and sync before changing target groups.');
    dashboard = response.dashboard;
    return dashboard;
  }

  function renderGroupCandidates() {
    const box = $('groupTargetOptions');
    const owners = currentGroupOwners();
    const candidates = groupCandidates();
    if (!candidates.length) {
      box.innerHTML = '<p class="mut">Sync at least two apps or websites before making a group.</p>';
      $('createGroupSave').disabled = true;
      return;
    }
    box.innerHTML = candidates.map((member, index) => {
      const identity = member.targetKind + ':' + groupMemberIdentity(member.targetKind, member.targetKey);
      const owner = owners.get(identity);
      const id = 'group-member-' + index;
      return '<label class="merge-target-option" for="' + id + '">'
        + '<input id="' + id + '" type="checkbox" data-group-member data-kind="' + esc(member.targetKind) + '" data-key="' + esc(member.targetKey) + '" data-label="' + esc(member.targetLabel) + '" ' + (owner ? 'disabled' : '') + ' />'
        + '<span><strong>' + esc(member.targetLabel) + '</strong><br><span class="mut">' + esc(member.targetKind === 'website' ? 'Website' : 'App') + (owner ? ' · Already in ' + esc(owner) : '') + '</span></span></label>';
    }).join('');
    updateCreateGroupButton();
  }

  function updateCreateGroupButton() {
    const selected = $('groupTargetOptions').querySelectorAll('[data-group-member]:checked').length;
    $('createGroupSave').disabled = strictActive(state || {}) || selected < 2 || !$('groupName').value.trim();
  }

  async function openCreateGroup() {
    if (focusError === 'signed-out' || !dashboard) {
      toast('Sign in and sync your targets before making a group.');
      return;
    }
    $('createGroupError').hidden = true;
    $('groupName').value = '';
    $('groupLimitEnabled').checked = false;
    $('groupLimitMinutes').value = '';
    $('groupLimitMinutes').disabled = true;
    $('createGroupSave').disabled = true;
    $('createGroupModal').hidden = false;
    $('groupTargetOptions').innerHTML = '<p class="mut">Refreshing synced targets…</p>';
    try {
      await refreshFocus();
      if (!dashboard) throw new Error('Target groups are unavailable. Check your connection and try again.');
      createGroupBaseVersion = Number(dashboard.groupsUpdatedAt || 0);
      renderGroupCandidates();
      $('groupName').focus();
    } catch (error) {
      $('groupTargetOptions').innerHTML = '';
      $('createGroupError').textContent = error?.message || 'Could not load targets.';
      $('createGroupError').hidden = false;
    }
  }

  function closeCreateGroup() { $('createGroupModal').hidden = true; }

  $('createGroup').addEventListener('click', openCreateGroup);
  $('createGroupCancel').addEventListener('click', closeCreateGroup);
  $('createGroupModal').addEventListener('click', (event) => {
    if (event.target === $('createGroupModal')) closeCreateGroup();
  });
  $('groupName').addEventListener('input', updateCreateGroupButton);
  $('groupTargetOptions').addEventListener('change', updateCreateGroupButton);
  $('groupLimitEnabled').addEventListener('change', (event) => {
    $('groupLimitMinutes').disabled = !event.target.checked;
  });
  $('createGroupSave').addEventListener('click', async () => {
    if (strictActive(await storeLoad())) return toast('Strict Mode is active. Boundaries are locked until it ends.');
    const name = $('groupName').value.trim();
    const errorBox = $('createGroupError');
    errorBox.hidden = true;
    if (!name) { errorBox.textContent = 'Give this group a name.'; errorBox.hidden = false; return; }
    const selected = [...$('groupTargetOptions').querySelectorAll('[data-group-member]:checked')].map((input) => ({
      targetKind: input.dataset.kind, targetKey: input.dataset.key, targetLabel: input.dataset.label,
    }));
    if (selected.length < 2) { errorBox.textContent = 'Choose at least two ungrouped targets.'; errorBox.hidden = false; return; }
    const limitEnabled = $('groupLimitEnabled').checked;
    const rawLimit = $('groupLimitMinutes').value.trim();
    const limit = rawLimit === '' ? null : Number(rawLimit);
    if (limitEnabled && (!Number.isInteger(limit) || limit < 1 || limit > 1440)) {
      errorBox.textContent = 'Enter a daily limit from 1 to 1440 minutes.'; errorBox.hidden = false; return;
    }
    const save = $('createGroupSave');
    save.disabled = true;
    save.textContent = 'Saving…';
    try {
      await fetchLatestGroups();
      if (Number(dashboard.groupsUpdatedAt || 0) !== createGroupBaseVersion) {
        renderGroupCandidates();
        throw new Error('Groups changed while this form was open. Review the latest groups and select targets again.');
      }
      const latestGroups = syncedGroups();
      const owners = currentGroupOwners();
      const latestCandidates = new Set(groupCandidates().map((member) => member.targetKind + ':' + groupMemberIdentity(member.targetKind, member.targetKey)));
      const claimed = selected.find((member) => {
        const id = member.targetKind + ':' + groupMemberIdentity(member.targetKind, member.targetKey);
        return owners.has(id) || !latestCandidates.has(id);
      });
      if (claimed) {
        renderGroupCandidates();
        throw new Error('A selected target changed groups or disappeared. Review the latest groups and select targets again.');
      }
      const version = groupUpdateVersion();
      const nextGroups = [...latestGroups, {
        groupId: S.uid('group'),
        name: name.slice(0, 80),
        members: selected,
        ...(limitEnabled ? { dailyLimitMinutes: limit } : {}),
        limitEnabled,
      }].map((group) => {
        const { _id, updatedAt: _groupUpdatedAt, ...safe } = group;
        return safe;
      });
      const result = await chrome.runtime.sendMessage({ type: 'focusGroupsSave', groups: nextGroups, updatedAt: version });
      if (!result?.ok) throw new Error(result?.error || 'Could not save the new group.');
      dashboard.groupsUpdatedAt = version;
      await refreshFocus();
      closeCreateGroup();
      $('groupSyncState').textContent = 'Groups synced across devices.';
      toast('Group created.');
    } catch (error) {
      errorBox.textContent = error?.message || 'Could not save the new group.';
      errorBox.hidden = false;
    } finally {
      save.textContent = 'Create group';
      updateCreateGroupButton();
    }
  });

  function renderSiteChips(rows) {
    const box = $('siteChips'); if (!box) return;
    const options = [['all', 'All'], ['blocked', 'Blocked']].concat(siteCategoryList(rows).map(c => [c, c]));
    if (!options.some(o => o[0] === siteCategory)) siteCategory = 'all';
    box.innerHTML = options.map(([value, label]) =>
      '<button type="button" class="chip ' + (siteCategory === value ? 'on' : '') + '" data-chip="' + esc(value) + '">' + esc(label) + '</button>').join('');
  }

  function filteredSiteRows(rows) {
    const q = (siteSearch || '').trim().toLowerCase();
    return rows.filter(r => {
      if (q && !r.site.toLowerCase().includes(q) && !r.listName.toLowerCase().includes(q)) return false;
      if (siteCategory === 'blocked') return r.enabled;
      if (siteCategory !== 'all' && r.category !== siteCategory) return false;
      return true;
    });
  }

  function renderSiteRows(rows) {
    const box = $('siteRows'); if (!box) return;
    if (!state) { box.innerHTML = '<p class="mut">Loading your websites…</p>'; return; }
    if (!rows.length) { box.innerHTML = '<p class="mut">No websites blocked yet. Add one or use a preset.</p>'; return; }
    const list = filteredSiteRows(rows);
    if (!list.length) { box.innerHTML = '<p class="mut">No websites match this search or filter.</p>'; return; }
    box.innerHTML = list.map(r => {
      const custom = !syncedSites().some(s => s.domain && s.domain.toLowerCase() === r.site.replace(/^\*\./, '').split('/')[0]);
      return '<div class="site-row"><div><strong>' + esc(r.site) + '</strong><span class="mut">'
        + esc(r.listName) + ' · ' + esc(r.category) + (custom ? ' · custom' : '') + '</span></div>'
        + '<span class="badge ' + (r.enabled ? 'on' : '') + '">' + (r.enabled ? '● blocked' : '○ off') + '</span>'
      + '<div class="btnrow" style="margin:0"><button type="button" class="red" data-del="' + esc(r.listId) + '|' + esc(r.site) + '"' + (strictActive(state || {}) && !(r.listId === '__shared' && !r.enabled) ? ' disabled' : '') + '>' + (r.listId === '__shared' ? (r.enabled ? 'Unblock' : 'Block') : 'Delete') + '</button></div></div>';
    }).join('');
  }

  document.querySelectorAll('#boundaryTabs button').forEach(b => { b.onclick = () => setSurface(b.dataset.surface); });
  showBoundaryRoute('hub');

  $('siteSearch').addEventListener('input', (e) => {
    clearTimeout(searchHandle);
    searchHandle = setTimeout(() => {
      siteSearch = e.target.value || '';
      renderSiteRows(allSiteRows());
    }, 250);
  });
  $('siteChips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip]'); if (!chip) return;
    siteCategory = chip.dataset.chip;
    renderSiteChips(allSiteRows());
    renderSiteRows(allSiteRows());
  });
  $('siteRows').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-del]'); if (!btn) return;
    const parts = btn.dataset.del.split('|');
    const listId = parts[0], site = parts.slice(1).join('|');
    if (listId === '__shared') {
      const current = syncedSites().find(s => s.domain === site);
      const target = !current?.isBlocked;
      if (strictActive(await storeLoad()) && current?.isBlocked) return toast('Strict Mode is active. Existing boundaries cannot be weakened.');
      // A merged group toggles as one: a member site row flips every resolvable
      // website member of its group(s) to the same target instead of only itself.
      const groupSites = groupWebsitesForSite(site);
      if (groupSites.length) {
        for (const row of groupSites.filter((item) => Boolean(item.isBlocked) !== target)) {
          const result = await chrome.runtime.sendMessage({ type: 'setSharedSite', domain: row.domain, isBlocked: target });
          if (!result?.ok) { await refreshFocus().catch(() => {}); return toast(result?.error || 'Could not sync website.'); }
        }
        await refreshFocus();
        toast(target ? 'Group websites blocked on your account.' : 'Group websites unblocked on your account.');
        return;
      }
      const result = await chrome.runtime.sendMessage({ type: 'setSharedSite', domain: site, isBlocked: target });
      if (!result?.ok) return toast(result?.error || 'Could not sync website.');
      await refreshFocus(); toast(current?.isBlocked ? 'Website unblocked on your account.' : 'Website blocked on your account.');
      return;
    }
    if (strictActive(await storeLoad())) return toast('Strict Mode is active. Existing boundaries cannot be weakened.');
    if (!confirm('Delete "' + site + '" from this list?')) return;
    await S.update(async (st) => { const l = st.lists.find(x => x.id === listId); if (l) l.sites = l.sites.filter(s => s !== site); return st; });
    await refresh();
    toast('Website removed.');
  });

  // Guarded whole-list groups save shared by Save limit, Remove group, and the
  // immediate limit-enabled toggle: capture the base version, refuse when the
  // groups moved elsewhere, strip server fields, and version-stamp the write.
  async function persistSyncedGroups(groupId, mutate) {
    const baseVersion = Number(dashboard?.groupsUpdatedAt || 0);
    $('groupSyncState').textContent = 'Saving shared groups…';
    await fetchLatestGroups();
    if (Number(dashboard.groupsUpdatedAt || 0) !== baseVersion) {
      renderBoundaries();
      throw new Error('Groups changed elsewhere. Review the latest groups and retry.');
    }
    const groups = syncedGroups();
    if (!groups.some((item) => item.groupId === groupId)) throw new Error('This group was removed elsewhere.');
    const nextGroups = mutate(groups).map((item) => {
      const { _id, updatedAt: _groupUpdatedAt, ...safe } = item;
      return safe;
    });
    const version = groupUpdateVersion();
    const result = await chrome.runtime.sendMessage({ type: 'focusGroupsSave', groups: nextGroups, updatedAt: version });
    if (!result?.ok) throw new Error(result?.error || 'Could not save target groups.');
    if (dashboard) dashboard.groupsUpdatedAt = version;
    $('groupSyncState').textContent = 'Groups synced across devices.';
    return version;
  }

  // The limit checkbox applies immediately (preserving minutes); editing the
  // minutes themselves still goes through Save limit above. Enabling with no
  // minutes anywhere saves the preserved (absent) minutes — enter minutes and
  // Save to finish — instead of writing an invalid limit.
  $('groupList').addEventListener('change', async (e) => {
    if (e.target.matches('[data-group-block]')) {
      const card = e.target.closest('[data-group-id]');
      const group = syncedGroups().find((item) => String(item.groupId) === card?.dataset.groupId);
      if (!group) { renderBoundaries(); return toast('This group changed. Sync and try again.'); }
      const blockState = groupBlockStateOf(group);
      if (!blockState.total) { renderBoundaries(); return; }
      // Mixed or none blocked -> block all; all blocked -> unblock all
      // (non-permanent members only). Unblocking is refused under Strict,
      // mirroring the single-site toggle; blocking is additive and allowed.
      const nextBlocked = !blockState.allBlocked;
      if (!nextBlocked && strictActive(await storeLoad())) {
        renderBoundaries();
        return toast('Strict Mode is active. Existing boundaries cannot be weakened.');
      }
      e.target.disabled = true;
      try {
        for (const site of blockState.websites.filter((item) => Boolean(item.isBlocked) !== nextBlocked)) {
          const result = await chrome.runtime.sendMessage({ type: 'setSharedSite', domain: site.domain, isBlocked: nextBlocked });
          if (!result?.ok) throw new Error(result?.error || 'Could not sync website.');
        }
        const packageNames = blockState.apps
          .filter((item) => Boolean(item.isBlocked) !== nextBlocked)
          .map((item) => item.packageName).filter(Boolean);
        if (packageNames.length) {
          const result = await chrome.runtime.sendMessage({ type: 'setSharedApps', packageNames, isBlocked: nextBlocked });
          if (!result?.ok) throw new Error(result?.error || 'Could not sync applications.');
        }
        await refreshFocus();
        toast(nextBlocked ? 'Group blocked on your account.' : 'Group unblocked on your account.');
      } catch (error) {
        toast(error?.message || 'Could not update the group.');
        await refreshFocus().catch(() => {});
        renderBoundaries();
      }
      return;
    }
    if (!e.target.matches('[data-group-limit-enabled]')) return;
    const card = e.target.closest('[data-group-id]');
    const input = card?.querySelector('[data-group-limit-min]');
    if (input) input.disabled = !e.target.checked;
    if (strictActive(await storeLoad())) {
      renderBoundaries();
      return toast('Strict Mode is active. Boundaries are locked until it ends.');
    }
    const groupId = card?.dataset.groupId;
    const group = syncedGroups().find((item) => String(item.groupId) === groupId);
    if (!group) { renderBoundaries(); return toast('This group changed. Sync and try again.'); }
    const enabled = e.target.checked;
    const rawMinutes = (input?.value || '').trim();
    const typedMinutes = rawMinutes === '' ? null : Number(rawMinutes);
    const validTyped = Number.isInteger(typedMinutes) && typedMinutes >= 1 && typedMinutes <= 1440 ? typedMinutes : null;
    const preservedMinutes = Number(group.dailyLimitMinutes) > 0 ? Number(group.dailyLimitMinutes) : undefined;
    const minutes = validTyped ?? preservedMinutes;
    e.target.disabled = true;
    try {
      await persistSyncedGroups(groupId, (groups) => groups.map((item) => item.groupId === groupId ? {
        ...item,
        dailyLimitMinutes: minutes,
        limitEnabled: enabled,
      } : item));
      const saved = (dashboard?.groups || []).find((item) => String(item.groupId) === groupId);
      if (saved) {
        saved.limitEnabled = enabled;
        if (minutes !== undefined) saved.dailyLimitMinutes = minutes;
      }
    } catch (error) {
      $('groupSyncState').textContent = error?.message || 'Could not save shared groups.';
      toast($('groupSyncState').textContent);
      renderBoundaries();
    } finally { e.target.disabled = false; }
  });
  $('groupList').addEventListener('click', async (e) => {
    const button = e.target.closest('[data-group-save], [data-group-remove]');
    if (!button) return;
    if (strictActive(await storeLoad())) return toast('Strict Mode is active. Boundaries are locked until it ends.');
    const card = button.closest('[data-group-id]');
    const groupId = card?.dataset.groupId;
    const group = syncedGroups().find((item) => item.groupId === groupId);
    if (!group) return toast('This group changed. Sync and try again.');
    const removing = button.hasAttribute('data-group-remove');
    if (removing && !confirm('Remove "' + (group.name || 'this group') + '" and its combined limit?')) return;
    const enabled = !removing && card.querySelector('[data-group-limit-enabled]').checked;
    const rawMinutes = removing ? '' : card.querySelector('[data-group-limit-min]').value.trim();
    const minutes = rawMinutes === '' ? null : Number(rawMinutes);
    if (!removing && enabled && (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)) {
      return toast('Enter a daily limit from 1 to 1440 minutes.');
    }
    button.disabled = true;
    try {
      await persistSyncedGroups(groupId, (groups) => removing ? groups.filter((item) => item.groupId !== groupId) : groups.map((item) => item.groupId === groupId ? {
        ...item,
        dailyLimitMinutes: enabled ? minutes : (minutes && Number.isInteger(minutes) && minutes > 0 ? minutes : item.dailyLimitMinutes),
        limitEnabled: enabled,
      } : item));
      await refreshFocus();
      toast(removing ? 'Group removed.' : 'Group limit saved.');
    } catch (error) {
      $('groupSyncState').textContent = error?.message || 'Could not save shared groups.';
      toast($('groupSyncState').textContent);
    } finally { button.disabled = false; }
  });

  // Add Website dialog
  function openAddSite() {
    if (!state || !state.lists.length) return toast('Create a block list first.');
    $('addSiteError').hidden = true;
    $('addSiteInput').value = '';
    $('addSiteModal').hidden = false;
    $('addSiteInput').focus();
  }
  function closeAddSite() { $('addSiteModal').hidden = true; }
  function validateSite(raw) {
    // Shared with the Permalock panel so both add flows parse domains identically.
    return M.parseDomainInput(raw);
  }
  $('addSite').onclick = openAddSite;
  $('addSiteCancel').onclick = closeAddSite;
  $('addSiteModal').addEventListener('click', (e) => { if (e.target === $('addSiteModal')) closeAddSite(); });
  $('addSiteInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('addSiteConfirm').click(); } });
  $('addSiteConfirm').onclick = async () => {
    const err = $('addSiteError');
    const parsed = validateSite($('addSiteInput').value);
    if (parsed.error) { err.textContent = parsed.error; err.hidden = false; return; }
    if (isPermanentSite(parsed.value)) { err.textContent = 'This site is already permanently blocked. Manage it under Permanent commitments.'; err.hidden = false; return; }
    if (dashboard) {
      const result = await chrome.runtime.sendMessage({ type: 'setSharedSite', domain: parsed.value, isBlocked: true });
      if (!result?.ok) { err.textContent = result?.error || 'Could not sync website.'; err.hidden = false; return; }
      await refreshFocus(); closeAddSite(); toast('Blocked ' + parsed.value + ' on your account.');
      return;
    }
    const listId = $('addSiteList').value;
    let outcome = 'added';
    await S.update(async (st) => {
      const l = st.lists.find(x => x.id === listId); if (!l) { outcome = 'missing'; return st; }
      if (l.lockedUntil > Date.now()) { outcome = 'locked'; return st; }
      if (l.sites.includes(parsed.value)) { outcome = 'duplicate'; return st; }
      l.sites.push(parsed.value); l.enabled = true;
      return st;
    });
    if (outcome === 'locked') { err.textContent = 'That list is frozen and cannot be edited.'; err.hidden = false; return; }
    if (outcome === 'missing') { err.textContent = 'Choose a block list.'; err.hidden = false; return; }
    await refresh();
    closeAddSite();
    toast(outcome === 'duplicate' ? 'Website already blocked.' : 'Added ' + parsed.value + '.');
  };

  // ---- Permalock: permanent, account-synced blocks with no removal path ----
  function renderPermalock() {
    const box = $('permaRows'); if (!box) return;
    if (!state) { box.innerHTML = '<p class="mut">Loading permanent blocks…</p>'; return; }
    const sites = S.normalizePermanentSites(state.permanentSites || []);
    state.permanentSites = sites;
    if (!sites.length) {
      box.innerHTML = '<p class="mut">Permanent blocks sync to your FocusLock account after sign-in and restore on your other signed-in devices or after reinstall. They stay enforced locally too, with no unblock control.</p>';
      return;
    }
    box.innerHTML = sites.map((domain) =>
      '<div class="site-row"><div><strong>' + esc(domain) + '</strong>'
      + '<span class="mut">Account-synced · no snooze, exception, expiry, or removal</span></div>'
      + '<span class="badge lock">Permanent</span></div>').join('');
  }

  $('permaAdd').onclick = async () => {
    const err = $('permaError');
    const parsed = validateSite($('permaInput').value);
    if (parsed.error) {
      err.textContent = parsed.error; err.hidden = false; toast(parsed.error);
      return;
    }
    err.hidden = true;
    const domain = S.normalizePermanentSites([parsed.value])[0];
    if (!domain) {
      err.textContent = 'Enter a valid domain.'; err.hidden = false; toast('Enter a valid domain.');
      return;
    }
    if (S.normalizePermanentSites(state?.permanentSites || []).includes(domain)) {
      toast(domain + ' is already permanently blocked.');
      return;
    }
    let outcome = 'added';
    await S.update((st) => {
      st.permanentSites = Array.isArray(st.permanentSites) ? st.permanentSites : [];
      if (st.permanentSites.includes(domain)) { outcome = 'duplicate'; return st; }
      st.permanentSites = [...st.permanentSites, domain];
      return st;
    });
    void Promise.resolve(chrome.runtime.sendMessage({ type: 'permanentSiteAdded', domain })).catch(() => {});
    $('permaInput').value = '';
    await refresh();
    toast(outcome === 'duplicate' ? domain + ' is already permanently blocked.' : 'Permanently blocked ' + domain + '.');
  };
  $('permaInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('permaAdd').click(); } });

  // Presets mapped onto the existing list/preset model.
  async function applyPreset(kind) {
    if (!state) return;
    if (dashboard) {
      const sites = kind === 'unblock' ? syncedSites().filter(s => s.isBlocked && !isPermanentSite(s.domain)).map(s => s.domain)
        : (kind === 'social' ? S.PRESETS.social : S.PRESETS.video).filter(site => !isPermanentSite(site));
      for (const site of sites) {
        const result = await chrome.runtime.sendMessage({ type: 'setSharedSite', domain: site, isBlocked: kind !== 'unblock' });
        if (!result?.ok) return toast(result?.error || 'Could not sync websites.');
      }
      await refreshFocus();
      toast(kind === 'unblock' ? 'Shared websites unblocked.' : 'Shared websites blocked.');
      return;
    }
    if (kind === 'unblock') {
      if (state.security && state.security.hash) {
        const pw = prompt('Password to disable protection:');
        if (!(await S.verifyPassword(state, pw || ''))) return toast('Wrong password.');
      }
      await S.update(async (st) => {
        for (const l of st.lists) if (!(l.lockedUntil > Date.now())) l.enabled = false;
        return st;
      });
      await refresh(); toast('All lists unblocked.');
      return;
    }
    const sites = (kind === 'social' ? S.PRESETS.social : S.PRESETS.video).filter(site => !isPermanentSite(site));
    const name = kind === 'social' ? 'Social Media' : 'Video & Streaming';
    const stableId = kind === 'social' ? 'list_social' : 'list_video';
    await S.update(async (st) => {
      let list = st.lists.find(l => l.id === stableId) || st.lists.find(l => l.name.toLowerCase() === name.toLowerCase());
      if (!list) {
        list = { id: stableId, name, mode: 'blacklist', enabled: true, alwaysOn: true, sites: [], exceptions: [], lockedUntil: 0, dailyLimitMin: 0 };
        st.lists.push(list);
      }
      if (list.lockedUntil > Date.now()) return st;
      for (const s of sites) if (!list.sites.includes(s)) list.sites.push(s);
      list.enabled = true; list.alwaysOn = true;
      return st;
    });
    await refresh();
    toast(kind === 'social' ? 'Social sites blocked.' : 'Video sites blocked.');
  }
  $('presetSocial').onclick = () => applyPreset('social');
  $('presetVideo').onclick = () => applyPreset('video');
  $('presetUnblock').onclick = () => applyPreset('unblock');

  // Mobile and other extension surfaces can update the local state while this
  // dashboard is open. Re-render from storage without refreshing cloud data or
  // replacing unrelated form input.
  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes['focuslock.v1']) return;
    void storeLoad().then((latest) => {
      const relevant = (candidate) => JSON.stringify({
        strictMode: candidate?.strictMode,
        strictEndsAt: candidate?.strictEndsAt,
        lists: candidate?.lists,
        schedules: candidate?.schedules,
        nuclear: candidate?.nuclear,
        permanentSites: candidate?.permanentSites,
        cloudSites: candidate?.cloudSites,
        cloudPolicy: candidate?.cloudPolicy,
        account: candidate?.account,
      });
      const previous = state;
      state = latest;
      if (previous && relevant(previous) === relevant(latest)) return;
      const strictChanged = strictActive(previous || {}) !== strictActive(state);
      if (strictChanged) {
        renderLockdown();
        applyStrictUiLock();
        renderPermalock();
        if (!strictActive(state)) updateCreateGroupButton();
        wasStrictActive = strictActive(state);
      } else {
        renderLists(); renderSched(); renderBoundaries(); renderPermalock();
      }
    }).catch(() => {});
  });

  void refresh();
  refreshFocus();
})();
