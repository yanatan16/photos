import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'events';
import { request } from 'http';
import { connect } from 'net';
import { mkdirSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import { createAdminServer } from './http.js';
import { AdminError } from './errors.js';
import { createService } from './service.js';
import { createStaging } from './staging.js';
import { createFileLock } from '../fileLock.js';
import { createPendingQueue } from '../pendingOriginals.js';
import { createFakeS3 } from '../testing/fakeS3.js';
import { tempDir } from '../testing/tempDir.js';

// ── fixtures ──────────────────────────────────────────────────────────────────

const PAGE = '<!doctype html><html data-app="photos-admin"></html>';

const readAll = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
};

// A service that records what it was asked, and answers `{}` unless a method is
// given here.
const recordingService = (methods = {}) => {
  const calls = [];
  const service = new Proxy(methods, {
    get: (target, name) => async (...args) => {
      calls.push([name, ...args]);
      return target[name] ? target[name](...args) : {};
    },
  });
  return { service, calls };
};

const setUp = async (t, { methods, handleOther, silence, service: given } = {}) => {
  const parent = tempDir(t);
  const pageDir = join(parent, 'page');
  mkdirSync(join(pageDir, 'assets'), { recursive: true });
  writeFileSync(join(pageDir, 'index.html'), PAGE);
  writeFileSync(join(pageDir, 'assets/app.js'), 'app()');
  writeFileSync(join(pageDir, '.hidden'), 'hidden');
  writeFileSync(join(parent, '.env'), 'SECRET=1');

  const { service, calls } = recordingService(methods);
  const server = createAdminServer({ service: given ?? service, pageDir, port: 0, handleOther, silence });
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address();
  const own = `http://127.0.0.1:${port}`;

  // fetch would tidy up the path and refuse to set Host, so the request is made
  // by hand.
  const open = (method, path, headers = {}) =>
    request({ host: '127.0.0.1', port, method, path, headers, agent: false });
  const answerOf = async (req) => {
    const [res] = await once(req, 'response');
    const text = await readAll(res);
    const isJson = res.headers['content-type']?.startsWith('application/json');
    return { status: res.statusCode, headers: res.headers, text, body: isJson ? JSON.parse(text) : undefined };
  };
  const send = (method, path, { headers, body } = {}) => {
    // Node adds no length to a DELETE by itself, as browsers do.
    const length = body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) };
    const req = open(method, path, { Origin: own, ...length, ...headers });
    const answer = answerOf(req);
    req.end(body);
    return answer;
  };
  const sendJson = (method, path, value) =>
    send(method, path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
  const get = (path, headers) => {
    const req = open('GET', path, headers);
    req.end();
    return answerOf(req);
  };

  return { server, port, own, calls, open, answerOf, send, sendJson, get };
};

// ── who may ask ───────────────────────────────────────────────────────────────

test('listens on 127.0.0.1 only', async (t) => {
  const { server } = await setUp(t);
  assert.equal(server.address().address, '127.0.0.1');
});

test('refuses a foreign Host', async (t) => {
  const { port, calls, get, own, send } = await setUp(t);
  const foreign = [
    'evil.example', `evil.example:${port}`, '127.0.0.1', 'localhost', `127.0.0.1:${port + 1}`,
    `localhost.evil.example:${port}`, `[::1]:${port}`, `127.0.0.1:${port}@evil.example`,
  ];
  for (const Host of foreign) {
    for (const path of ['/', '/assets/app.js', '/api/state', '/nothing']) {
      assert.equal((await get(path, { Host })).status, 403, `${Host} ${path}`);
    }
    assert.equal((await send('POST', '/api/publish', { headers: { Host, Origin: own } })).status, 403);
  }
  assert.deepEqual(calls, []);
});

