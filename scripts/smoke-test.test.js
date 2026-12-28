import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isAlbumId } from './clientAlbumFormat.js';
import { resultLine, runChecks, runUntilHealthy } from './smoke-test.js';

const SITE = 'https://site.example';

// Like Vite's output: code that both pages use is in a chunk of its own.
const pageWith = (script) => `<html><head><script type="module" crossorigin src="${script}"></script>`
  + '<link rel="modulepreload" crossorigin href="/assets/shared-abc.js">'
  + '<link rel="stylesheet" crossorigin href="/assets/shared-abc.css"></head>'
  + '<body><div id="root"></div></body></html>';
const PAGE = pageWith('/assets/index-abc.js');
const CLIENT_PAGE = pageWith('/assets/client-abc.js');

// The cover is on the public photo host, which the check must swap for the site
// being tested.
const COVER = 'https://photos.example/fall-2026/.thumbnails/DSCF4036%201.jpg';

const LIST = { albums: [{ id: 'fall-2026', cover: COVER }, { id: 'nuvania', cover: COVER }] };
const SUMMARY = { albums: [{ id: 'fall-2026' }, { id: 'nuvania' }] };

const js = (body = 'js') => ({ body, type: 'text/javascript' });
const json = (value, status = 200) => ({ status, body: JSON.stringify(value), type: 'application/json' });
const CLIENT_HEADERS = { 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' };
const clientPage = (changes) => ({
  body: CLIENT_PAGE, type: 'text/html', headers: CLIENT_HEADERS, ...changes,
});
const cloudFrontError = (code) => ({
  status: 403, body: `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code></Error>`,
});

const healthy = () => ({
  '/': { body: PAGE, type: 'text/html' },
  '/client/smoke-test': clientPage(),
  '/assets/index-abc.js': js(),
  '/assets/client-abc.js': js(),
  '/assets/shared-abc.js': js(),
  '/data/photos.json': { body: JSON.stringify(LIST), type: 'application/json' },
  '/albums.json': { body: JSON.stringify(SUMMARY), type: 'application/json' },
  '/fall-2026/.thumbnails/DSCF4036%201.jpg': { body: 'jpeg', type: 'image/jpeg' },
  '/p/smoke-test/album.json': cloudFrontError('MissingKey'),
  '/p/smoke-test/view/web/a.jpg': cloudFrontError('MissingKey'),
  '/api/unlock': json({ error: 'wrong' }, 403),
});

// Anything less than a real attempt is refused without looking the album up,
// which would prove nothing.
const assertUnlockAttempt = ({ method, headers, body } = {}) => {
  assert.equal(method, 'POST');
  assert.equal(new Headers(headers).get('content-type'), 'application/json');
  const { id, password } = JSON.parse(body);
  assert.ok(isAlbumId(id), `${id} is not a possible album id`);
  assert.ok(typeof password === 'string' && password.length > 0);
};

// What CloudFront answers for an object it may not read or cannot find.
const fakeFetch = (routes, requests = []) => async (url, options) => {
  const { origin, pathname } = new URL(url);
  requests.push(String(url));
  if (pathname === '/api/unlock') assertUnlockAttempt(options);
  const route = origin === SITE ? routes[pathname] : undefined;
  if (route instanceof Error) throw route;
  const { status = 200, body = '', type = 'application/xml', headers } = route ?? cloudFrontError('AccessDenied');
  return new Response(body, { status, headers: { 'content-type': type, ...headers } });
};

const NAMES = [
  'home page', 'app script', 'client page', 'no admin code', 'photo list', 'album summary', 'album cover',
  'private files', 'private albums', 'unlock',
];

const failed = async (changes) => {
  const results = await runChecks(SITE, fakeFetch({ ...healthy(), ...changes }));
  return results.filter(result => !result.ok).map(result => result.name);
};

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
  ['client page', 'it is not 200', { '/client/smoke-test': clientPage({ status: 500 }) }],
  ['client page', 'it has no root element', {
    '/client/smoke-test': clientPage({ body: CLIENT_PAGE.replace('<div id="root"></div>', '') }),
  }],
  ['client page', 'it has no robots header', {
    '/client/smoke-test': clientPage({ headers: { 'referrer-policy': 'no-referrer' } }),
  }],
  ['client page', 'search engines may list it', {
    '/client/smoke-test': clientPage({ headers: { ...CLIENT_HEADERS, 'x-robots-tag': 'nofollow' } }),
  }],
  ['client page', 'it has no referrer policy', {
    '/client/smoke-test': clientPage({ headers: { 'x-robots-tag': 'noindex' } }),
  }],
  ['client page', 'it tells other sites its address', {
    '/client/smoke-test': clientPage({ headers: { ...CLIENT_HEADERS, 'referrer-policy': 'strict-origin-when-cross-origin' } }),
  }],
  ['client page', 'its script is missing', { '/assets/client-abc.js': { status: 403 } }],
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
  ['private albums', 'an album opens without a cookie', { '/p/smoke-test/album.json': json({ name: 'A', photos: [] }) }],
  ['private albums', 'the request got past CloudFront to S3', {
    '/p/smoke-test/album.json': cloudFrontError('AccessDenied'),
  }],
  ['private albums', 'it is not 403', { '/p/smoke-test/album.json': { ...cloudFrontError('MissingKey'), status: 500 } }],
  ['private albums', 'the request never completes', { '/p/smoke-test/album.json': new Error('timed out') }],
  ['private albums', 'a photo opens without a cookie', {
    '/p/smoke-test/view/web/a.jpg': { body: 'jpeg', type: 'image/jpeg' },
  }],
  ['private albums', 'a request for a photo got past CloudFront to S3', {
    '/p/smoke-test/view/web/a.jpg': cloudFrontError('AccessDenied'),
  }],
  ['unlock', 'a made-up password is accepted', { '/api/unlock': json({ error: 'wrong' }) }],
  ['unlock', 'the reply is for something else', { '/api/unlock': json({ error: 'other' }, 403) }],
  ['unlock', 'the reply is null', { '/api/unlock': json(null, 403) }],
  ['unlock', 'the request never completes', { '/api/unlock': new Error('timed out') }],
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

test('a client page with no script fails only the checks that need it', async () => {
  const page = clientPage({ body: '<div id="root"></div>' });

  assert.deepEqual(await failed({ '/client/smoke-test': page }), ['client page', 'no admin code']);
});

test('a client page that never arrives fails only the checks that need it', async () => {
  assert.deepEqual(await failed({ '/client/smoke-test': new Error('timed out') }), ['client page', 'no admin code']);
});

test('a missing chunk that both pages load fails both of them', async () => {
  assert.deepEqual(await failed({ '/assets/shared-abc.js': { status: 403 } }), ['app script', 'client page']);
});

for (const file of ['/assets/index-abc.js', '/assets/client-abc.js', '/assets/shared-abc.js']) {
  test(`fails, naming the file, when ${file} contains photos-admin`, async () => {
    const changes = { [file]: js('fetch(a,{headers:{"X-Client":"photos-admin"}})') };
    const results = await runChecks(SITE, fakeFetch({ ...healthy(), ...changes }));
    const bad = results.filter(result => !result.ok);

    assert.deepEqual(bad.map(result => result.name), ['no admin code']);
    assert.ok(bad[0].detail.includes(file), bad[0].detail);
  });
}

test('requests each script once, and no stylesheets', async () => {
  const requests = [];
  await runChecks(SITE, fakeFetch(healthy(), requests));

  assert.deepEqual(requests.filter(url => url.includes('/assets/')).sort(), [
    `${SITE}/assets/client-abc.js`, `${SITE}/assets/index-abc.js`, `${SITE}/assets/shared-abc.js`,
  ]);
});

const detailOf = async (name, changes) => {
  const results = await runChecks(SITE, fakeFetch({ ...healthy(), ...changes }));
  return results.find(result => result.name === name).detail;
};

test('says what a 503 from the unlock Lambda means', async () => {
  const changes = { '/api/unlock': json({ error: 'unavailable' }, 503) };

  assert.deepEqual(await failed(changes), ['unlock']);
  assert.match(await detailOf('unlock', changes), /503.*missing album.*denied read/);
});

test('gives a plain reason when the unlock reply is not JSON', async () => {
  const changes = { '/api/unlock': cloudFrontError('AccessDenied') };

  assert.deepEqual(await failed(changes), ['unlock']);
  assert.match(await detailOf('unlock', changes), /not JSON/);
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

// ── from the command line ─────────────────────────────────────────────────────

test('the command passes against a healthy site, unlock attempt included', async (t) => {
  const answer = fakeFetch(healthy());
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    try {
      const { method, headers, url } = request;
      const reply = await answer(`${SITE}${url}`, { method, headers: { 'content-type': headers['content-type'] ?? '' }, body });
      response.writeHead(reply.status, Object.fromEntries(reply.headers)).end(await reply.text());
    } catch (error) {
      response.writeHead(400).end(error.message);
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const script = fileURLToPath(new URL('./smoke-test.js', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script, `http://127.0.0.1:${server.address().port}`]);

  assert.deepEqual(stdout.trim().split('\n').map(line => line.match(/^ok +([a-z ]+)/)?.[1]), NAMES);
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
