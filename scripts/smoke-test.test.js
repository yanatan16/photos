import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resultLine, runChecks, runUntilHealthy } from './smoke-test.js';

const SITE = 'https://site.example';

const PAGE = '<html><head><script type="module" crossorigin src="/assets/index-abc.js"></script></head>'
  + '<body><div id="root"></div></body></html>';

// The cover is on the public photo host, which the check must swap for the site
// being tested.
const COVER = 'https://photos.example/fall-2026/.thumbnails/DSCF4036%201.jpg';

const LIST = { albums: [{ id: 'fall-2026', cover: COVER }, { id: 'nuvania', cover: COVER }] };
const SUMMARY = { albums: [{ id: 'fall-2026' }, { id: 'nuvania' }] };

const healthy = () => ({
  '/': { body: PAGE, type: 'text/html' },
  '/assets/index-abc.js': { body: 'js', type: 'text/javascript' },
  '/data/photos.json': { body: JSON.stringify(LIST), type: 'application/json' },
  '/albums.json': { body: JSON.stringify(SUMMARY), type: 'application/json' },
  '/fall-2026/.thumbnails/DSCF4036%201.jpg': { body: 'jpeg', type: 'image/jpeg' },
});

// What CloudFront answers for an object it may not read or cannot find.
const fakeFetch = (routes, requests = []) => async (url) => {
  const { origin, pathname } = new URL(url);
  requests.push(String(url));
  const route = origin === SITE ? routes[pathname] : undefined;
  if (route instanceof Error) throw route;
  const { status = 200, body = '', type = 'application/xml' } = route ?? { status: 403 };
  return new Response(body, { status, headers: { 'content-type': type } });
};

const NAMES = ['home page', 'app script', 'no admin code', 'photo list', 'album summary', 'album cover', 'private files'];

const failed = async (changes) => {
  const results = await runChecks(SITE, fakeFetch({ ...healthy(), ...changes }));
  return results.filter(result => !result.ok).map(result => result.name);
};

const json = (value) => ({ body: JSON.stringify(value), type: 'application/json' });

test('a healthy site passes every check', async () => {
  const results = await runChecks(SITE, fakeFetch(healthy()));

  assert.deepEqual(results.map(result => result.name), NAMES);
  assert.deepEqual(results.filter(result => !result.ok), []);
});

test('requests the cover path from the site under test, with %20 intact', async () => {
  const requests = [];
  await runChecks(`${SITE}/`, fakeFetch(healthy(), requests));

  assert.ok(requests.includes(`${SITE}/fall-2026/.thumbnails/DSCF4036%201.jpg`), requests.join('\n'));
});

test('encodes a cover path that has a literal space', async () => {
  const list = { albums: [{ cover: 'https://photos.example/fall-2026/.thumbnails/DSCF4036 1.jpg' }, {}] };

  assert.deepEqual(await failed({ '/data/photos.json': json(list) }), []);
});

test('a cover path starting with two slashes stays on the site', async () => {
  const requests = [];
  const list = { albums: [{ cover: 'https://photos.example//elsewhere.example/a.jpg' }, {}] };
  await runChecks(SITE, fakeFetch({ ...healthy(), '/data/photos.json': json(list) }, requests));

  assert.ok(requests.every(url => new URL(url).origin === SITE), requests.join('\n'));
});

const BROKEN = [
  ['home page', 'it is not 200', { '/': { status: 500, body: PAGE } }],
  ['home page', 'it has no root element', { '/': { body: PAGE.replace('<div id="root"></div>', '') } }],
  ['app script', 'it is missing', { '/assets/index-abc.js': { status: 403 } }],
  ['photo list', 'it is not 200', { '/data/photos.json': { status: 500, body: JSON.stringify(LIST) } }],
  ['album summary', 'it is not 200', { '/albums.json': { status: 403, body: JSON.stringify(SUMMARY) } }],
  ['album summary', 'its count differs', { '/albums.json': json({ albums: [{}] }) }],
  ['album summary', 'it is not JSON', { '/albums.json': { body: 'oops' } }],
  ['album cover', 'it is missing', { '/fall-2026/.thumbnails/DSCF4036%201.jpg': { status: 403 } }],
  ['album cover', 'it is not an image', {
    '/fall-2026/.thumbnails/DSCF4036%201.jpg': { body: PAGE, type: 'text/html' },
  }],
  ['private files', 'the camera cache is readable', { '/exif-cache.json': json({}) }],
  ['private files', 'the request never completes', { '/exif-cache.json': new Error('timed out') }],
];

for (const [name, why, changes] of BROKEN) {
  test(`only the ${name} check fails when ${why}`, async () => {
    assert.deepEqual(await failed(changes), [name]);
  });
}