test('refuses a foreign Origin on any request', async (t) => {
  const { port, calls, get, send } = await setUp(t);
  const foreign = [
    'https://evil.example', 'null', '', `https://127.0.0.1:${port}`, 'http://localhost', `http://localhost:${port + 1}`,
    `http://127.0.0.1:${port}.evil.example`, `http://127.0.0.1:${port}, https://evil.example`,
  ];
  for (const Origin of foreign) {
    for (const path of ['/', '/api/state']) assert.equal((await get(path, { Origin })).status, 403, `${Origin} ${path}`);
    for (const method of ['POST', 'OPTIONS']) {
      assert.equal((await send(method, '/api/publish', { headers: { Origin } })).status, 403, `${Origin} ${method}`);
    }
  }
  assert.deepEqual(calls, []);
});

test('refuses a change with no Origin', async (t) => {
  const { calls, open, answerOf } = await setUp(t);
  const changes = [
    ['POST', '/api/publish'], ['DELETE', '/api/photo'], ['PATCH', '/api/albums/a'], ['PUT', '/api/albums/a/photos/b.jpg'],
  ];
  for (const [method, path] of changes) {
    const req = open(method, path);
    req.end();
    assert.equal((await answerOf(req)).status, 403, method);
  }
  assert.deepEqual(calls, []);
});

test('accepts localhost and 127.0.0.1 with its own port', async (t) => {
  const { port, get, send } = await setUp(t);
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) {
    const headers = { Host: host, Origin: `http://${host}` };
    assert.equal((await get('/', headers)).status, 200);
    assert.equal((await get('/api/state', { Host: host })).status, 200);
    assert.equal((await send('POST', '/api/publish', { headers })).status, 200);
  }
});

test('refuses the API to pages of other sites that send no Origin', async (t) => {
  const { calls, get } = await setUp(t);
  for (const site of ['cross-site', 'same-site']) {
    assert.equal((await get('/api/state', { 'Sec-Fetch-Site': site })).status, 403, site);
  }
  assert.deepEqual(calls, []);

  for (const site of ['same-origin', 'none']) {
    assert.equal((await get('/api/state', { 'Sec-Fetch-Site': site })).status, 200, site);
  }
  // Following a link to the page is fine.
  assert.equal((await get('/', { 'Sec-Fetch-Site': 'cross-site' })).status, 200);
});

// ── the API ───────────────────────────────────────────────────────────────────

test('each address calls its method', async (t) => {
  const { calls, get, send, sendJson } = await setUp(t);
  const ask = async (answer, ...expected) => {
    assert.equal((await answer).status, 200, expected[0]);
    assert.deepEqual(calls.splice(0), [expected]);
  };

  await ask(get('/api/state'), 'state');
  await ask(get('/api/status'), 'status');
  await ask(get('/api/name?name=Jon%27s%20100%25%20%26%20more'), 'previewName', "Jon's 100% & more");
  await ask(sendJson('POST', '/api/albums', { name: 'Fall' }), 'createAlbum', 'Fall');
  await ask(sendJson('PATCH', '/api/albums/fall', { name: 'Autumn' }), 'renameAlbum', { from: 'fall', name: 'Autumn' });
  await ask(send('POST', '/api/rename/finish'), 'finishRename');
  await ask(send('DELETE', '/api/albums/fall'), 'deleteAlbum', 'fall');
  await ask(sendJson('POST', '/api/albums/fall/uploads', { ids: ['1'] }), 'startUpload', { album: 'fall', ids: ['1'] });
  await ask(sendJson('DELETE', '/api/uploads', { ids: ['1'] }), 'discardUploads', ['1']);
  await ask(send('POST', '/api/originals'), 'startOriginals');
  await ask(send('POST', '/api/publish'), 'publish');
  await ask(sendJson('POST', '/api/favorite', { key: 'fall/a.jpg', favorite: true }),
    'setFavorite', { key: 'fall/a.jpg', favorite: true });
  await ask(sendJson('POST', '/api/cover', { key: 'fall/a.jpg' }), 'setCover', 'fall/a.jpg');
  await ask(sendJson('DELETE', '/api/photo', { key: 'fall/a.jpg' }), 'deletePhoto', 'fall/a.jpg');
});

