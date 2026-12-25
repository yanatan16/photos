import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendBatch } from './uploadBatch.js';

const named = (...names) => names.map(name => ({ name }));

const refusal = (message, code) => Object.assign(new Error(message), { code });

// `present` are in the album already, and `failing` maps a name to its error.
const createApi = ({ present = [], failing = {}, startError } = {}) => {
  const calls = [];
  let copying = 0;
  const api = {
    calls,
    most: 0,
    stagePhoto: async ({ album, file, replace }) => {
      calls.push(['stage', album, file.name, replace]);
      copying += 1;
      api.most = Math.max(api.most, copying);
      await new Promise(resolve => { setImmediate(resolve); });
      copying -= 1;
      if (failing[file.name]) throw failing[file.name];
      if (present.includes(file.name) && !replace) throw refusal(`"${file.name}" is already in this album.`, 'exists');
      return { id: `id-${file.name}` };
    },
    startUpload: async ({ album, ids }) => {
      calls.push(['start', album, ids, copying]);
      if (startError) throw startError;
      return { jobId: 'job' };
    },
  };
  return api;
};

const never = async () => assert.fail('nothing should be asked');

const send = (api, files, options = {}) =>
  sendBatch({ files, album: 'lake', confirmReplace: never, onProgress: () => {}, api, ...options });

const staged = (api) => api.calls.filter(([kind]) => kind === 'stage');
const starts = (api) => api.calls.filter(([kind]) => kind === 'start');

test('sends two files at a time', async () => {
  const api = createApi();
  const { ids } = await send(api, named('a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg'));
  assert.equal(api.most, 2);
  assert.equal(ids.length, 5);
});

test('collects refused files and sends the rest', async () => {
  const api = createApi({ failing: { 'b.jpg': refusal('This disk is full.') } });
  const { ids, refused } = await send(api, named('a.jpg', 'b.jpg', 'c.jpg'));
  assert.deepEqual(ids, ['id-a.jpg', 'id-c.jpg']);
  assert.deepEqual(refused, [{ name: 'b.jpg', reason: 'This disk is full.' }]);
});

test('asks once for all names already in the album', async () => {
  const api = createApi({ present: ['a.jpg', 'c.jpg'] });
  const asked = [];
  const { ids } = await send(api, named('a.jpg', 'b.jpg', 'c.jpg'), {
    confirmReplace: async (names) => {
      asked.push([names, staged(api).length]);
      return true;
    },
  });
  // After every file had been tried once.
  assert.deepEqual(asked, [[['a.jpg', 'c.jpg'], 3]]);
  assert.deepEqual(staged(api).slice(3), [['stage', 'lake', 'a.jpg', true], ['stage', 'lake', 'c.jpg', true]]);
  assert.deepEqual([...ids].sort(), ['id-a.jpg', 'id-b.jpg', 'id-c.jpg']);
});

test('declining skips those and sends the rest', async () => {
  const api = createApi({ present: ['a.jpg'] });
  const { ids, refused } = await send(api, named('a.jpg', 'b.jpg'), { confirmReplace: async () => false });
  assert.deepEqual(ids, ['id-b.jpg']);
  assert.deepEqual(refused, []);
  assert.equal(staged(api).length, 2);
  assert.deepEqual(starts(api).map(([, , started]) => started), [['id-b.jpg']]);
});

test('two dropped files with one name are refused', async () => {
  const api = createApi();
  const { ids, refused } = await send(api, named('a.jpg', 'b.jpg', 'a.jpg'));
  assert.deepEqual(ids, ['id-b.jpg']);
  assert.deepEqual(refused.map(({ name }) => name), ['a.jpg']);
  assert.match(refused[0].reason, /same name/);
  assert.deepEqual(staged(api).map(([, , name]) => name), ['b.jpg']);
});

test('starts one upload after every copy is made', async () => {
  const api = createApi();
  await send(api, named('a.jpg', 'b.jpg', 'c.jpg'));
  assert.deepEqual(starts(api), [['start', 'lake', ['id-a.jpg', 'id-b.jpg', 'id-c.jpg'], 0]]);
  assert.equal(api.calls.at(-1)[0], 'start');
});

