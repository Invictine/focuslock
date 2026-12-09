// BlockTube-style YouTube channel filter: pure helper coverage (VM-loaded
// restricted.js, same pattern as restricted.test.mjs) plus store migration.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const context = { self: {}, URL, Set, Object, Array, String, Number };
vm.runInNewContext(fs.readFileSync(new URL('../src/restricted.js', import.meta.url), 'utf8'), context);
const R = context.self.FocusLockRestricted;
// VM-realm objects fail host deepStrictEqual prototype checks; normalize
// through JSON like restricted.test.mjs does for route objects.
const plain = (value) => JSON.parse(JSON.stringify(value));
const UC_A = 'UC' + 'a'.repeat(22);
const UC_B = 'UC' + 'b'.repeat(22);

test('parses channel identity from URLs, hrefs, and bare tokens', () => {
  assert.deepEqual(plain(R.parseYoutubeChannelIdentity('https://www.youtube.com/@MrBeast/videos')), { handle: 'mrbeast' });
  assert.deepEqual(plain(R.parseYoutubeChannelIdentity('@MrBeast')), { handle: 'mrbeast' });
  assert.deepEqual(plain(R.parseYoutubeChannelIdentity('/@some.channel_1')), { handle: 'some.channel_1' });
  assert.deepEqual(plain(R.parseYoutubeChannelIdentity('https://m.youtube.com/@foo/featured')), { handle: 'foo' });
  assert.deepEqual(plain(R.parseYoutubeChannelIdentity(`https://www.youtube.com/channel/${UC_A}`)), { channelId: UC_A });
  assert.deepEqual(plain(R.parseYoutubeChannelIdentity(UC_A)), { channelId: UC_A });
  assert.deepEqual(plain(R.parseYoutubeChannelIdentity('https://www.youtube.com/c/SomeChannel/videos')), { slug: 'somechannel' });
  assert.deepEqual(plain(R.parseYoutubeChannelIdentity('/user/SomeUser')), { slug: 'someuser' });
  assert.deepEqual(plain(R.parseYoutubeChannelIdentity('youtube.com/@schemesless')), { handle: 'schemesless' });
  assert.deepEqual(plain(R.parseYoutubeChannelIdentity('www.youtube.com/channel/' + UC_B + '/about')), { channelId: UC_B });
});

test('rejects non-channel and non-YouTube inputs', () => {
  for (const value of [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/results?search_query=foo',
    'https://www.youtube.com/',
    'https://evil.example/@foo',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://www.youtube.com/channel/UCshort',
    '', '   ', null, undefined, 42, {},
  ]) {
    assert.equal(R.parseYoutubeChannelIdentity(value), null, JSON.stringify(value));
  }
});

test('youtubeRoute gains a channel kind without disturbing feed routes', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(R.routeForUrl('https://www.youtube.com/@Foo/featured'))),
    { site: 'youtube', kind: 'channel', handle: 'foo' });
  assert.deepEqual(JSON.parse(JSON.stringify(R.routeForUrl(`https://www.youtube.com/channel/${UC_A}/videos`))),
    { site: 'youtube', kind: 'channel', channelId: UC_A });
  assert.deepEqual(JSON.parse(JSON.stringify(R.routeForUrl('https://www.youtube.com/c/SomeChannel'))),
    { site: 'youtube', kind: 'channel', slug: 'somechannel' });
  assert.deepEqual(JSON.parse(JSON.stringify(R.routeForUrl('https://www.youtube.com/user/SomeUser/about'))),
    { site: 'youtube', kind: 'channel', slug: 'someuser' });
  assert.equal(R.routeForUrl('https://www.youtube.com/feed/subscriptions').kind, 'home-or-feed');
  assert.equal(R.routeForUrl('https://www.youtube.com/feed/trending').kind, 'home-or-feed');
  assert.equal(R.routeForUrl('https://www.youtube.com/').kind, 'home-or-feed');
});