test('an unknown address is a JSON 404, and a wrong method a 405', async (t) => {
  const { calls, get, send } = await setUp(t);
  for (const path of ['/api', '/api/', '/api/nothing', '/api/state/', '/api/albums/a/photos', '/api/demo']) {
    const { status, body } = await get(path);
    assert.equal(status, 404, path);
    assert.ok(body.error, path);
  }

  const wrong = await send('POST', '/api/state');
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.allow, 'GET');
  assert.ok(wrong.body.error);
  assert.equal((await get('/api/albums/fall')).headers.allow, 'PATCH, DELETE');
  assert.equal((await send('OPTIONS', '/api/publish')).status, 405);
  assert.deepEqual(calls, []);
});

test('streams a file body to the service without buffering it', async (t) => {
  let heard;
  const firstChunk = new Promise(resolve => { heard = resolve; });
  const received = {};
  const { open, own, answerOf } = await setUp(t, {
    methods: {
      stagePhoto: async ({ stream, ...details }) => {
        Object.assign(received, details);
        const chunks = [];
        for await (const chunk of stream) {
          chunks.push(chunk);
          heard(chunk.toString());
        }
        received.body = Buffer.concat(chunks).toString();
        return { id: 'one' };
      },
    },
  });

  const req = open('PUT', '/api/albums/fall/photos/a.jpg?replace=1', { Origin: own });
  const answer = answerOf(req);
  req.write('first ');
  // The rest is not sent until the service has the start.
  assert.equal(await firstChunk, 'first ');
  req.end('second');

  assert.deepEqual((await answer).body, { id: 'one' });
  assert.deepEqual(received, { album: 'fall', filename: 'a.jpg', replace: true, body: 'first second' });
});

test('an upload the browser gives up on fails the copy', async (t) => {
  let failed;
  const failure = new Promise(resolve => { failed = resolve; });
  let heard;
  const started = new Promise(resolve => { heard = resolve; });
  const { open, own } = await setUp(t, {
    methods: {
      stagePhoto: async ({ stream }) => {
        try {
          for await (const _ of stream) heard();
          failed(null);
        } catch (error) {
          failed(error);
          throw error;
        }
      },
    },
  });

  const req = open('PUT', '/api/albums/fall/photos/a.jpg', { Origin: own, 'Content-Length': 100 });
  req.on('error', () => {});
  req.write('half');
  await started;
  req.destroy();

  assert.ok(await failure);
});

// The end of the file is still in the request then, not yet passed on.
test('an upload whose browser goes once it has all been sent fails the copy', async (t) => {
  for (const size of [150_000, 160_000]) {
    let settle;
    const outcome = new Promise(resolve => { settle = resolve; });
    const { open, own } = await setUp(t, {
      methods: {
        stagePhoto: async ({ stream }) => {
          await delay(200);
          await readAll(stream).then(text => settle(text.length), settle);
          return {};
        },
      },
    });
    const req = open('PUT', '/api/albums/fall/photos/a.jpg', { Origin: own, 'Content-Length': size });
    req.on('error', () => {});
    req.end(Buffer.alloc(size));
    await delay(80);
    req.destroy();

    const result = await Promise.race([outcome, delay(2000, 'still waiting')]);
    assert.ok(result instanceof Error, `${size}: ${result}`);
  }
});

