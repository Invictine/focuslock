import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const context = { self: {}, URL, Set, Object, Array, String, Number };
vm.runInNewContext(fs.readFileSync(new URL('../src/matcher.js', import.meta.url), 'utf8'), context);
vm.runInNewContext(fs.readFileSync(new URL('../src/restricted.js', import.meta.url), 'utf8'), context);
const restricted = context.self.FocusLockRestricted;
const state = { permanentSites: [], lists: [{ id: 'list_video' }] };

test('maps only supported social and video site domains', () => {
  assert.equal(restricted.siteForUrl('https://www.youtube.com/watch?v=abc'), 'youtube');
  assert.equal(restricted.siteForUrl('https://m.youtube.com/watch?v=abc'), 'youtube');
  assert.equal(restricted.siteForUrl('https://x.com/user/status/1'), 'x');
  assert.equal(restricted.siteForUrl('https://twitter.com/user/status/1'), 'x');
  assert.equal(restricted.siteForUrl('https://reddit.com/'), '');
});

test('only local blacklist/daily-limit and ordinary shared-site blocks can qualify', () => {
  assert.equal(restricted.eligibleBlock('https://youtube.com/',
    { blocked: true, mode: 'blacklist', listId: 'list_video' }, state), 'youtube');
  assert.equal(restricted.eligibleBlock('https://x.com/',
    { blocked: true, mode: 'daily-limit', listId: 'list_video' }, state), 'x');
  assert.equal(restricted.eligibleBlock('https://x.com/',
    { blocked: true, mode: 'blacklist', listId: '__shared', reason: 'account' }, state), 'x');
  assert.equal(restricted.eligibleBlock('https://youtube.com/',
    { blocked: true, mode: 'earned-time', listId: '__shared', reason: 'manual' }, state), 'youtube');
  for (const verdict of [
    { blocked: true, mode: 'permanent', listId: '__permanent', reason: 'permanent' },
    { blocked: true, mode: 'frog', listId: '__frog' },
    { blocked: true, mode: 'nuclear', listId: '__nuclear' },
    { blocked: true, mode: 'whitelist', listId: 'list_focus' },
    { blocked: true, mode: 'schedule', listId: 'schedule-1' },
    { blocked: true, mode: 'daily-limit', listId: 'group:work' },
    { blocked: true, mode: 'daily-limit', listId: '__global_daily_cap' },
    { blocked: true, mode: 'blacklist', listId: 'list_video', reason: 'frozen-lock' },
    { blocked: true, mode: 'blacklist', listId: 'list_video', reason: 'schedule:timer' },
    { blocked: true, mode: 'blacklist', listId: '__shared', reason: 'manual' },
    { blocked: false }
  ]) assert.equal(restricted.eligibleBlock('https://youtube.com/', verdict, state), false);
  assert.equal(restricted.eligibleBlock('https://youtube.com/',
    { blocked: true, mode: 'blacklist', listId: 'list_video' },
    { ...state, permanentSites: ['youtube.com'] }), false);
});

test('rejects malformed or unversioned local browsing policy snapshots', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.normalizePolicy({ sites: ['youtube', 'x'], revision: 'r7' }))),
    { sites: ['youtube', 'x'], revision: 'r7' });
  for (const policy of [null, [], { sites: ['reddit'], revision: 'r1' },
    { sites: ['youtube', 'youtube', 'x'], revision: 'r1' }, { sites: ['x'], revision: '' }]) {
    assert.equal(restricted.normalizePolicy(policy), null);
  }
});

test('candidate and media URL validation rejects arbitrary documents and hosts', () => {
  assert.equal(restricted.validResult({ id: 'video-1', title: 'A useful video', grant: 'opaque' }, 'youtube'), true);
  assert.equal(restricted.validResult({ id: 'video-1', title: 'A useful video' }, 'youtube'), false);
  assert.equal(restricted.candidateUrl('abcdefghijk', 'youtube'), 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.equal(restricted.candidateUrl('12345', 'x'), 'https://x.com/i/status/12345');
  assert.equal(restricted.candidateUrl('bad', 'youtube'), '');
  assert.equal(restricted.mediaUrl('https://rr1.googlevideo.com/media?id=1', 'youtube'), 'https://rr1.googlevideo.com/media?id=1');
  assert.equal(restricted.mediaUrl('https://googlevideo.com/media?id=1', 'youtube'), '');
  assert.equal(restricted.mediaUrl('https://youtube.com/watch?v=1', 'youtube'), '');
  assert.equal(restricted.mediaUrl('https://evilgooglevideo.com/a', 'youtube'), '');
  assert.equal(restricted.mediaUrl('http://video.twimg.com/a', 'x'), '');
  assert.equal(restricted.mediaUrl('https://video.twimg.com/a', 'x'), 'https://video.twimg.com/a');
});