test('starts nothing when every file was refused', async () => {
  const api = createApi({ failing: { 'a.jpg': refusal('No.') } });
  assert.deepEqual((await send(api, named('a.jpg', 'b.cr2'))).ids, []);
  assert.deepEqual(starts(api), []);
});

test('reports each file as it is dealt with', async () => {
  const api = createApi({ present: ['b.jpg'] });
  const seen = [];
  await send(api, named('a.jpg', 'b.jpg'), {
    confirmReplace: async () => true,
    onProgress: ({ done, total }) => seen.push(`${done}/${total}`),
  });
  assert.deepEqual(seen, ['0/2', '1/2', '2/2']);
});

// Every other file would only be read in full to fail in the same way.
for (const code of ['sign-in', 'stopped']) {
  test(`sends no more files, and starts nothing, after a "${code}" error`, async () => {
    const api = createApi({ present: ['a.jpg'], failing: { 'c.jpg': refusal('Not now.', code) } });
    const { ids, refused } = await send(api, named('a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg', 'f.jpg'));
    assert.ok(staged(api).length < 6);
    assert.deepEqual(starts(api), []);
    // What was copied in is kept, and every other file is accounted for.
    assert.deepEqual(
      [...ids.map(id => id.slice(3)), ...refused.map(({ name }) => name)].sort(),
      ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg', 'f.jpg'],
    );
    assert.ok(refused.every(({ reason }) => reason === 'Not now.'));
  });
}

test('an upload that could not start is reported beside the refused files', async () => {
  const startError = new Error('The queue is damaged.');
  const api = createApi({ startError, failing: { 'b.jpg': refusal('No.') } });
  const result = await send(api, named('a.jpg', 'b.jpg'));
  assert.equal(result.startError, startError);
  assert.equal(result.refused.length, 1);
});

test('a file of the wrong type is refused without being sent, and is no part of the progress', async () => {
  const api = createApi();
  const seen = [];
  const { ids, refused } = await send(api, named('a.jpg', 'b.CR3', 'c.heic'), {
    onProgress: ({ done, total }) => seen.push(`${done}/${total}`),
  });
  assert.deepEqual(staged(api).map(([, , name]) => name), ['a.jpg']);
  assert.deepEqual(ids, ['id-a.jpg']);
  assert.deepEqual(refused.map(({ name }) => name), ['b.CR3', 'c.heic']);
  assert.deepEqual(seen, ['0/1', '1/1']);
});

test('asks about names known to be in the album before sending anything', async () => {
  const api = createApi({ present: ['a.jpg'] });
  const asked = [];
  await send(api, named('a.jpg', 'b.jpg'), {
    existingNames: new Set(['a.jpg']),
    confirmReplace: async (names) => { asked.push([names, staged(api).length]); return true; },
  });
  assert.deepEqual(asked, [[['a.jpg'], 0]]);
  assert.deepEqual(staged(api).map(([, , name, replace]) => [name, replace]), [['a.jpg', true], ['b.jpg', false]]);
});

test('known names that are declined are never sent, and names only the server knows are asked about once more', async () => {
  const api = createApi({ present: ['a.jpg', 'b.jpg'] });
  const asked = [];
  const seen = [];
  const { ids, refused } = await send(api, named('a.jpg', 'b.jpg', 'c.jpg'), {
    existingNames: new Set(['a.jpg']),
    confirmReplace: async (names) => { asked.push(names); return asked.length > 1; },
    onProgress: ({ done, total }) => seen.push(`${done}/${total}`),
  });
  assert.deepEqual(asked, [['a.jpg'], ['b.jpg']]);
  assert.ok(staged(api).every(([, , name]) => name !== 'a.jpg'));
  assert.deepEqual([ids, refused], [['id-b.jpg', 'id-c.jpg'], []]);
  assert.equal(seen.at(-1), '2/2');
});