test('the album is free again after such an upload, with nothing kept of it', async (t) => {
  const dir = tempDir(t);
  const s3 = createFakeS3({ 'fall/.web/b.jpg': 'web b' });
  const lock = (name) => createFileLock({ path: join(dir, name), timeoutMs: 0 });
  const service = createService({
    createClient: () => ({
      ...s3.client,
      send: async (command) => {
        await delay(200);
        return s3.client.send(command);
      },
    }),
    bucketName: 'bucket',
    publicUrl: 'https://photos.invalid',
    queue: createPendingQueue({ path: join(dir, 'queue.json') }),
    staging: createStaging({ dir: join(dir, 'staged'), statePath: join(dir, 'state.json') }),
    recordPath: join(dir, 'rename.json'),
    lockAdmin: lock('admin.lock'),
    lockAlbums: lock('albums.lock'),
    lockEdits: lock('edits.lock'),
    lockOriginals: lock('originals.lock'),
    clear: async () => {},
    publish: async () => {},
  });
  await service.start();
  t.after(() => service.stop());

  const { open, own, get, send } = await setUp(t, { service });
  const req = open('PUT', '/api/albums/fall/photos/a.jpg', { Origin: own, 'Content-Length': 150_000 });
  req.on('error', () => {});
  req.end(Buffer.alloc(150_000));
  await delay(80);
  assert.equal((await send('DELETE', '/api/albums/fall')).body.code, 'busy');
  req.destroy();
  await delay(400);

  assert.deepEqual(readdirSync(join(dir, 'staged')), []);
  const { stagedBytes, interrupted } = (await get('/api/status')).body;
  assert.deepEqual({ stagedBytes, interrupted }, { stagedBytes: 0, interrupted: [] });
  assert.equal((await send('DELETE', '/api/albums/fall')).status, 200);
});

// ── bodies that never come ────────────────────────────────────────────────────

test('a body that never comes is given up on', async (t) => {
  let copy;
  const copied = new Promise(resolve => { copy = resolve; });
  const { open, own, calls } = await setUp(t, {
    silence: { photo: 60, other: 60 },
    methods: { stagePhoto: async ({ stream }) => { copy(await readAll(stream).catch(error => error)); return {}; } },
  });
  const json = { 'Content-Type': 'application/json' };
  const stalled = [
    ['POST', '/api/albums', json],
    // Refused, or needing no body, so only thrown away.
    ['POST', '/api/nothing', {}],
    ['POST', '/api/publish', {}],
    ['PUT', '/api/albums/fall/photos/a.jpg', {}],
  ];
  for (const [method, path, headers] of stalled) {
    const req = open(method, path, { Origin: own, 'Content-Length': 100, ...headers });
    req.write('{');
    const [error] = await Promise.race([once(req, 'error'), delay(2000, ['still waiting'])]);
    assert.ok(error instanceof Error, `${method} ${path}: ${error}`);
  }
  assert.match((await copied).message, /stopped sending/);
  assert.ok(!calls.some(([name]) => name === 'createAlbum'));
});

test('a slow body, a slow service or a slow reader is not given up on', async (t) => {
  const { open, own, answerOf, send } = await setUp(t, {
    silence: { photo: 100, other: 100 },
    methods: {
      deleteAlbum: async () => { await delay(350); return {}; },
      stagePhoto: async ({ stream }) => {
        await delay(350);
        return { size: (await readAll(stream)).length };
      },
    },
  });
  const req = open('POST', '/api/albums', { Origin: own, 'Content-Type': 'application/json', 'Content-Length': 13 });
  const answer = answerOf(req);
  for (const part of ['{"na', 'me":', '"ab"', '}']) {
    req.write(part);
    await delay(60);
  }
  req.end();
  assert.equal((await answer).status, 200);

  assert.equal((await send('DELETE', '/api/albums/fall')).status, 200);
  // With a body that this address does not read.
  assert.equal((await send('DELETE', '/api/albums/fall', { body: '{}' })).status, 200);
  const size = 4 * 1024 * 1024;
  const staged = await send('PUT', '/api/albums/fall/photos/a.jpg', { body: 'x'.repeat(size) });
  assert.deepEqual(staged.body, { size });
});

