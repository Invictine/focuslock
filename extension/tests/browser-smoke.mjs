// Real unpacked MV3 extension in a disposable Chromium profile. This verifies
// package loading, local boundary persistence/enforcement, and the compact UI.
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const out = path.join(root, 'build', 'extension-verification');
await mkdir(out, { recursive: true });
const server = createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>FocusLock test</title><h1>Local test website</h1>'); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const site = `http://127.0.0.1:${server.address().port}/`;
const extension = path.join(root, 'build', 'extension-unpacked');
let context;
const checks = [];
try {
  context = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).hostname;
  const errors = [];
  const account = await context.newPage();
  account.on('pageerror', error => errors.push(error.message));
  await account.goto(`chrome-extension://${id}/options/options.html?account=signin`);
  await account.locator('#accountSignIn').waitFor({ state: 'visible' });
  assert.equal(await account.locator('#tab-stats, #tab-blocks, #tab-strict, #tab-settings').count(), 0);
  assert.equal(await account.locator('#accountDevicesCard').isHidden(), true);
  assert.deepEqual(await account.locator('script').evaluateAll(nodes => nodes.map(node => new URL(node.src).pathname)),
    ['/dist/options-auth.js'], 'Account page loads only the authentication and sync controller');
  await account.screenshot({ path: path.join(out, 'extension-account.png'), fullPage: true });
  checks.push('Packaged extension opens the compact persistent account page without dashboard assets');
  for (const url of ['https://www.youtube.com/', 'https://x.com/home', 'https://reddit.com/']) {
    const verdict = await account.evaluate(url => chrome.runtime.sendMessage({ type: 'verdict', url }), url);
    assert.equal(verdict.blocked, false, 'No default block for ' + url);
    assert.equal(verdict.restrictedSite, '');
  }
  checks.push('Signed-out install leaves YouTube, X, and Reddit unrestricted');

  await worker.evaluate(async () => {
    const state = await ensureState();
    state.settings.idleTimeoutSec = 3600;
    state.lists = [{ id: 'smoke', name: 'Browser test', enabled: true, alwaysOn: true,
      mode: 'blacklist', sites: ['127.0.0.1'], exceptions: [], dailyLimitMin: 0, lockedUntil: 0 }];
    await FocusLockStore.save(state);
  });
  await account.evaluate(() => chrome.runtime.sendMessage({ type: 'refresh' }));
  const popup = await context.newPage();
  popup.on('pageerror', error => errors.push(error.message));
  await popup.goto(`chrome-extension://${id}/popup/popup.html`);
  await popup.locator('#block-site').waitFor({ state: 'visible' });
  assert.equal(await popup.locator('[data-open-tab], #dashboard').count(), 0, 'Popup does not offer dashboard navigation');
  assert.equal(await popup.locator('#block-site').isVisible(), true, 'Quick block control remains in the popup');
  await popup.screenshot({ path: path.join(out, 'extension-popup.png'), fullPage: true });
  checks.push('Popup keeps current-site tracking and quick block controls without dashboard links');

  const website = await context.newPage();
  let blocked = false;
  for (let attempt = 0; attempt < 6; attempt++) {
    await website.goto(site).catch(error => { if (!/ERR_ABORTED|interrupted/.test(error.message)) throw error; });
    await website.bringToFront();
    try { await website.waitForURL(`chrome-extension://${id}/blocked/blocked.html**`, { timeout: 3000, waitUntil: 'commit' }); blocked = true; break; }
    catch (error) {
      // The redirect can abort/detach the just-loaded frame before
      // waitForURL registers (ERR_ABORTED); poll the URL briefly before retrying.
      await website.waitForTimeout(1000).catch(() => {});
      if ((website.url() || '').includes('/blocked/blocked.html')) { blocked = true; break; }
      if (attempt === 5) throw error;
    }
  }
  assert.equal(blocked, true, 'Packaged worker eventually redirects the HTTP navigation');
  await website.locator('#blockedUrl').waitFor();
  assert.match(await website.locator('#dashboard').textContent(), /Account & sync/);
  checks.push('Real HTTP navigation is blocked and the block page keeps its controls');
  await website.screenshot({ path: path.join(out, 'blocked.png'), fullPage: true });

  const restricted = await context.newPage();
  restricted.on('pageerror', error => errors.push(error.message));
  await restricted.goto(`chrome-extension://${id}/restricted/restricted.html?url=${encodeURIComponent('https://www.youtube.com/watch?v=abcdefghijk')}`);
  await restricted.locator('#status').waitFor();
  await restricted.getByText('This boundary does not allow restricted browsing.').waitFor();
  assert.equal(new URL(restricted.url()).pathname, '/restricted/restricted.html');
  assert.equal(await restricted.locator('.result').count(), 0, 'Direct extension navigation cannot expose video results for an unblocked source site');
  assert.equal(await restricted.locator('#player').isHidden(), true, 'No player is available before current policy and candidate approval');
  assert.equal(await restricted.locator('a').evaluateAll(links => links.some(link => new URL(link.href).origin !== location.origin)), false,
    'The restricted page has no external navigation links');
  checks.push('Direct restricted-page navigation stays inside FocusLock and fails closed when the source site is not blocked');
  await restricted.close();

  const permanent = await context.newPage();
  await permanent.goto(`chrome-extension://${id}/blocked/blocked.html?url=${encodeURIComponent('https://www.youtube.com/')}&mode=permanent&list=Permanent`);
  assert.equal(await permanent.locator('#restrictedCta').isHidden(), true, 'Permalock never offers restricted browsing');
  await permanent.close();
  checks.push('Permalock block pages never expose the restricted-browsing entry point');

  assert.equal(await worker.evaluate(async () => (await FocusLockStore.load()).lists[0].id), 'smoke', 'Boundary settings remain persisted');

  // Exercise policy transitions through the packaged background worker, with
  // no dashboard UI involved.
  await worker.evaluate(async () => {
    const state = await ensureState();
    state.lists = [];
    state.stats = {};
    state.leisureStats = {};
    state.cloudSites = [{ domain: '127.0.0.1', isBlocked: true }];
    state.cloudSitesLoaded = true;
    state.cloudSitesSyncedAt = Date.now();
    state.cloudPolicy = { state: { creditBalanceSeconds: 8, lastResetDate: FocusLockStore.todayKey(), totalScrollSecondsToday: 0 }, groups: [], limits: [], schedules: [] };
    state.cloudLeisureBaseline = {};
    await FocusLockStore.save(state);
  });
  await account.evaluate(() => chrome.runtime.sendMessage({ type: 'refresh' }));
  const earned = await context.newPage();
  await earned.goto(site);
  await earned.bringToFront();
  await earned.locator('h1').waitFor();
  await earned.waitForURL(`chrome-extension://${id}/blocked/blocked.html**`, { timeout: 15000, waitUntil: 'commit' });
  assert.equal(new URL(earned.url()).searchParams.get('mode'), 'earned-time');
  const spent = await worker.evaluate(async () => (await FocusLockStore.load()).leisureStats[FocusLockStore.todayKey()]?.['127.0.0.1'] || 0);
  assert.ok(spent > 0 && spent < 10, `Expected earned time to be persisted, received ${spent}`);
  checks.push('Cached earned time permits a shared site briefly, records the spend, then blocks it');
  await earned.close();

  await worker.evaluate(async () => {
    const state = await ensureState();
    state.leisureStats = {};
    state.cloudPolicy.state.creditBalanceSeconds = 60;
    state.cloudPolicy.groups = [{ groupId: 'smoke-cap', name: 'Smoke cap', limitEnabled: true, dailyLimitMinutes: 1,
      members: [{ targetKind: 'app', targetKey: 'phone.test', targetLabel: 'Phone test' }, { targetKind: 'website', targetKey: '127.0.0.1', targetLabel: 'Browser test' }] }];
    state.cloudUsage = { date: FocusLockStore.todayKey(), groups: [{ groupId: 'smoke-cap', trackedSeconds: 59 }], targets: [] };
    state.cloudUsageBaseline = {};
    await FocusLockStore.save(state);
  });
  await account.evaluate(() => chrome.runtime.sendMessage({ type: 'refresh' }));
  const cappedVerdict = await account.evaluate(url => chrome.runtime.sendMessage({ type: 'verdict', url }), site);
  assert.equal(cappedVerdict.mode, 'daily-limit');
  const capPause = await account.evaluate(url => chrome.runtime.sendMessage({ type: 'snooze', url }), site);
  assert.equal(capPause.ok, false, 'Merged daily limits cannot be snoozed');
  checks.push('Merged app and website caps block at the cached usage limit and reject snoozes');

  await worker.evaluate(async () => {
    // Use the production writer: a timer maintenance pass may replace mem.state
    // while an independent save waits. Match the live snapshot's account too.
    await featureWrite(state => {
      state.cloudAccountId = 'smoke-account';
      state.cloudPolicy.groups = [];
      state.cloudUsage = { date: FocusLockStore.todayKey(), groups: [], targets: [] };
      state.cloudPolicy.state.creditBalanceSeconds = 60;
      state.leisureStats = {};
      return state;
    });
    await syncCloud('live', { ok: true, signedIn: true, userId: 'smoke-account', isCurrent: async () => true,
      prefs: { strictMode: true, strictEndsAt: Date.now() + 60000 } });
  });
  const funded = await worker.evaluate(async () => verdictFor('http://127.0.0.1/', await ensureState()));
  assert.equal(funded.blocked, false, `Strict Mode does not itself block an earned-time site: ${JSON.stringify(funded)}`);
  await worker.evaluate(async () => {
    const state = await ensureState(); state.cloudPolicy.state.creditBalanceSeconds = 0; state.leisureStats = {}; state.snoozes = {};
    await FocusLockStore.save(state); mem.state = state;
  });
  const strictPause = await account.evaluate(url => chrome.runtime.sendMessage({ type: 'snooze', url }), site);
  assert.equal(strictPause.ok, true, 'Strict Mode still permits a zero-credit site pause');
  await worker.evaluate(async () => { await FocusLockStore.update(state => { state.snoozes = {}; return state; }); mem.state = await FocusLockStore.load(); });
  await context.setOffline(true);
  const offlineVerdict = await account.evaluate(url => chrome.runtime.sendMessage({ type: 'verdict', url }), site);
  assert.equal(offlineVerdict.blocked, true, 'Cached boundary policy still blocks offline');
  await context.setOffline(false);
  checks.push('Synced Strict Mode leaves site access policy intact, preserves zero-credit snoozes, and cached rules enforce offline');

  await worker.evaluate(async () => {
    await featureWrite(state => {
      state.strictMode = false; state.strictEndsAt = 0; state.cloudPrefs = { strictMode: false, strictEndsAt: 0 };
      state.cloudPolicy = null; state.cloudSites = []; state.permanentSites = [];
      state.browserFrog = self.FocusLockFeatures.frogState({ enabled: false });
      state.focusTimer = null; state.snoozes = {};
      return state;
    });
  });
  const frogConfig = await account.evaluate(() => chrome.runtime.sendMessage({ type: 'frogConfigure', enabled: true, requiredMinutes: 1, wakeHour: 0 }));
  assert.equal(frogConfig.ok, true);
  const frogSelect = await account.evaluate(() => chrome.runtime.sendMessage({ type: 'frogSelect', title: 'Read a chapter' }));
  assert.equal(frogSelect.ok, true);
  const frogTimer = await account.evaluate(() => chrome.runtime.sendMessage({ type: 'focusTimerStart', minutes: 1 }));
  assert.equal(frogTimer.ok, true);
  await worker.evaluate(async () => {
    await FocusLockStore.update(state => { state.focusTimer.startedAt = Date.now() - 61000; return state; });
    mem.state = await FocusLockStore.load();
    await maintainFeatures(false);
  });
  const focusedFrog = await account.evaluate(() => chrome.runtime.sendMessage({ type: 'featureStatus' }));
  assert.equal(focusedFrog.timer, null, 'Elapsed background timer is recovered and completed after worker wake');
  assert.ok(focusedFrog.frog.trackedSeconds >= 60);
  const tick = await account.evaluate(() => chrome.runtime.sendMessage({ type: 'frogTick', tickedOff: true }));
  assert.equal(tick.frog.locked, false, 'Frog releases only after focus requirement and task completion');
  checks.push('Browser Frog and focus timer state survive background updates and release only after both requirements pass');

  // Verify default on-site restricted YouTube & X mode (search + video only when blocked by earned-time).
  await worker.evaluate(async () => {
    await FocusLockStore.update(state => {
      state.lists = [];
      state.stats = {};
      state.leisureStats = {};
      state.snoozes = {};
      state.permanentSites = [];
      state.browserFrog = self.FocusLockFeatures.frogState({ enabled: false });
      state.focusTimer = null;
      state.cloudSites = [
        { domain: 'youtube.com', isBlocked: true },
        { domain: 'x.com', isBlocked: true },
      ];
      state.cloudSitesLoaded = true;
      state.cloudSitesSyncedAt = Date.now();
      state.cloudPolicy = {
        state: { creditBalanceSeconds: 0, lastResetDate: FocusLockStore.todayKey(), totalScrollSecondsToday: 0 },
        groups: [], limits: [], schedules: [],
      };
      return state;
    });
    mem.state = await FocusLockStore.load();
  });
  await account.evaluate(() => chrome.runtime.sendMessage({ type: 'refresh' }));

  const ytRestrictedVerdict = await account.evaluate(
    url => chrome.runtime.sendMessage({ type: 'verdict', url }),
    'https://www.youtube.com/',
  );
  assert.equal(ytRestrictedVerdict.blocked, true);
  assert.equal(ytRestrictedVerdict.mode, 'earned-time');
  assert.equal(ytRestrictedVerdict.restrictedSite, 'youtube');
  assert.equal(ytRestrictedVerdict.aiTracking, false);

  const xRestrictedVerdict = await account.evaluate(
    url => chrome.runtime.sendMessage({ type: 'verdict', url }),
    'https://x.com/home',
  );
  assert.equal(xRestrictedVerdict.blocked, true);
  assert.equal(xRestrictedVerdict.mode, 'earned-time');
  assert.equal(xRestrictedVerdict.restrictedSite, 'x');
  assert.equal(xRestrictedVerdict.aiTracking, false);

  await context.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.startsWith('/watch')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><head><title>Rust async tutorial - YouTube</title>
          <style>
            #full-bleed-container { display: flex; width: 100%; height: 360px; }
            #player-full-bleed-container { flex: 1 1 0%; position: relative; }
            #panels-full-bleed-container { width: 400px; flex: 0 0 400px; }
            #movie_player { position: relative; width: 100%; height: 100%; }
          </style>
        </head><body>
          <div id="masthead"><form action="/results"><input name="search_query" value="rust async"></form></div>
          <ytd-watch-flexy video-id="dQw4w9WgXcQ" theater squeezeback full-bleed-player>
            <div id="full-bleed-container">
              <div id="player-full-bleed-container">
                <div id="movie_player">
                  <video class="video-stream html5-main-video" style="position:absolute;left:0;top:0;width:400px;height:225px;"></video>
                </div>
              </div>
              <div id="panels-full-bleed-container"><div id="chat-container"><div id="chat">Chat</div></div></div>
            </div>
            <div id="columns">
              <div id="primary">
                <ytd-watch-metadata><h1>Rust async tutorial</h1><div id="owner"><ytd-channel-name><a href="/@blockedchan">BlockedChan</a></ytd-channel-name></div></ytd-watch-metadata>
                <div id="comments"><div id="contents"><div>Comment</div></div></div>
              </div>
              <div id="secondary"><div id="related"><div id="items"><div>Up next</div></div></div></div>
            </div>
          </ytd-watch-flexy>
          <script>
            window.addEventListener('resize', () => {
              const mp = document.getElementById('movie_player');
              const v = mp && mp.querySelector('video');
              if (mp && v) {
                const r = mp.getBoundingClientRect();
                v.style.width = r.width + 'px';
                v.style.height = r.height + 'px';
                v.style.left = '0px';
              }
            });
          </script>
        </body></html>`,
      });
    }
    if (u.pathname === '/results') {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><head><title>rust async - YouTube</title></head><body>
          <div id="masthead"><form action="/results"><input name="search_query" value="rust async"></form></div>
          <ytd-search><div id="contents">
            <ytd-video-renderer><a id="video-title" href="/shorts/dQw4w9WgXcQ">Rust Async Short</a></ytd-video-renderer>
            <yt-lockup-view-model id="video-lockup"><a href="/watch?v=abcdefghijk"><h3>Modern Lockup Video</h3></a><ytd-channel-name><a href="/@scrollchan">ScrollChan</a></ytd-channel-name></yt-lockup-view-model>
            <yt-lockup-view-model id="blocked-lockup"><a href="/watch?v=abcdefghijk"><h3>Blocked Channel Video</h3></a><ytd-channel-name><a href="/@blockedchan">BlockedChan</a></ytd-channel-name></yt-lockup-view-model>
            <yt-lockup-view-model id="playlist-lockup"><a href="/playlist?list=PL123"><h3>Mix Playlist</h3></a></yt-lockup-view-model>
            <ytd-shelf-renderer><div>People also watched</div></ytd-shelf-renderer>
          </div></ytd-search>
        </body></html>`,
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><html><head><title>YouTube</title></head><body>
        <div id="masthead"><form action="/results"><input name="search_query"></form></div>
        <ytd-browse page-subtype="home"><ytd-rich-grid-renderer><div id="contents"><ytd-rich-item-renderer id="blocked-card"><a href="/watch?v=abcdefghijk">Blocked video</a><ytd-channel-name><a href="/@blockedchan">BlockedChan</a></ytd-channel-name></ytd-rich-item-renderer><ytd-rich-item-renderer id="scroll-card"><a href="/watch?v=abcdefghijk">Scroll video</a><ytd-channel-name><a href="/@scrollchan">ScrollChan</a></ytd-channel-name></ytd-rich-item-renderer><ytd-rich-item-renderer id="good-card"><a href="/watch?v=abcdefghijk">Good video</a><ytd-channel-name><a href="/@goodchan">GoodChan</a></ytd-channel-name></ytd-rich-item-renderer></div></ytd-rich-grid-renderer></ytd-browse>
      </body></html>`,
    });
  });

  await context.route('https://x.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/search') {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><head><title>Search / X</title></head><body>
          <header role="banner"><nav><a data-testid="AppTabBar_Home_Link" href="/home">Home</a><a data-testid="AppTabBar_Explore_Link" href="/explore">Explore</a></nav></header>
          <main role="main">
            <div data-testid="primaryColumn">
              <form role="search"><input data-testid="SearchBox_Search_Input" value="rust"></form>
              <div aria-label="Timeline: Search timeline"><div><div style="height: 2400px;">
                <div data-testid="cellInnerDiv" id="text-cell" style="position: absolute; transform: translateY(0px);">
                  <article data-testid="tweet">
                    <div data-testid="tweetText">Hot take without video</div>
                    <a href="/bob/status/111222333444555666"><time>2h</time></a>
                  </article>
                </div>
                <div data-testid="cellInnerDiv" id="video-cell" style="position: absolute; transform: translateY(600px);">
                  <article data-testid="tweet">
                    <div data-testid="tweetText">Rust memory model walkthrough</div>
                    <a href="/alice/status/987654321098765432"><time>1h</time></a>
                    <div data-testid="videoComponent"><video></video></div>
                  </article>
                </div>
                <div data-testid="cellInnerDiv" id="ad-cell" style="position: absolute; transform: translateY(1200px);">
                  <article data-testid="tweet">
                    <span>Ad</span>
                    <div data-testid="tweetText">Promoted video</div>
                    <a href="/ads/status/555555555555555555"><time>3h</time></a>
                    <div data-testid="videoComponent"><video></video></div>
                  </article>
                </div>
              </div></div></div>
            </div>
            <div data-testid="sidebarColumn"><div data-testid="trend">Trending</div></div>
          </main>
        </body></html>`,
      });
    }
    if (u.pathname.includes('/status/987654321098765432')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><head><title>Post / X</title></head><body>
          <main role="main">
            <div data-testid="primaryColumn">
              <div aria-label="Timeline: Conversation"><div><div>
                <div data-testid="cellInnerDiv" id="focal-cell" style="position: absolute; transform: translateY(0px);">
                  <article data-testid="tweet">
                    <div data-testid="tweetText">Rust memory model walkthrough</div>
                    <a href="/alice/status/987654321098765432"><time>1h</time></a>
                    <div data-testid="videoComponent"><video></video></div>
                  </article>
                </div>
                <div data-testid="cellInnerDiv" id="reply-cell" style="position: absolute; transform: translateY(400px);">
                  <article data-testid="tweet">
                    <div data-testid="tweetText">Distracting reply thread</div>
                    <a href="/carol/status/222333444555666777"><time>30m</time></a>
                  </article>
                </div>
              </div></div></div>
            </div>
            <div data-testid="sidebarColumn">Who to follow</div>
          </main>
        </body></html>`,
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><html><head><title>Home / X</title></head><body>
        <header role="banner"><nav><a data-testid="AppTabBar_Home_Link" href="/home">Home</a><a data-testid="AppTabBar_Explore_Link" href="/explore">Explore</a></nav></header>
        <main role="main">
          <div data-testid="primaryColumn"><div id="home-timeline" aria-label="Timeline: Your Home Timeline"><div>Timeline post</div></div></div>
          <div data-testid="sidebarColumn">
            <div id="search-wrap"><form role="search"><input data-testid="SearchBox_Search_Input" placeholder="Search"></form></div>
            <div data-testid="trend">What is happening</div>
            <div data-testid="UserCell">Who to follow</div>
          </div>
        </main>
        <div data-testid="DMDrawer">Messages</div>
        <div data-testid="GrokDrawer">Grok</div>
      </body></html>`,
    });
  });

  const ytPage = await context.newPage();
  ytPage.on('pageerror', error => errors.push(error.message));
  await ytPage.goto('https://www.youtube.com/');
  await ytPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-restricted') === 'youtube');
  await ytPage.waitForFunction(() => document.querySelectorAll('ytd-browse').length === 0);
  assert.equal(new URL(ytPage.url()).hostname, 'www.youtube.com');
  assert.equal(await ytPage.locator('#focuslock-restricted-panel, #focuslock-x-bar, #focuslock-ai-bar, #focuslock-ai-player-gate').count(), 0,
    'No FocusLock overlays are injected on YouTube');
  assert.equal(await ytPage.locator('html').getAttribute('data-focuslock-pending'), null, 'No full-screen pending veil');
  assert.equal(await ytPage.locator('input[name="search_query"]').first().isVisible(), true, 'YouTube search input remains usable');

  await ytPage.goto('https://www.youtube.com/results?search_query=rust+async');
  await ytPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-route') === 'search');
  await ytPage.waitForFunction(() => document.querySelectorAll('ytd-shelf-renderer, #playlist-lockup').length === 0);
  assert.equal(await ytPage.locator('#video-title').getAttribute('href'), '/watch?v=dQw4w9WgXcQ', 'Shorts search links rewrite to /watch');
  assert.equal(await ytPage.locator('#video-lockup').isVisible(), true, 'Modern video lockup results remain visible');

  await ytPage.goto('https://www.youtube.com/shorts/dQw4w9WgXcQ');
  await ytPage.waitForURL('https://www.youtube.com/watch?v=dQw4w9WgXcQ', { timeout: 10000 });
  await ytPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-route') === 'watch');
  await ytPage.waitForFunction(() => document.querySelectorAll('#secondary, #comments, #panels-full-bleed-container').length === 0);
  assert.equal(await ytPage.locator('#movie_player').isVisible(), true, 'Watch video player remains visible');
  await ytPage.waitForFunction(() => {
    const fb = document.querySelector('#full-bleed-container')?.getBoundingClientRect();
    const pfb = document.querySelector('#player-full-bleed-container')?.getBoundingClientRect();
    const v = document.querySelector('#movie_player video')?.getBoundingClientRect();
    return fb && pfb && v && fb.width > 0 && Math.abs(pfb.width - fb.width) <= 2 && Math.abs(v.width - fb.width) <= 2;
  });

  // Positive earned balance lifts restricted mode cleanly and restores removed DOM on reload.
  await worker.evaluate(async () => {
    await FocusLockStore.update(state => {
      state.cloudPolicy.state.creditBalanceSeconds = 120;
      return state;
    });
    mem.state = await FocusLockStore.load();
  });
  await ytPage.reload();
  await ytPage.waitForFunction(() => !document.documentElement.hasAttribute('data-focuslock-restricted'));
  assert.equal(await ytPage.locator('#secondary').isVisible(), true, 'Sidebar returns when earned balance unlocks YouTube');

  // BlockTube filter-only: positive balance means YouTube is NOT restricted,
  // but channel rules still hide blocked cards and hard watch playback.
  await worker.evaluate(async () => {
    await FocusLockStore.update(state => {
      state.youtubeChannels = [
        { id: 'ytc_blockedchan', handle: 'blockedchan', scope: 'hard', enabled: true },
        { id: 'ytc_scrollchan', handle: 'scrollchan', scope: 'scroll-only', enabled: true },
      ];
      return state;
    });
    mem.state = await FocusLockStore.load();
  });
  await account.evaluate(() => chrome.runtime.sendMessage({ type: 'youtubeChannelsChanged' }));
  await ytPage.goto('https://www.youtube.com/');
  await ytPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-yt-filter') === 'on');
  await ytPage.waitForFunction(() => document.querySelectorAll('#blocked-card, #scroll-card').length === 0);
  assert.equal(await ytPage.locator('html').getAttribute('data-focuslock-restricted'), null,
    'Filter-only mode does not masquerade as restricted mode');
  assert.equal(await ytPage.locator('#good-card').isVisible(), true, 'Unblocked channel card stays visible in filter-only mode');
  assert.equal(await ytPage.locator('ytd-browse').count(), 1, 'Filter-only mode leaves the browse surface in place');

  // Hard rules hide even in search; scroll-only rules intentionally allow it.
  await ytPage.goto('https://www.youtube.com/results?search_query=channels');
  await ytPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-route') === 'search');
  await ytPage.waitForFunction(() => !document.querySelector('#blocked-lockup'));
  assert.equal(await ytPage.locator('#video-lockup').isVisible(), true, 'Scroll-only channel remains visible in search');

  // Hard rules block direct watch playback of their own channel.
  await ytPage.goto('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  await ytPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-yt-filter') === 'on');
  await ytPage.waitForFunction(() => document.querySelectorAll('#movie_player').length === 0);
  assert.equal(await ytPage.locator('#movie_player').count(), 0, 'Hard channel rule removes the watch player');
  checks.push('BlockTube filter-only mode hides hard/scroll channel cards, keeps scroll-only search results, and blocks hard watch playback without restricting YouTube');

  // Restore zero balance and test X restricted mode + Permalock boundary separation.
  await worker.evaluate(async () => {
    await FocusLockStore.update(state => {
      state.cloudPolicy.state.creditBalanceSeconds = 0;
      state.permanentSites = ['youtube.com'];
      return state;
    });
    mem.state = await FocusLockStore.load();
  });
  const ytPermaVerdict = await account.evaluate(
    url => chrome.runtime.sendMessage({ type: 'verdict', url }),
    'https://www.youtube.com/',
  );
  assert.equal(ytPermaVerdict.blocked, true);
  assert.equal(ytPermaVerdict.mode, 'permanent');
  assert.equal(ytPermaVerdict.restrictedSite || '', '', 'Permalock must never downgrade to restricted mode');

  const xPage = await context.newPage();
  xPage.on('pageerror', error => errors.push(error.message));
  await xPage.goto('https://x.com/home');
  await xPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-restricted') === 'x');
  await xPage.waitForFunction(() => document.querySelectorAll('#home-timeline, [data-testid="trend"], [data-testid="UserCell"], [data-testid="DMDrawer"], [data-testid="GrokDrawer"], [data-testid="AppTabBar_Home_Link"]').length === 0);
  assert.equal(new URL(xPage.url()).hostname, 'x.com');
  assert.equal(await xPage.locator('#focuslock-restricted-panel, #focuslock-x-bar, #focuslock-ai-bar, #focuslock-ai-player-gate').count(), 0,
    'No FocusLock overlays are injected on X');
  assert.equal(await xPage.locator('[data-testid="SearchBox_Search_Input"]').isVisible(), true, 'X native search input remains usable on home');
  assert.equal(await xPage.locator('[data-testid="primaryColumn"] [data-testid="cellInnerDiv"], [data-testid="primaryColumn"] article[data-testid="tweet"]').count(), 0,
    'X home feed tweets and cells are removed in addition to CSS hiding');

  // If page scripts clear FocusLock attributes from <html>, the observer restores them.
  await xPage.evaluate(() => { document.documentElement.removeAttribute('data-focuslock-restricted'); });
  await xPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-restricted') === 'x');

  // Simulate React unmounting a FocusLock-removed timeline element during SPA navigation:
  // dom-guard-main.js must absorb the stale removeChild without throwing NotFoundError.
  await xPage.evaluate(() => {
    const primary = document.querySelector('[data-testid="primaryColumn"]');
    const detachedTimeline = document.createElement('div');
    detachedTimeline.setAttribute('data-focuslock-removed', '1');
    primary.removeChild(detachedTimeline);
    history.pushState({}, '', '/search?q=rust');
  });
  await xPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-route') === 'search');

  await xPage.goto('https://x.com/search?q=rust');
  await xPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-route') === 'search');
  await xPage.waitForFunction(() => document.querySelectorAll('#text-cell, #ad-cell, [data-testid="sidebarColumn"]').length === 0);
  assert.equal(await xPage.locator('#video-cell').isVisible(), true, 'X video post remains visible in search');
  assert.equal(await xPage.locator('#video-cell').evaluate((el) => getComputedStyle(el).position), 'relative',
    'X virtualized search layout collapses gaps without blank voids');

  await xPage.goto('https://x.com/alice/status/987654321098765432/video/1');
  await xPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-route') === 'status');
  await xPage.waitForFunction(() => document.querySelectorAll('#reply-cell').length === 0);
  assert.equal(await xPage.locator('#focal-cell').isVisible(), true, 'X status media view keeps focal video post and removes replies');

  // Live unlock (earned balance restored while tab is open) automatically restores removed DOM.
  await worker.evaluate(async () => {
    await featureWrite(state => {
      state.cloudPolicy.state.creditBalanceSeconds = 120;
      return state;
    });
    await recheckWebsites();
  });
  await xPage.waitForFunction(() => document.querySelectorAll('#reply-cell').length === 1 && !document.documentElement.hasAttribute('data-focuslock-restricted'));

  // Verify 2026 x-web layout (TanStack Start + Tailwind: no data-testid, <div data-app-frame-nav>, <main>, <aside>, <article>).
  await worker.evaluate(async () => {
    await FocusLockStore.update(state => {
      state.cloudPolicy.state.creditBalanceSeconds = 0;
      return state;
    });
    mem.state = await FocusLockStore.load();
  });
  await context.unroute('https://x.com/**');
  await context.route('https://x.com/**', async route => {
    const u = new URL(route.request().url());
    const navHtml = `<div data-app-frame-nav="">
      <a aria-label="X" href="/">X</a>
      <a id="xw-home" href="/home">Home</a>
      <a id="xw-explore" href="/explore">Explore</a>
      <a id="xw-notif" href="/notifications">Notifications</a>
      <a id="xw-grok" href="/i/grok">Grok</a>
      <a id="xw-post" href="/compose/post">Post</a>
    </div>`;
    if (u.pathname === '/search') {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body><div data-app-frame="">${navHtml}
          <main>
            <div role="tablist"><a href="/search?q=s">Top</a><a id="xw-people" href="/search?q=s&f=user">People</a></div>
            <div id="xw-video-row" data-href="/alice/status/111222333444555666">
              <article class="flex flex-col gap-1" role="none">
                <a href="/alice/status/111222333444555666">link</a>
                <div lang="en">Systems video</div>
                <svg data-icon="icon-player-play"></svg>
              </article>
            </div>
            <div id="xw-text-row" data-href="/bob/status/777888999000111222">
              <article class="flex flex-col gap-1" role="none">
                <a href="/bob/status/777888999000111222">link</a>
                <div lang="en">Text only</div>
              </article>
            </div>
          </main>
          <aside id="xw-aside">Trends</aside>
        </div></body></html>`,
      });
    }
    if (u.pathname.includes('/status/987654321098765432')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body><div data-app-frame="">${navHtml}
          <main>
            <article id="xw-focal" class="flex flex-col gap-1"><a href="/alice/status/987654321098765432">link</a><video></video></article>
            <div id="xw-reply-row" data-href="/carol/status/222333444555666777">
              <article class="flex flex-col gap-1" role="none"><a href="/carol/status/222333444555666777">reply</a></article>
            </div>
          </main>
          <aside id="xw-aside">Who to follow</aside>
        </div></body></html>`,
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html><html><body><div data-app-frame="">${navHtml}
        <main id="xw-main">
          <div role="tablist"><span>For you</span><span>Following</span></div>
          <div id="xw-post-row" data-href="/alice/status/111222333444555666">
            <article class="flex flex-col gap-1" role="none">For you feed tweet</article>
          </div>
        </main>
        <aside id="xw-aside">
          <section><form aria-label="Search" role="search"><input placeholder="Search"></form></section>
          <section id="xw-news"><h2>Today's News</h2></section>
          <section id="xw-trends"><h2>What's happening</h2></section>
          <section id="xw-follow"><h2>Who to follow</h2></section>
        </aside>
      </div></body></html>`,
    });
  });

  await xPage.goto('https://x.com/home');
  await xPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-restricted') === 'x');
  await xPage.waitForFunction(() => document.querySelectorAll('#xw-home, #xw-notif, #xw-grok, #xw-post, #xw-post-row, #xw-news, #xw-trends, #xw-follow').length === 0);
  assert.equal(await xPage.locator('aside form[role="search"] input').isVisible(), true, 'x-web Search stays usable on /home');
  assert.equal(await xPage.locator('#xw-main').isHidden(), true, 'x-web <main> timeline column is hidden on /home');
  assert.equal(await xPage.locator('#xw-explore').isVisible(), true, 'x-web Explore nav link remains reachable');

  await xPage.goto('https://x.com/search?q=systems');
  await xPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-route') === 'search');
  await xPage.waitForFunction(() => document.querySelectorAll('#xw-text-row, #xw-aside, #xw-people').length === 0);
  assert.equal(await xPage.locator('#xw-video-row').isVisible(), true, 'x-web video search result remains visible');

  await xPage.goto('https://x.com/alice/status/987654321098765432');
  await xPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-route') === 'status');
  await xPage.waitForFunction(() => document.querySelectorAll('#xw-reply-row, #xw-aside').length === 0);
  assert.equal(await xPage.locator('#xw-focal').isVisible(), true, 'x-web focal status post stays visible without replies');

  // Simulate live account updates through the packaged worker. The test
  // profile has no Clerk session, so it can then exercise real sign-out.
  const setBoundaries = isBlocked => worker.evaluate(async enabled => {
    const result = await syncCloud('live', { ok: true, signedIn: true, userId: 'smoke-account',
      isCurrent: async () => true,
      sites: ['x.com', '127.0.0.1'].map(domain => ({ domain, isBlocked: enabled })) });
    if (!result.ok) throw new Error('Live boundary fixture did not apply');
  }, isBlocked);
  await setBoundaries(true);
  await website.waitForURL(`chrome-extension://${id}/blocked/blocked.html**`, { waitUntil: 'commit' });
  await setBoundaries(false);
  await website.waitForURL(site);
  await xPage.locator('#xw-reply-row').waitFor();
  assert.equal(await xPage.locator('html').getAttribute('data-focuslock-restricted'), null);
  await setBoundaries(true);
  await website.waitForURL(`chrome-extension://${id}/blocked/blocked.html**`, { waitUntil: 'commit' });
  await xPage.waitForFunction(() => document.documentElement.getAttribute('data-focuslock-restricted') === 'x'
    && !document.querySelector('#xw-reply-row'));
  checks.push('Turning boundaries off restores the original page and X replies, and turning them on reapplies both restrictions');
  const signedOut = await account.evaluate(() => chrome.runtime.sendMessage({ type: 'cloudSignOut' }));
  assert.equal(signedOut.ok, true);
  await website.waitForURL(site);
  await website.locator('h1').waitFor();
  await xPage.locator('#xw-reply-row').waitFor();
  assert.equal(await xPage.locator('html').getAttribute('data-focuslock-restricted'), null);
  assert.equal(await worker.evaluate(async () => (await FocusLockStore.load()).cloudAccountId), '');
  assert.equal((await account.evaluate(() => chrome.runtime.sendMessage({ type: 'verdict', url: 'https://www.youtube.com/' }))).mode, 'permanent');
  checks.push('Sign-out restores blocked tabs and X replies while retaining Permalock');
  await ytPage.close();
  await xPage.close();
  await context.unroute('https://www.youtube.com/**');
  await context.unroute('https://x.com/**');
  checks.push('Zero-credit YouTube and X remove distracting DOM elements cleanly without overlays while keeping native search/video and Permalock hard-blocked');

  assert.deepEqual(errors, [], 'Popup and account page have no uncaught runtime errors');
  const report = { realExtension: true, signedIn: false, checks, pageErrors: errors,
    limitations: ['A signed-in cross-device round trip requires a real account and Android device.'] };
  await writeFile(path.join(out, 'browser-results.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
}