test('normalizes rules from strings and objects, validating scope', () => {
  assert.deepEqual(plain(R.normalizeYoutubeChannelRule('@Foo')),
    { id: 'ytc_foo', handle: 'foo', scope: 'scroll-only', enabled: true });
  assert.deepEqual(plain(R.normalizeYoutubeChannelRule(UC_A)),
    { id: 'ytc_' + UC_A.toLowerCase(), channelId: UC_A, scope: 'scroll-only', enabled: true });
  assert.deepEqual(plain(R.normalizeYoutubeChannelRule('  Some   Channel ')),
    { id: 'ytc_some-channel', displayName: 'Some Channel', scope: 'scroll-only', enabled: true });
  assert.deepEqual(plain(R.normalizeYoutubeChannelRule({ handle: '@Foo', scope: 'hard', enabled: false })),
    { id: 'ytc_foo', handle: 'foo', scope: 'hard', enabled: false });
  assert.equal(R.normalizeYoutubeChannelRule({ handle: 'foo', scope: 'everything' }).scope, 'scroll-only');
  assert.equal(R.normalizeYoutubeChannelRule({ slug: '@Foo' }).handle, 'foo');
  assert.deepEqual(plain(R.normalizeYoutubeChannelRule({ href: 'https://www.youtube.com/@linked' })),
    { id: 'ytc_linked', handle: 'linked', scope: 'scroll-only', enabled: true });
  assert.equal(R.normalizeYoutubeChannelRule({ id: 'keep-me', handle: 'foo' }).id, 'keep-me');
  for (const bad of [null, undefined, 42, [], {}, { handle: 'not a handle!' }, { channelId: 'UCshort' }, '/just/a/path/with/slashes']) {
    assert.equal(R.normalizeYoutubeChannelRule(bad), null, JSON.stringify(bad));
  }
});

test('normalizes lists with identity dedup and merge', () => {
  assert.equal(R.normalizeYoutubeChannels(['@foo', 'https://www.youtube.com/@FOO', { handle: 'bar' }]).length, 2);
  const merged = R.normalizeYoutubeChannels([
    { handle: 'foo', scope: 'scroll-only' },
    { handle: 'FOO', channelId: UC_A, scope: 'hard', displayName: 'Foo' },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].channelId, UC_A);
  assert.equal(merged[0].displayName, 'Foo');
  assert.equal(merged[0].scope, 'hard', 'hard scope wins when duplicates merge');
  // A handle-only rule and a displayName-only rule cannot be proven the
  // same channel, so both survive; two displayName-only rules do merge.
  assert.equal(R.normalizeYoutubeChannels([{ displayName: 'Foo' }, { handle: 'foo' }]).length, 2);
  assert.equal(R.normalizeYoutubeChannels([{ displayName: 'Foo Bar' }, { displayName: 'foo bar' }]).length, 1);
  assert.deepEqual(plain(R.normalizeYoutubeChannels('nope')), []);
  assert.deepEqual(plain(R.normalizeYoutubeChannels(null)), []);
  const many = R.normalizeYoutubeChannels(Array.from({ length: 600 }, (_, i) => ({ handle: 'chan' + i })));
  assert.equal(many.length, 500);
});

test('identity keys follow channelId > handle > slug > displayName', () => {
  assert.equal(R.youtubeChannelIdentityKey({ channelId: UC_A, handle: 'foo' }), 'id:' + UC_A);
  assert.equal(R.youtubeChannelIdentityKey({ handle: 'Foo', slug: 'bar' }), 'handle:foo');
  assert.equal(R.youtubeChannelIdentityKey({ slug: 'Bar' }), 'slug:bar');
  assert.equal(R.youtubeChannelIdentityKey({ displayName: 'Foo Bar' }), 'name:foo bar');
  assert.equal(R.youtubeChannelIdentityKey({}), '');
});

