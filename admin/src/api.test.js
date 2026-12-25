import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from './api.js';

const answering = (body, status = 200) => {
  const requests = [];
  const fetchImpl = async (path, options) => {
    requests.push([options.method, path, options.body]);
    return new Response(JSON.stringify(body), { status });
  };
  return { requests, api: createApi(fetchImpl) };
};

const offline = async () => { throw new TypeError('Failed to fetch'); };

test('encodes each part of an address', async () => {
  const { api, requests } = answering({ id: '1' });
  const file = { name: "Jon's 50% #1.jpg" };
  await api.stagePhoto({ album: 'a b', file, replace: true });
  await api.stagePhoto({ album: 'lake', file: { name: 'a.jpg' } });
  assert.deepEqual(requests, [
    ['PUT', "/api/albums/a%20b/photos/Jon's%2050%25%20%231.jpg?replace=1", file],
    ['PUT', '/api/albums/lake/photos/a.jpg', { name: 'a.jpg' }],
  ]);
});

test('an error keeps its code and command', async () => {
  const { api } = answering({ error: 'Sign in.', code: 'sign-in', command: 'aws login' }, 401);
  await assert.rejects(api.state(), { message: 'Sign in.', code: 'sign-in', command: 'aws login' });
});

test('no answer means that the admin has stopped', async () => {
  await assert.rejects(createApi(offline).status(), { code: 'stopped' });
});

test('an answer cut off partway means the same', async () => {
  await assert.rejects(createApi(async () => new Response('{"alb')).state(), { code: 'stopped' });
});

test('a file that cannot be read is told apart from an admin that has stopped', async () => {
  const api = createApi(async (path) => (path === '/api/status' ? new Response('{}') : offline()));
  await assert.rejects(api.stagePhoto({ album: 'lake', file: { name: 'a.jpg' } }), (error) => {
    assert.equal(error.code, undefined);
    assert.match(error.message, /"a\.jpg" could not be read/);
    return true;
  });
  await assert.rejects(createApi(offline).stagePhoto({ album: 'lake', file: { name: 'a.jpg' } }), { code: 'stopped' });
});
