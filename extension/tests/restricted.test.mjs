import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const context = { self: {}, URL, Set, Object, Array, String, Number };
vm.runInNewContext(fs.readFileSync(new URL('../src/matcher.js', import.meta.url), 'utf8'), context);
vm.runInNewContext(fs.readFileSync(new URL('../src/restricted.js', import.meta.url), 'utf8'), context);
const restricted = context.self.FocusLockRestricted;
const state = {
  cloudAccountId: 'account-1',
  cloudSites: [
    { domain: 'youtube.com', isBlocked: true },
    { domain: 'x.com', isBlocked: true },
  ],
  permanentSites: [],
  lists: [{ id: 'list_video', sites: ['youtube.com', 'x.com'] }],
};

test('maps only supported social and video site domains', () => {
  assert.equal(restricted.siteForUrl('https://www.youtube.com/watch?v=abc'), 'youtube');
  assert.equal(restricted.siteForUrl('https://m.youtube.com/watch?v=abc'), 'youtube');
  assert.equal(restricted.siteForUrl('https://youtu.be/dQw4w9WgXcQ'), 'youtube');
  assert.equal(restricted.siteForUrl('https://accounts.youtube.com/RotateCookies'), '');
  assert.equal(restricted.siteForUrl('https://x.com/user/status/1'), 'x');
  assert.equal(restricted.siteForUrl('https://twitter.com/user/status/1'), 'x');
  assert.equal(restricted.siteForUrl('https://reddit.com/'), '');
});

test('routes YouTube and X URLs into search, video, auth, or home-or-feed', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://www.youtube.com/'))),
    { site: 'youtube', kind: 'home-or-feed' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://www.youtube.com/feed/subscriptions'))),
    { site: 'youtube', kind: 'home-or-feed' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://www.youtube.com/results?search_query=calculus'))),
    { site: 'youtube', kind: 'search', query: 'calculus' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'))),
    { site: 'youtube', kind: 'watch', id: 'dQw4w9WgXcQ' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ'))),
    { site: 'youtube', kind: 'shorts-video', id: 'dQw4w9WgXcQ', watchUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://youtu.be/dQw4w9WgXcQ'))),
    { site: 'youtube', kind: 'shorts-video', id: 'dQw4w9WgXcQ', watchUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://x.com/home'))),
    { site: 'x', kind: 'home-or-feed' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://x.com/i/flow/login'))),
    { site: 'x', kind: 'auth' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://x.com/search?q=calculus%20filter%3Avideos'))),
    { site: 'x', kind: 'search', query: 'calculus filter:videos' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://x.com/user/status/1859220569262694787'))),
    { site: 'x', kind: 'status', id: '1859220569262694787' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://x.com/user/status/1859220569262694787/video/1'))),
    { site: 'x', kind: 'status', id: '1859220569262694787' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://x.com/user/status/1859220569262694787/photo/1'))),
    { site: 'x', kind: 'status', id: '1859220569262694787' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://x.com/i/web/status/1859220569262694787/video/1'))),
    { site: 'x', kind: 'status', id: '1859220569262694787' });
  assert.deepEqual(JSON.parse(JSON.stringify(restricted.routeForUrl('https://x.com/user/status/1859220569262694787/quotes'))),
    { site: 'x', kind: 'home-or-feed' });
});

test('sanitizes bounded review candidates for AI topic checks', () => {
  const cleaned = restricted.sanitizeCandidates([
    { id: 'bad', title: 'Bad ID', description: '' },
    { id: 'dQw4w9WgXcQ', title: '  Calc\nLesson 1  ', description: 'Limits\tintro' },
    { id: 'dQw4w9WgXcQ', title: 'Duplicate', description: '' },
    { id: 'abcdefghijk', title: '   ', description: '' },
    { id: '12345678901', title: 'Two', description: '' },
    { id: '12345678902', title: 'Three', description: '' },
    { id: '12345678903', title: 'Four', description: '' },
    { id: '12345678904', title: 'Five', description: '' },
  ], 'youtube');
  assert.equal(cleaned.length, 4);
  assert.equal(cleaned[0].id, 'dQw4w9WgXcQ');
  assert.equal(cleaned[0].title, 'Calc Lesson 1');
  assert.equal(cleaned[0].description, 'Limits intro');
  assert.equal(cleaned[3].id, '12345678903');
});

test('only ordinary account-enabled shared-site blocks can qualify', () => {
  assert.equal(restricted.eligibleBlock('https://x.com/',
    { blocked: true, mode: 'blacklist', listId: '__shared', reason: 'account' }, state), 'x');
  assert.equal(restricted.eligibleBlock('https://youtube.com/',
    { blocked: true, mode: 'earned-time', listId: '__shared', reason: 'manual' }, state), 'youtube');
  // Local Chrome lists are not account blocks and must not trigger restricted mode.
  assert.equal(restricted.eligibleBlock('https://youtube.com/',
    { blocked: true, mode: 'blacklist', listId: 'list_video' }, state), false);
  assert.equal(restricted.eligibleBlock('https://x.com/',
    { blocked: true, mode: 'daily-limit', listId: 'list_video' }, state), false);
  // Account must actually have the site block turned on and be signed in.
  assert.equal(restricted.eligibleBlock('https://x.com/',
    { blocked: true, mode: 'blacklist', listId: '__shared', reason: 'account' },
    { ...state, cloudSites: [{ domain: 'x.com', isBlocked: false }, { domain: 'youtube.com', isBlocked: true }] }), false);
  assert.equal(restricted.eligibleBlock('https://youtube.com/',
    { blocked: true, mode: 'earned-time', listId: '__shared', reason: 'manual' },
    { ...state, cloudSites: [{ domain: 'youtube.com', isBlocked: false }] }), false);
  assert.equal(restricted.eligibleBlock('https://youtube.com/',
    { blocked: true, mode: 'earned-time', listId: '__shared', reason: 'manual' },
    { ...state, cloudAccountId: '' }), false);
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
    { blocked: true, mode: 'blacklist', listId: '__shared', reason: 'account' },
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
