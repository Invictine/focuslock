const publishableKey = process.env.CLERK_PUBLISHABLE_KEY;
const syncHost = process.env.CLERK_SYNC_HOST;
const M = self.FocusLockMatcher;
const S = self.FocusLockStore;
const P = self.FocusLockPolicy;
const R = self.FocusLockRestricted || null;
const app = document.getElementById('app');
let authState = { loaded: false, signedIn: false, user: null };
let renderedAccountId = null;
let accountError = '';

let activeTab = null;
let activeUrl = '';
let domain = '';
let localState = null;
let cloud = null;
let featureStatus = null;
let busy = false;
let message = '';
let messageTimer = null;
let featureBusy = false;
let lastRenderedMarkup = '';
let currentYoutubeChannel = null;
let ytManualDraft = '';
let ytManualScope = 'scroll-only';
let ytCurrentScope = 'scroll-only';
let ytBusy = false;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
  }[char]));
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours) return `${hours}h ${minutes}m`;
  if (minutes) return `${minutes}m`;
  return `${total}s`;
}

function relativeTime(timestamp) {
  if (!timestamp) return 'Not synced yet';
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return 'Synced just now';
  if (seconds < 3600) return `Synced ${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `Seen ${Math.floor(seconds / 3600)}h ago`;
  return `Seen ${Math.floor(seconds / 86400)}d ago`;
}

function deviceStatus(device, fallback) {
  if (!device) return { state: 'off', title: fallback, detail: 'Not connected to this account' };
  const fresh = Date.now() - device.lastSeen < 20 * 60 * 1000;
  const healthy = device.trackingStatus === 'active';
  return {
    state: healthy && fresh ? 'ok' : 'idle',
    title: device.name || fallback,
    detail: healthy ? relativeTime(device.lastSeen) : (device.statusDetail || 'Tracking needs attention'),
  };
}

function icon(name) {
  const paths = {
    lock: '<path d="M7 11V8a5 5 0 0 1 10 0v3"/><rect x="4" y="11" width="16" height="10" rx="3"/><path d="M12 15v2"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"/>',
    phone: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18h2"/>',
    refresh: '<path d="M20 6v5h-5M4 18v-5h5"/><path d="M18.5 9A7 7 0 0 0 6 6.5L4 9m2 6a7 7 0 0 0 12 2l2-2"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 10 3V2.8h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z"/>',
  };
  return `<svg viewBox="0 0 24 24" aria-hidden="true">${paths[name]}</svg>`;
}

function isYoutubeUrl(url) {
  return Boolean(R?.siteForUrl?.(url) === 'youtube');
}

function youtubeRules() {
  if (!localState) return [];
  return R?.normalizeYoutubeChannels
    ? R.normalizeYoutubeChannels(localState.youtubeChannels)
    : (Array.isArray(localState.youtubeChannels) ? localState.youtubeChannels : []);
}

function youtubeRuleLabel(rule) {
  if (!rule) return '';
  return rule.displayName || (rule.handle ? '@' + rule.handle : '') || rule.channelId || rule.slug || rule.id || '';
}

function youtubeScopeLabel(scope) {
  return scope === 'hard' ? 'Hard' : 'Scroll-only';
}

async function saveYoutubeChannels(mutator, successMessage) {
  if (ytBusy) return;
  if (!R?.normalizeYoutubeChannels) { flash('YouTube channel filtering is unavailable in this build.'); return; }
  ytBusy = true;
  render();
  let feedback = successMessage;
  try {
    await S.update((state) => {
      state.youtubeChannels = R.normalizeYoutubeChannels(state.youtubeChannels);
      mutator(state.youtubeChannels);
      state.youtubeChannels = R.normalizeYoutubeChannels(state.youtubeChannels);
      return state;
    });
    localState = await S.load();
    try { await chrome.runtime.sendMessage({ type: 'youtubeChannelsChanged' }); }
    catch (_) { await chrome.runtime.sendMessage({ type: 'refresh' }).catch(() => null); }
  } catch (error) {
    feedback = error?.message || 'Could not save YouTube channel rules.';
  }
  ytBusy = false;
  message = feedback;
  render();
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => { message = ''; render(); }, 2800);
}

async function addYoutubeChannel(candidate, scope) {
  if (!R?.normalizeYoutubeChannelRule) { flash('YouTube channel filtering is unavailable in this build.'); return; }
  if (R.findYoutubeChannelRule?.(youtubeRules(), candidate)) {
    flash('That channel is already in your YouTube filter.');
    return;
  }
  const rule = R.normalizeYoutubeChannelRule({ ...candidate, scope, enabled: true, id: S.uid('ytc') });
  if (!rule) { flash('Could not read that channel. Paste a @handle, channel URL, or UC… ID.'); return; }
  await saveYoutubeChannels((rules) => { rules.push(rule); },
    `YouTube filter: ${youtubeRuleLabel(rule)} (${youtubeScopeLabel(rule.scope)})`);
}

function scopeSelect(value, ariaLabel, onChange) {
  const select = document.createElement('select');
  select.className = 'yt-scope';
  select.setAttribute('aria-label', ariaLabel);
  for (const [optionValue, label] of [['scroll-only', 'Scroll-only'], ['hard', 'Hard']]) {
    const option = document.createElement('option');
    option.value = optionValue;
    option.textContent = label;
    if (optionValue === value) option.selected = true;
    select.append(option);
  }
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

// Built with DOM APIs and textContent only: channel names/identities come
// from the page and pasted input, so they never touch innerHTML.
function buildYoutubeSection() {
  const section = document.getElementById('ytChannelsSection');
  if (!section) return;
  const rules = youtubeRules();
  section.replaceChildren();

  const head = document.createElement('div');
  head.className = 'yt-head';
  const titleWrap = document.createElement('div');
  const label = document.createElement('p');
  label.className = 'label';
  label.textContent = 'YouTube channels';
  const heading = document.createElement('h2');
  heading.id = 'yt-channels-heading';
  heading.textContent = 'BlockTube filter';
  titleWrap.append(label, heading);
  const count = document.createElement('span');
  count.className = 'yt-count';
  count.textContent = rules.length ? `${rules.length} blocked` : 'None blocked';
  head.append(titleWrap, count);
  section.append(head);

  if (isYoutubeUrl(activeUrl)) {
    const current = document.createElement('div');
    current.className = 'yt-current';
    if (currentYoutubeChannel) {
      const caption = document.createElement('p');
      caption.className = 'label';
      caption.textContent = 'On this page';
      const name = document.createElement('strong');
      name.className = 'yt-channel-name';
      name.textContent = youtubeRuleLabel(currentYoutubeChannel) || 'YouTube channel';
      const existing = R?.findYoutubeChannelRule?.(rules, currentYoutubeChannel, { enabledOnly: false });
      const row = document.createElement('div');
      row.className = 'yt-add-row';
      row.append(scopeSelect(ytCurrentScope, 'Scope for this channel', (value) => { ytCurrentScope = value; }));
      const blockButton = document.createElement('button');
      blockButton.type = 'button';
      blockButton.id = 'ytBlockCurrent';
      blockButton.className = 'primary';
      blockButton.textContent = 'Block this channel';
      blockButton.disabled = ytBusy || Boolean(existing);
      blockButton.addEventListener('click', () => {
        void addYoutubeChannel({ ...currentYoutubeChannel }, ytCurrentScope);
      });
      row.append(blockButton);
      current.append(caption, name, row);
      if (existing) {
        const hint = document.createElement('p');
        hint.className = 'yt-hint';
        hint.textContent = `Already in your filter (${youtubeScopeLabel(existing.scope)}${existing.enabled ? '' : ', disabled'}).`;
        current.append(hint);
      }
    } else {
      const hint = document.createElement('p');
      hint.className = 'yt-hint';
      hint.textContent = 'No channel detected on this page. Open a watch or channel page, or paste a channel below.';
      current.append(hint);
    }
    section.append(current);
  }

  const manualLabel = document.createElement('p');
  manualLabel.className = 'label yt-manual-label';
  manualLabel.textContent = 'Add a channel';
  const manualRow = document.createElement('div');
  manualRow.className = 'yt-add-row';
  const input = document.createElement('input');
  input.id = 'ytChannelInput';
  input.type = 'text';
  input.placeholder = '@handle, channel URL, or UC… ID';
  input.setAttribute('aria-label', 'YouTube channel handle, URL, or channel ID');
  input.value = ytManualDraft;
  input.disabled = ytBusy;
  input.addEventListener('input', () => { ytManualDraft = input.value; });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      ytManualDraft = input.value;
      void submitManualYoutubeChannel();
    }
  });
  const addButton = document.createElement('button');
  addButton.type = 'button';
  addButton.id = 'ytManualAdd';
  addButton.className = 'secondary';
  addButton.textContent = 'Add';
  addButton.disabled = ytBusy;
  addButton.addEventListener('click', () => {
    ytManualDraft = input.value;
    void submitManualYoutubeChannel();
  });
  manualRow.append(
    input,
    scopeSelect(ytManualScope, 'Scope for the added channel', (value) => { ytManualScope = value; }),
    addButton,
  );
  const manualHint = document.createElement('p');
  manualHint.className = 'yt-hint';
  manualHint.textContent = 'Scroll-only hides a channel in feeds, Shorts and Up Next only — search, channel pages and direct watches still work. Hard hides it everywhere.';
  section.append(manualLabel, manualRow, manualHint);

  if (!rules.length) {
    const empty = document.createElement('p');
    empty.className = 'yt-hint';
    empty.textContent = 'No channels blocked yet.';
    section.append(empty);
    return;
  }

  const list = document.createElement('ul');
  list.className = 'yt-list';
  for (const rule of rules) {
    const item = document.createElement('li');
    item.className = 'yt-row' + (rule.enabled ? '' : ' disabled');

    const main = document.createElement('div');
    main.className = 'yt-row-main';
    const textWrap = document.createElement('div');
    textWrap.className = 'yt-row-text';
    const name = document.createElement('strong');
    name.textContent = youtubeRuleLabel(rule);
    const subText = [rule.channelId, rule.handle ? '@' + rule.handle : '', rule.slug].filter(Boolean).join(' · ');
    textWrap.append(name);
    if (subText && subText !== youtubeRuleLabel(rule)) {
      const sub = document.createElement('span');
      sub.className = 'yt-row-sub';
      sub.textContent = subText;
      textWrap.append(sub);
    }
    const badge = document.createElement('span');
    badge.className = 'yt-badge ' + (rule.scope === 'hard' ? 'yt-badge-hard' : 'yt-badge-scroll');
    badge.textContent = youtubeScopeLabel(rule.scope);
    main.append(textWrap, badge);

    const controls = document.createElement('div');
    controls.className = 'yt-row-controls';
    controls.append(scopeSelect(rule.scope, `Scope for ${youtubeRuleLabel(rule)}`, (value) => {
      void saveYoutubeChannels((current) => {
        const target = current.find((entry) => entry.id === rule.id);
        if (target) target.scope = value;
      }, `YouTube filter updated: ${youtubeRuleLabel(rule)} (${youtubeScopeLabel(value)})`);
    }));
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'secondary';
    toggle.textContent = rule.enabled ? 'Disable' : 'Enable';
    toggle.disabled = ytBusy;
    toggle.addEventListener('click', () => {
      void saveYoutubeChannels((current) => {
        const target = current.find((entry) => entry.id === rule.id);
        if (target) target.enabled = !target.enabled;
      }, `YouTube filter updated: ${youtubeRuleLabel(rule)}`);
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'secondary';
    remove.textContent = 'Remove';
    remove.disabled = ytBusy;
    remove.addEventListener('click', () => {
      void saveYoutubeChannels((current) => {
        const kept = current.filter((entry) => entry.id !== rule.id);
        current.length = 0;
        current.push(...kept);
      }, `Removed ${youtubeRuleLabel(rule)} from your YouTube filter.`);
    });
    controls.append(toggle, remove);
    item.append(main, controls);
    list.append(item);
  }
  section.append(list);
}

async function submitManualYoutubeChannel() {
  const text = ytManualDraft.trim();
  if (!text) { flash('Paste a @handle, channel URL, or UC… channel ID.'); return; }
  const identity = R?.youtubeChannelIdentityOf?.(text) || null;
  if (!identity) { flash('Paste a @handle, channel URL, or UC… channel ID.'); return; }
  ytManualDraft = '';
  await addYoutubeChannel(identity, ytManualScope);
}

function render() {
  if (!authState.loaded) return;
  const frogInput = document.activeElement?.id === 'frogTitleInput' ? document.activeElement : null;
  const frogDraft = frogInput?.value || '';
  const frogSelection = frogInput ? [frogInput.selectionStart, frogInput.selectionEnd] : null;
  app.setAttribute('aria-busy', String(busy));
  const signedIn = Boolean(authState.signedIn);
  const strict = localState?.strictMode === true
    && (!Number(localState.strictEndsAt) || Number(localState.strictEndsAt) > Date.now());
  const strictActive = featureStatus?.strictMode === true || strict;
  const savedBalance = localState?.cloudPolicy?.state ? P.effectiveBalance(localState) : null;
  const localSeconds = localState?.stats?.[S.todayKey()]?.[domain] || 0;
  const localTotal = Object.values(localState?.stats?.[S.todayKey()] || {}).reduce((sum, value) => sum + Number(value || 0), 0);
  const totalSeconds = signedIn && cloud?.summary ? cloud.summary.totalTrackedSeconds : localTotal;
  const browserDevice = cloud?.devices?.find((device) => device.platform === 'browser');
  const androidDevice = cloud?.devices?.find((device) => device.platform === 'android');
  const browser = signedIn ? deviceStatus(browserDevice, 'Chrome extension') : { state: 'off', title: 'Chrome extension', detail: 'Sign in to sync tracking' };
  const android = signedIn ? deviceStatus(androidDevice, 'Android app') : { state: 'off', title: 'Android app', detail: 'Waiting for account connection' };
  const initials = authState.user?.firstName?.[0] || authState.user?.email?.[0] || 'F';
  const frog = featureStatus?.frog;
  const showFrog = frog?.enabled === true;
  const frogPercent = frog?.requiredSeconds > 0 ? Math.min(100, Math.round(frog.trackedSeconds / frog.requiredSeconds * 100)) : 0;

  const markup = `
    <header class="topbar">
      <div class="brand"><span class="brand-mark">${icon('lock')}</span><div><strong>FocusLock</strong><small>Website tracking</small></div></div>
      <div class="header-actions">
        <button class="icon-button" id="sync" aria-label="Sync now" title="Sync now" ${busy || !signedIn ? 'disabled' : ''}>${icon('refresh')}</button>
        <button class="avatar" id="account" aria-label="${signedIn || accountError ? 'Account menu' : 'Sign in'}">${authState.user?.imageUrl ? `<img src="${escapeHtml(authState.user.imageUrl)}" alt=""/>` : escapeHtml(initials.toUpperCase())}</button>
      </div>
    </header>

    ${!signedIn && accountError ? '' : !signedIn ? `
      <section class="signin-card">
        <span class="signin-icon">${icon('globe')}</span>
        <div><h1>Keep every device together</h1><p>Sign in with your FocusLock account to sync Chrome time with Android and Windows.</p></div>
        <button class="primary full" id="signin">Sign in to sync</button>
      </section>
    ` : `
      <section class="summary" aria-labelledby="today-heading">
        <div><p class="label" id="today-heading">Screen time today</p><h1>${formatDuration(totalSeconds)}</h1><p class="earned-balance">Focus available <strong>${savedBalance == null ? '—' : formatDuration(savedBalance)}</strong></p></div>
        <p class="summary-meta">${cloud?.lastWarning ? escapeHtml(cloud.lastWarning) : cloud?.summary ? `Across ${cloud?.devices?.length || 1} connected device${(cloud?.devices?.length || 1) === 1 ? '' : 's'}` : 'This browser · sync pending'}</p>
      </section>

      <section class="connections" aria-label="Connection status">
        <article class="connection"><span class="device-icon">${icon('globe')}</span><div><strong>${escapeHtml(browser.title)}</strong><p>${escapeHtml(browser.detail)}</p></div><span class="state ${browser.state}">${browser.state === 'ok' ? 'Connected' : browser.state === 'idle' ? 'Attention' : 'Offline'}</span></article>
        <article class="connection"><span class="device-icon">${icon('phone')}</span><div><strong>${escapeHtml(android.title)}</strong><p>${escapeHtml(android.detail)}</p></div><span class="state ${android.state}">${android.state === 'ok' ? 'Connected' : android.state === 'idle' ? 'Last seen' : 'Not linked'}</span></article>
      </section>
    `}

    ${accountError ? `<p class="error" role="alert">${escapeHtml(accountError)} <button class="text-button" id="account-retry" type="button">Open account settings</button></p>` : ''}

    <section class="current-site">
      <div class="site-heading"><div><p class="label">Current website</p><h2>${escapeHtml(domain || 'Chrome page')}</h2></div><strong>${formatDuration(localSeconds)}</strong></div>
      <div class="progress" role="progressbar" aria-label="Current website share of today" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.min(100, totalSeconds ? Math.round(localSeconds / totalSeconds * 100) : 0)}"><i style="width:${Math.min(100, totalSeconds ? localSeconds / totalSeconds * 100 : 0)}%"></i></div>
      <div class="site-actions">
        <button class="primary" id="block-site" ${!domain ? 'disabled' : ''}>Block this site</button>
        <button class="secondary" id="allow-site" ${!domain ? 'disabled' : ''}>Allow 5 min</button>
      </div>
      ${strictActive ? '<p class="strict-status" role="status">Strict Mode is active. You can add boundaries; existing ones cannot be weakened.</p>' : ''}
    </section>

    ${(isYoutubeUrl(activeUrl) || youtubeRules().length) ? '<section class="yt-channels" id="ytChannelsSection" aria-labelledby="yt-channels-heading"></section>' : ''}

    ${showFrog ? `<section class="frog-card" aria-labelledby="frog-heading">
      <div class="frog-head"><div><p class="label">Eat the Frog · Chrome</p><h2 id="frog-heading">${escapeHtml(frog.frog?.title || 'Choose today’s task')}</h2></div><span class="state ${frog.locked ? 'idle' : 'ok'}">${frog.disabledByDailyFocus ? 'Paused' : frog.locked ? 'Active' : 'Complete'}</span></div>
      <p class="frog-copy">${frog.disabledByDailyFocus ? `Paused after ${formatDuration(frog.dailyFocusSeconds)} of focus today. Your task stays saved.` : frog.frog ? `${formatDuration(frog.trackedSeconds)} of ${formatDuration(frog.requiredSeconds)} focused${frog.tickedOff ? ' · task marked done' : ' · mark done when finished'}` : 'Choose the task you need to finish before opening boundary websites.'}</p>
      ${frog.frog ? `<div class="progress" role="progressbar" aria-label="Frog focus progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${frogPercent}"><i style="width:${frogPercent}%"></i></div>` : ''}
      ${!frog.frog && frog.armed && frog.locked ? `<div class="frog-select"><input id="frogTitleInput" maxlength="200" placeholder="Today’s important task" aria-label="Today’s important task" value="${escapeHtml(frogDraft)}" ${featureBusy ? 'disabled' : ''}><button class="primary" id="frogSelect" ${featureBusy ? 'disabled' : ''}>Choose</button></div>` : ''}
      ${frog.frog ? `<div class="frog-actions">${featureStatus?.timer
        ? `<span class="frog-timer">Focus session running</span><button class="secondary" id="frogTimerFinish" ${featureBusy ? 'disabled' : ''}>Finish session</button>`
        : (frog.locked ? `<button class="primary" id="frogTimerStart" ${featureBusy ? 'disabled' : ''}>Focus ${Math.max(1, Math.ceil((frog.requiredSeconds - frog.trackedSeconds) / 60))} min</button>` : '')}
        <button class="secondary" id="frogDone" ${featureBusy ? 'disabled' : ''}>${frog.tickedOff ? 'Task not finished' : 'Mark task done'}</button></div>` : ''}
    </section>` : ''}

    ${message ? `<p class="feedback" role="status">${escapeHtml(message)}</p>` : ''}
    ${cloud?.error ? `<p class="error" role="alert">Sync paused: ${escapeHtml(cloud.error)}</p>` : ''}

    <footer><button class="text-button" id="settings">Account &amp; sync</button>${signedIn ? '<button class="text-button" id="signout">Sign out</button>' : ''}</footer>
  `;

  if (markup === lastRenderedMarkup) return;
  lastRenderedMarkup = markup;
  app.innerHTML = markup;

  bindEvents(signedIn);
  buildYoutubeSection();
  if (frogInput) {
    const nextInput = document.getElementById('frogTitleInput');
    nextInput?.focus();
    if (frogSelection && Number.isInteger(frogSelection[0]) && Number.isInteger(frogSelection[1])) {
      nextInput?.setSelectionRange(...frogSelection);
    }
  }
}

function flash(text) {
  message = text;
  render();
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => { message = ''; render(); }, 2800);
}

function bindEvents(signedIn) {
  document.getElementById('settings')?.addEventListener('click', () => openAccountPage(signedIn ? 'profile' : 'signin'));
  document.getElementById('account')?.addEventListener('click', () => openAccountPage(signedIn ? 'profile' : 'signin'));
  document.getElementById('signin')?.addEventListener('click', () => openAccountPage('signin'));
  document.getElementById('account-retry')?.addEventListener('click', () => openAccountPage('signin'));
  document.getElementById('signout')?.addEventListener('click', async () => {
    try {
      const result = await chrome.runtime.sendMessage({ type: 'cloudSignOut' });
      if (!result?.ok) throw new Error('Couldn’t confirm sign-out. Try again.');
      authState = { loaded: true, signedIn: false, user: null };
      accountError = '';
      cloud = null;
      render();
    } catch (error) { flash(error?.message || 'Could not sign out.'); }
  });
  document.getElementById('sync')?.addEventListener('click', () => refreshCloud(true));
  document.getElementById('allow-site')?.addEventListener('click', async () => {
    try {
      const result = await chrome.runtime.sendMessage({ type: 'snooze', url: activeUrl, minutes: 5 });
      if (result?.ok !== true) throw new Error(result?.error || 'This site cannot be paused right now.');
      flash('Allowed for 5 minutes.');
    } catch (error) { flash(error?.message || 'Could not allow this website.'); }
  });
  document.getElementById('frogSelect')?.addEventListener('click', () => runFeatureAction({
    type: 'frogSelect', title: document.getElementById('frogTitleInput')?.value || '',
  }, 'Frog task saved.'));
  document.getElementById('frogTimerStart')?.addEventListener('click', () => runFeatureAction({
    type: 'focusTimerStart', minutes: Math.max(1, Math.ceil(((featureStatus?.frog?.requiredSeconds || 60) - (featureStatus?.frog?.trackedSeconds || 0)) / 60)),
  }, 'Focus session started.'));
  document.getElementById('frogTimerFinish')?.addEventListener('click', () => runFeatureAction({ type: 'focusTimerFinish' }, 'Focus progress saved.'));
  document.getElementById('frogDone')?.addEventListener('click', () => runFeatureAction({
    type: 'frogTick', tickedOff: !featureStatus?.frog?.tickedOff,
  }, featureStatus?.frog?.tickedOff ? 'Task marked unfinished.' : 'Task marked done.'));
  document.getElementById('block-site')?.addEventListener('click', async () => {
    if (signedIn) {
      let result;
      try { result = await chrome.runtime.sendMessage({ type: 'setSharedSite', domain, isBlocked: true }); }
      catch (error) { flash(error?.message || 'Could not sync this website.'); return; }
      if (!result?.ok) { flash(result?.error || 'Could not sync this website.'); return; }
      localState = await S.load();
      flash(`Blocked ${domain} on your account`);
      return;
    }
    let outcome = 'blocked';
    try { await S.update((state) => {
      const list = state.lists.find((item) => item.id === 'list_social') || state.lists[0];
      if (!list) { outcome = 'missing'; return state; }
      if (list.lockedUntil > Date.now()) { outcome = 'locked'; return state; }
      if (!list.sites.includes(domain)) list.sites.push(domain);
      list.enabled = true;
      return state;
    });
      if (outcome !== 'blocked') {
        flash(outcome === 'locked' ? 'This block list is frozen and cannot be edited.' : 'Create a block list before blocking this site.');
        return;
      }
      await chrome.runtime.sendMessage({ type: 'refresh' });
      localState = await S.load();
      flash(`Blocked ${domain}`);
    } catch (error) { flash(error?.message || 'Could not block this website.'); }
  });
}

async function runFeatureAction(action, successMessage) {
  if (featureBusy) return;
  featureBusy = true;
  render();
  let feedback = successMessage;
  try {
    const result = await chrome.runtime.sendMessage(action);
    if (!result?.ok) throw new Error(result?.error || 'FocusLock could not save this Frog update.');
    featureStatus = await chrome.runtime.sendMessage({ type: 'featureStatus' });
    localState = await S.load();
  } catch (error) { feedback = error?.message || 'FocusLock could not save this Frog update.'; }
  featureBusy = false;
  message = feedback;
  render();
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => { message = ''; render(); }, 2800);
}

function openAccountPage(view) {
  const url = new URL(chrome.runtime.getURL('options/options.html'));
  url.searchParams.set('account', view);
  chrome.tabs.create({ url: url.href });
  window.close();
}

async function refreshCloud(forceSync) {
  if (!authState.signedIn) return;
  const accountId = authState.user?.id || '';
  busy = true;
  render();
  try {
    const result = await chrome.runtime.sendMessage({ type: 'cloudSnapshot', sync: Boolean(forceSync) });
    if ((authState.user?.id || '') === accountId && authState.signedIn) cloud = result;
  } catch (error) {
    cloud = { error: error?.message || 'Could not reach the background tracker' };
  } finally {
    busy = false;
    render();
  }
}

async function init() {
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeUrl = activeTab?.url || '';
  // Internal browser/extension pages are not blockable websites. Keep the
  // popup useful without exposing the extension id as a fake domain.
  domain = /^https?:\/\//i.test(activeUrl) ? M.domainOf(activeUrl) : '';
  localState = await S.load();
  if (isYoutubeUrl(activeUrl)) {
    const fromUrl = R?.parseYoutubeChannelIdentity?.(activeUrl) || null;
    currentYoutubeChannel = fromUrl;
    // The channel name/avatar may render after the popup opens on a watch
    // page, so retry the content-script probe once before giving up.
    for (let attempt = 0; attempt < 2 && !currentYoutubeChannel; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 450));
      try {
        if (activeTab?.id == null || !chrome.tabs.sendMessage) break;
        const response = await chrome.tabs.sendMessage(activeTab.id, { type: 'getCurrentYoutubeChannel' });
        const fromPage = R?.youtubeChannelIdentityOf?.(response?.channel) || response?.channel || null;
        currentYoutubeChannel = R?.youtubeChannelIdentityOf?.({ ...(fromUrl || {}), ...(fromPage || {}) })
          || fromUrl || fromPage || null;
      } catch (_) { /* content script not running yet — URL identity still applies */ }
    }
  }
  featureStatus = await chrome.runtime.sendMessage({ type: 'featureStatus' }).catch(() => null);
  let authTimeout;
  try {
    const refreshed = await Promise.race([
      chrome.runtime.sendMessage({ type: 'cloudAuthRefresh' }),
      new Promise((_, reject) => { authTimeout = setTimeout(() => reject(new Error('Account connection timed out')), 5000); }),
    ]);
    if (typeof refreshed?.signedIn !== 'boolean' || refreshed.ok === false) throw new Error('Account check failed');
    authState = {
      loaded: true,
      signedIn: Boolean(refreshed?.signedIn),
      user: refreshed?.user || null,
    };
  } catch {
    accountError = 'Couldn’t verify your account. Saved rules may still apply.';
    authState = { loaded: true, signedIn: false, user: null };
  } finally { clearTimeout(authTimeout); }
  renderedAccountId = authState.user?.id || null;
  render();
  if (authState.signedIn) {
    try {
      await refreshCloud(true);
    } catch { accountError = 'Account sync is unavailable. Local tracking and boundaries are still active.'; render(); }
  }
}

chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== 'local' || !changes[S.KEY]) return;
  void Promise.all([S.load(), chrome.runtime.sendMessage({ type: 'featureStatus' }).catch(() => null)])
    .then(([latest, status]) => { localState = latest; featureStatus = status; render(); }).catch(() => {});
});

init().catch((error) => {
  app.innerHTML = `<section class="fatal"><h1>FocusLock couldn't start</h1><p>${escapeHtml(error?.message || error)}</p><p>Rebuild the extension and verify its Clerk configuration.</p></section>`;
});