test('a home page with no script fails both checks of the script', async () => {
  // With nothing to read, the site cannot be said to be free of admin code.
  assert.deepEqual(await failed({ '/': { body: '<div id="root"></div>' } }), ['app script', 'no admin code']);
});

test('fails when the app script contains photos-admin', async () => {
  const script = { body: 'fetch(a,{headers:{"X-Client":"photos-admin"}})', type: 'text/javascript' };

  assert.deepEqual(await failed({ '/assets/index-abc.js': script }), ['no admin code']);
});

test('requests the app script once for both of its checks', async () => {
  const requests = [];
  await runChecks(SITE, fakeFetch(healthy(), requests));

  assert.equal(requests.filter(url => url === `${SITE}/assets/index-abc.js`).length, 1);
});

const MALFORMED = [
  ['is not JSON', { body: '<html>' }],
  ['is null', json(null)],
  ['has no albums array', json({ albums: 'none' })],
  ['has no albums', json({ albums: [] })],
];

for (const [why, response] of MALFORMED) {
  test(`fails with a reason, without crashing, when the list ${why}`, async () => {
    const results = await runChecks(SITE, fakeFetch({ ...healthy(), '/data/photos.json': response }));
    const bad = results.filter(result => !result.ok);

    assert.deepEqual(bad.map(result => result.name), ['photo list', 'album summary', 'album cover']);
    for (const result of bad) assert.doesNotMatch(result.detail, /Cannot read prop/);
  });
}

for (const [why, album] of [['missing', null], ['relative', { cover: 'a/b.jpg' }], ['absent', {}]]) {
  test(`fails the cover check when the first cover is ${why}`, async () => {
    const results = await runChecks(SITE, fakeFetch({ ...healthy(), '/data/photos.json': json({ albums: [album, {}] }) }));
    const bad = results.filter(result => !result.ok);

    assert.deepEqual(bad.map(result => result.name), ['album cover']);
    assert.match(bad[0].detail, /cover/);
  });
}

const coverLine = async (changes = {}) => {
  const results = await runChecks(SITE, fakeFetch({ ...healthy(), ...changes }));
  return resultLine(results.find(result => result.name === 'album cover'));
};

test('names the host the list points at, whether the cover check passes or fails', async () => {
  assert.match(await coverLine(), /^ok .*photos\.example/);
  assert.match(
    await coverLine({ '/fall-2026/.thumbnails/DSCF4036%201.jpg': { status: 403 } }),
    /^FAIL .*returned 403.*photos\.example/,
  );
});

// ── retries ───────────────────────────────────────────────────────────────────

const PASS = [{ name: 'home page', ok: true }];
const FAIL = [{ name: 'home page', ok: false }];

const scripted = (...outcomes) => {
  const calls = { checks: 0, sleeps: [] };
  return {
    calls,
    check: async () => outcomes[Math.min(calls.checks++, outcomes.length - 1)],
    sleep: async (ms) => { calls.sleeps.push(ms); },
  };
};

test('retries while a deploy is settling, then passes', async () => {
  const { calls, check, sleep } = scripted(FAIL, FAIL, PASS);

  assert.deepEqual(await runUntilHealthy(check, { attempts: 4, delayMs: 10, sleep }), PASS);
  assert.equal(calls.checks, 3);
  assert.deepEqual(calls.sleeps, [10, 10]);
});

test('gives up after the last attempt and returns the failures', async () => {
  const { calls, check, sleep } = scripted(FAIL);

  assert.deepEqual(await runUntilHealthy(check, { attempts: 3, delayMs: 10, sleep }), FAIL);
  assert.equal(calls.checks, 3);
  assert.equal(calls.sleeps.length, 2);
});

test('stops retrying once the overall time is up', async () => {
  const { calls, check, sleep } = scripted(FAIL);

  await runUntilHealthy(check, { attempts: 3, delayMs: 10, sleep, signal: AbortSignal.abort() });
  assert.equal(calls.checks, 1);
});

const CUT_OFF = [{ name: 'home page', ok: false, detail: 'The operation was aborted due to timeout' }];

test('an attempt cut off by the deadline does not hide the results before it', async () => {
  const deadline = new AbortController();
  const { calls, check, sleep } = scripted(FAIL, CUT_OFF);
  const run = async () => {
    if (calls.checks === 1) deadline.abort();
    return check();
  };

  assert.equal(await runUntilHealthy(run, { attempts: 5, delayMs: 10, sleep, signal: deadline.signal }), FAIL);
  assert.equal(calls.checks, 2);
});

test('does not start another attempt when the deadline expires during the pause', async () => {
  const deadline = new AbortController();
  const { calls, check } = scripted(FAIL, CUT_OFF);
  const sleep = async () => deadline.abort();

  assert.equal(await runUntilHealthy(check, { attempts: 5, delayMs: 10, sleep, signal: deadline.signal }), FAIL);
  assert.equal(calls.checks, 1);
});