test('matching uses the strongest shared identifier tier', () => {
  // Both sides carry a channelId: it decides, even when handles agree.
  assert.equal(R.matchesYoutubeChannel({ channelId: UC_A, handle: 'foo' }, { channelId: UC_B, handle: 'foo' }), false);
  assert.equal(R.matchesYoutubeChannel({ channelId: UC_A, handle: 'foo' }, { channelId: UC_A, handle: 'renamed' }), true);
  // Handle-only rule matches a candidate carrying both ids.
  assert.equal(R.matchesYoutubeChannel({ handle: 'foo' }, { channelId: UC_A, handle: 'FOO' }), true);
  assert.equal(R.matchesYoutubeChannel({ handle: 'foo' }, { channelId: UC_A }), false);
  assert.equal(R.matchesYoutubeChannel({ slug: 'SomeChannel' }, { slug: 'somechannel' }), true);
  assert.equal(R.matchesYoutubeChannel({ displayName: 'Foo Bar' }, { displayName: 'foo bar' }), true);
  // displayName fallback applies when the rule has no stronger tier to compare.
  assert.equal(R.matchesYoutubeChannel({ displayName: 'Foo' }, { handle: 'foo', displayName: 'Foo' }), true);
  assert.equal(R.matchesYoutubeChannel({ handle: 'foo' }, { displayName: 'Foo' }), false);
  assert.equal(R.matchesYoutubeChannel({ handle: 'foo' }, null), false);
  assert.equal(R.matchesYoutubeChannel(null, { handle: 'foo' }), false);
});

test('findYoutubeChannelRule honors the enabled flag', () => {
  const rules = [{ handle: 'foo', scope: 'hard', enabled: false }, { handle: 'bar' }];
  assert.equal(R.findYoutubeChannelRule(rules, { handle: 'foo' }), null);
  assert.equal(R.findYoutubeChannelRule(rules, { handle: 'foo' }, { enabledOnly: false }).scope, 'hard');
  assert.equal(R.findYoutubeChannelRule(rules, { handle: 'bar' }).enabled, true);
  assert.equal(R.findYoutubeChannelRule(null, { handle: 'bar' }), null);
});

test('shouldHideChannel hard scope hides on every surface', () => {
  const hard = { handle: 'foo', scope: 'hard' };
  for (const [route, surface] of [
    ['home-or-feed', 'home'], ['home-or-feed', 'subscriptions'], ['search', 'search'],
    ['channel', 'channel'], ['watch', 'watch-current'], ['watch', 'watch-related'],
    ['shorts-video', 'shorts-feed'], ['home-or-feed', 'shorts-shelf'], ['', ''], [null, undefined],
  ]) {
    assert.equal(R.shouldHideChannel(hard, route, surface), true, `${route}/${surface}`);
  }
  assert.equal(R.shouldHideChannel({ ...hard, enabled: false }, 'search', 'search'), false);
  assert.equal(R.shouldHideChannel(null, 'search', 'search'), false);
  assert.equal(R.shouldHideChannel({ scope: 'hard' }, 'search', 'search'), false);
});

test('shouldHideChannel scroll-only hides only passive surfaces', () => {
  const soft = { handle: 'foo', scope: 'scroll-only' };
  // Route-only inference.
  assert.equal(R.shouldHideChannel(soft, 'home-or-feed'), true);
  assert.equal(R.shouldHideChannel(soft, 'shorts-video'), true);
  assert.equal(R.shouldHideChannel(soft, 'search'), false);
  assert.equal(R.shouldHideChannel(soft, 'channel'), false);
  assert.equal(R.shouldHideChannel(soft, 'watch'), false);
  assert.equal(R.shouldHideChannel(soft, 'mystery'), false);
  // Explicit surfaces.
  assert.equal(R.shouldHideChannel(soft, 'home-or-feed', 'subscriptions'), true);
  assert.equal(R.shouldHideChannel(soft, 'home-or-feed', 'trending'), true);
  assert.equal(R.shouldHideChannel(soft, 'home-or-feed', 'shorts-shelf'), true);
  assert.equal(R.shouldHideChannel(soft, 'watch', 'watch-related'), true);
  assert.equal(R.shouldHideChannel(soft, 'watch', 'endscreen'), true);
  assert.equal(R.shouldHideChannel(soft, 'watch', 'watch-current'), false);
  assert.equal(R.shouldHideChannel(soft, 'search', 'search'), false);
  assert.equal(R.shouldHideChannel(soft, 'channel', 'channel'), false);
  assert.equal(R.shouldHideChannel(soft, 'shorts-video', 'shorts-feed'), true);
  // Surface wins over route when both are supplied.
  assert.equal(R.shouldHideChannel(soft, 'search', 'watch-related'), true);
  assert.equal(R.shouldHideChannel(soft, 'home-or-feed', 'search'), false);
  // Route objects may carry the surface.
  assert.equal(R.shouldHideChannel(soft, { kind: 'watch', surface: 'watch-related' }), true);
  assert.equal(R.shouldHideChannel(soft, { kind: 'watch' }), false);
  assert.equal(R.shouldHideChannel({ ...soft, enabled: false }, 'home-or-feed', 'home'), false);
});