test('a refused upload is answered, whether refused before or during the copy', async (t) => {
  const big = Buffer.alloc(8 * 1024 * 1024);
  for (const refuseAfter of [0, 1]) {
    const { send, get } = await setUp(t, {
      methods: {
        stagePhoto: async ({ stream }) => {
          if (refuseAfter > 0) {
            await once(stream, 'data');
            // What a pipeline does when the disk is full.
            stream.destroy();
          }
          throw new AdminError('This disk is full.', { status: 507, code: 'disk-full' });
        },
      },
    });
    const { status, body } = await send('PUT', '/api/albums/fall/photos/a.jpg', { body: big });
    assert.equal(status, 507);
    assert.deepEqual(body, { error: 'This disk is full.', code: 'disk-full' });
    assert.equal((await get('/api/status')).status, 200);
  }
});

test('a refused upload does not hold up the next request on its connection', async (t) => {
  const { port, own } = await setUp(t);
  const socket = connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  const size = 2 * 1024 * 1024;
  socket.write(`PUT /api/albums/a%ZZ/photos/a.jpg HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${own}\r\nContent-Length: ${size}\r\n\r\n`);
  socket.write(Buffer.alloc(size));
  socket.write(`GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);

  const text = await readAll(socket);
  assert.deepEqual([...text.matchAll(/HTTP\/1\.1 (\d+)/g)].map(([, status]) => status), ['400', '200']);
});

test('a slow upload is not cut off, but slow headers are', async (t) => {
  const { server } = await setUp(t);
  assert.equal(server.requestTimeout, 0);
  assert.equal(server.headersTimeout, 60_000);
});

test("decodes spaces, % and ' in names", async (t) => {
  const { calls, send } = await setUp(t, { methods: { stagePhoto: async ({ stream }) => { stream.resume(); return { id: '1' }; } } });
  const names = ["Jon's 50% off.jpg", 'a%20b.jpg', 'é ü.jpg', 'a#b?c.jpg'];
  for (const name of names) {
    const { status } = await send('PUT', `/api/albums/jon's-fall/photos/${encodeURIComponent(name)}`, { body: 'x' });
    assert.equal(status, 200);
  }
  assert.deepEqual(calls.map(([, { album, filename, replace }]) => ({ album, filename, replace })),
    names.map(filename => ({ album: "jon's-fall", filename, replace: false })));
});

test('a malformed escape is 400', async (t) => {
  const { calls, get, send } = await setUp(t);
  assert.equal((await send('DELETE', '/api/albums/50%')).status, 400);
  assert.equal((await send('PUT', '/api/albums/a/photos/%E0%A4%A.jpg', { body: 'x' })).status, 400);
  assert.equal((await get('/%zz')).status, 400);
  assert.deepEqual(calls, []);
});

test('JSON bodies over 1 MB are 413', async (t) => {
  const { calls, open, own, answerOf, sendJson } = await setUp(t);
  const name = 'a'.repeat(1024 * 1024);
  const declared = await sendJson('POST', '/api/albums', { name });
  assert.equal(declared.status, 413);
  assert.ok(declared.body.error);

  // With no Content-Length, it has to be counted.
  const req = open('POST', '/api/albums', { Origin: own, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
  const answer = answerOf(req);
  req.end(JSON.stringify({ name }));
  assert.equal((await answer).status, 413);
  assert.deepEqual(calls, []);
});

test('only a JSON object is taken as JSON', async (t) => {
  const { calls, send } = await setUp(t);
  const post = (type, body) => send('POST', '/api/albums', { headers: type ? { 'Content-Type': type } : {}, body });

  // A form on another site can send these types without asking first.
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'text/plain; application/json', undefined]) {
    assert.equal((await post(type, '{"name":"a"}')).status, 415, type);
  }
  for (const body of ['', '{', 'null', '[]', '"a"']) {
    assert.equal((await post('application/json', body)).status, 400, body);
  }
  assert.deepEqual(calls, []);

  assert.equal((await post('application/json; charset=utf-8', '{"name":"a"}')).status, 200);
});