test('filter rules and revision are stable and content-sensitive', () => {
  assert.deepEqual(plain(R.youtubeFilterRules([{ handle: 'a', enabled: false }, { handle: 'b' }]).map((r) => r.handle)), ['b']);
  assert.equal(R.youtubeFilterRevision(['@a']), R.youtubeFilterRevision([{ handle: 'a' }]));
  assert.notEqual(R.youtubeFilterRevision(['@a']), R.youtubeFilterRevision([{ handle: 'a', scope: 'hard' }]));
  assert.notEqual(R.youtubeFilterRevision(['@a']), R.youtubeFilterRevision(['@b']));
  assert.match(R.youtubeFilterRevision([]), /^ytc-0-/);
});

async function loadStoreWith(data, { withRestricted }) {
  const ctx = {
    self: {},
    URL, Set, Object, Array, String, Number, JSON, Date, Math,
    chrome: { storage: { local: {
      async get() { return structuredClone(data); },
      async set() {},
    } } },
  };
  vm.createContext(ctx);
  if (withRestricted) {
    vm.runInContext(fs.readFileSync(new URL('../src/restricted.js', import.meta.url), 'utf8'), ctx);
  }
  vm.runInContext(fs.readFileSync(new URL('../src/store.js', import.meta.url), 'utf8'), ctx);
  return ctx.self.FocusLockStore;
}

test('store defaults and migration carry youtubeChannels', async () => {
  const withRestricted = await loadStoreWith({
    'focuslock.v1': {
      youtubeChannels: [
        { handle: '@Foo', scope: 'hard' },
        { handle: 'foo', channelId: UC_A },
        { handle: 'bad handle!', scope: 'hard' },
        42,
        { slug: 'Bar', scope: 'weird', enabled: false },
      ],
    },
  }, { withRestricted: true });
  assert.deepEqual(Array.from(withRestricted.defaultState().youtubeChannels), []);
  const migrated = await withRestricted.load();
  assert.equal(migrated.youtubeChannels.length, 2);
  assert.equal(migrated.youtubeChannels[0].handle, 'foo');
  assert.equal(migrated.youtubeChannels[0].channelId, UC_A, 'duplicate merge enriches the channelId');
  assert.equal(migrated.youtubeChannels[0].scope, 'hard');
  assert.equal(migrated.youtubeChannels[1].enabled, false);
  assert.equal(migrated.youtubeChannels[1].scope, 'scroll-only', 'unknown scope coerces to scroll-only');
});

test('store migration sanitizes youtubeChannels without restricted.js loaded', async () => {
  const bare = await loadStoreWith({
    'focuslock.v1': {
      youtubeChannels: [
        { handle: '@Foo', scope: 'hard' },
        { handle: 'foo' },
        { channelId: 'UCshort' },
        { displayName: 'Some Channel' },
        null,
      ],
    },
  }, { withRestricted: false });
  const migrated = await bare.load();
  assert.equal(migrated.youtubeChannels.length, 2);
  assert.equal(migrated.youtubeChannels[0].scope, 'hard');
  assert.equal(migrated.youtubeChannels[1].displayName, 'Some Channel');
  assert.equal(bare.normalizeYoutubeChannels('nope').length, 0);
});