test('service errors keep their status, code and command', async (t) => {
  const errors = {
    state: new AdminError('Sign in.', { status: 401, code: 'sign-in', command: 'aws sso login' }),
    status: new AdminError('Already there.', { status: 409, code: 'exists' }),
    publish: new Error('odd'),
  };
  const { get, send } = await setUp(t, {
    methods: Object.fromEntries(Object.entries(errors).map(([name, error]) => [name, async () => { throw error; }])),
  });
  const seen = ({ status, body }) => ({ status, body });

  assert.deepEqual(seen(await get('/api/state')),
    { status: 401, body: { error: 'Sign in.', code: 'sign-in', command: 'aws sso login' } });
  assert.deepEqual(seen(await get('/api/status')), { status: 409, body: { error: 'Already there.', code: 'exists' } });
  assert.deepEqual(seen(await send('POST', '/api/publish')), { status: 500, body: { error: 'odd' } });
});

// ── the page ──────────────────────────────────────────────────────────────────

test('serves the page and its files', async (t) => {
  const { get, send } = await setUp(t);
  const page = await get('/?x=1');
  assert.equal(page.status, 200);
  assert.equal(page.text, PAGE);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['content-security-policy'],
    "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'");

  const script = await get('/assets/app.js');
  assert.equal(script.text, 'app()');
  assert.equal(script.headers['content-type'], 'text/javascript; charset=utf-8');

  assert.equal((await send('POST', '/')).status, 405);
  assert.equal((await get('/assets')).status, 404);
  assert.equal((await get('/nothing.js')).status, 404);
});

test('page files cannot escape the page folder', async (t) => {
  const { get } = await setUp(t);
  const paths = [
    '/..%2f.env', '/../.env', '/%2e%2e/.env', '/assets/../../.env', '/assets/..%2f..%2f.env', '/..%5c.env',
    '//etc/passwd', '/.hidden', '/assets/%00', '/%2fetc%2fpasswd',
  ];
  for (const path of paths) {
    const { status, text } = await get(path);
    assert.equal(status, 404, path);
    assert.ok(!text.includes('SECRET'), path);
  }
});

test('no response carries Access-Control-Allow-Origin', async (t) => {
  const { get, send, sendJson } = await setUp(t);
  const answers = await Promise.all([
    get('/'), get('/assets/app.js'), get('/nothing'), get('/api/state'), get('/api/nothing'),
    get('/', { Host: 'evil.example' }), get('/api/state', { Origin: 'https://evil.example' }),
    send('OPTIONS', '/api/publish'), send('POST', '/api/publish'), sendJson('POST', '/api/albums', {}),
    send('DELETE', '/api/albums/50%'),
  ]);
  for (const { headers } of answers) {
    assert.deepEqual(Object.keys(headers).filter(name => name.startsWith('access-control')), []);
    assert.equal(headers['x-content-type-options'], 'nosniff');
  }
});

// ── what the demo adds ────────────────────────────────────────────────────────

test('other addresses are checked like the rest, and cannot replace the API', async (t) => {
  const seen = [];
  const { get, open, answerOf } = await setUp(t, {
    handleOther: async ({ method, segments }) => {
      seen.push([method, ...segments]);
      return segments[0] === 'extra' ? { type: 'text/plain', body: 'more' } : null;
    },
  });
  assert.equal((await get('/extra/a%20b')).text, 'more');
  assert.equal((await get('/')).text, PAGE);
  assert.equal((await get('/extra', { Host: 'evil.example' })).status, 403);
  const change = open('POST', '/extra');
  change.end();
  assert.equal((await answerOf(change)).status, 403);
  await get('/api/state');
  assert.deepEqual(seen, [['GET', 'extra', 'a b'], ['GET', '']]);
});
