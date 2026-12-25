import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import { PassThrough, Readable } from 'stream';
import { createStaging } from './staging.js';
import { tempDir } from '../testing/tempDir.js';

const setUp = (t) => {
  const root = tempDir(t);
  const dir = join(root, 'staged');
  const statePath = join(root, 'state.json');
  const open = () => createStaging({ dir, statePath });
  return { root, dir, statePath, open, staging: open(), folders: () => (existsSync(dir) ? readdirSync(dir) : []) };
};

const streamOf = (text) => Readable.from([Buffer.from(text)]);

test('a stream that fails leaves no file and no record', async (t) => {
  const { staging, folders } = setUp(t);
  const stream = Readable.from((async function* chunks() {
    yield Buffer.from('half a pho');
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  }()));

  await assert.rejects(staging.stage({ key: 'fall/a.jpg', stream }), { code: 'ENOSPC' });

  assert.deepEqual(folders(), []);
  assert.deepEqual(staging.uploads(), []);
});

test('a stream that is cut off leaves no file and no record', async (t) => {
  const { staging, folders } = setUp(t);
  const stream = new PassThrough();
  const staged = staging.stage({ key: 'fall/a.jpg', stream });
  stream.write('half a pho');
  setImmediate(() => stream.destroy());

  await assert.rejects(staged);

  assert.deepEqual(folders(), []);
  assert.deepEqual(staging.uploads(), []);
});

test('a finished copy survives a new instance', async (t) => {
  const { staging, open, dir } = setUp(t);

  const upload = await staging.stage({ key: 'fall/DSC 1.jpg', stream: streamOf('photo') });

  assert.equal(upload.localPath, join(dir, upload.id, 'DSC 1.jpg'));
  assert.equal(upload.size, 5);
  assert.equal(readFileSync(upload.localPath, 'utf8'), 'photo');
  assert.deepEqual(readdirSync(join(dir, upload.id)), ['DSC 1.jpg']);
  assert.deepEqual(open().uploads(), [upload]);
  assert.equal(open().bytes(), 5);
});

test('a newer copy of a photo takes the place of the older record', async (t) => {
  const { staging } = setUp(t);
  const older = await staging.stage({ key: 'fall/a.jpg', stream: streamOf('old') });
  const newer = await staging.stage({ key: 'fall/a.jpg', stream: streamOf('new') });

  assert.deepEqual(staging.uploads(), [newer]);
  // Left to the sweep, because it may be waiting in the queue.
  assert.ok(existsSync(older.localPath));
});

test('sweep removes only folders that nothing refers to', async (t) => {
  const { staging, dir, folders } = setUp(t);
  const recorded = await staging.stage({ key: 'fall/a.jpg', stream: streamOf('a') });
  const queued = await staging.stage({ key: 'fall/b.jpg', stream: streamOf('b') });
  staging.finish(queued.id);
  const orphan = await staging.stage({ key: 'fall/c.jpg', stream: streamOf('c') });
  staging.finish(orphan.id);
  mkdirSync(join(dir, 'not-ours'));

  staging.sweep([{ key: 'fall/b.jpg', localPath: queued.localPath }, { key: 'x/y.jpg', localPath: '/elsewhere/y.jpg' }]);

  assert.deepEqual(folders().sort(), [recorded.id, queued.id, 'not-ours'].sort());
});

test('sweep leaves a copy still being written', async (t) => {
  const { staging, folders } = setUp(t);
  const stream = new PassThrough();
  const staged = staging.stage({ key: 'fall/a.jpg', stream });
  stream.write('first half, ');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(folders().length, 1);

  staging.sweep([]);
  stream.end('second half');

  assert.equal(readFileSync((await staged).localPath, 'utf8'), 'first half, second half');
});

test('a damaged state file throws and nothing is removed', async (t) => {
  const { staging, statePath, folders } = setUp(t);
  const { id, localPath } = await staging.stage({ key: 'fall/a.jpg', stream: streamOf('a') });

  for (const damaged of ['{"drafts": [', '[]', '{}', '{"drafts":[],"uploads":[{}]}', 'null']) {
    writeFileSync(statePath, damaged);
    const naming = (error) => error.message.includes(statePath);
    assert.throws(() => staging.sweep([]), naming);
    assert.throws(() => staging.uploads(), naming);
    assert.throws(() => staging.finish(id), naming);
    assert.throws(() => staging.addDraft('x'), naming);
    assert.throws(() => staging.removeStaged(localPath), naming);
    await assert.rejects(staging.stage({ key: 'fall/b.jpg', stream: streamOf('b') }), naming);
    assert.equal(readFileSync(statePath, 'utf8'), damaged);
  }
  assert.deepEqual(folders(), [id]);
});

test('isStaged refuses paths outside the folder, including ..', async (t) => {
  const { staging, root, dir } = setUp(t);
  const { id, localPath } = await staging.stage({ key: 'fall/a.jpg', stream: streamOf('a') });

  assert.equal(staging.isStaged(localPath), true);
  const outside = [
    '/photos/a.jpg', root, dir, join(dir, id), join(dir, 'a.jpg'), join(dir, 'not-ours', 'a.jpg'),
    `${dir}/${id}/../../a.jpg`, `${dir}/${id}/../a.jpg`, `${dir}-2/${id}/a.jpg`, `${localPath}/deeper`,
  ];
  for (const path of outside) {
    assert.equal(staging.isStaged(path), false, path);
    assert.throws(() => staging.removeStaged(path), /not a staged copy/);
  }
});

test('removeStaged removes the copy and its folder, unless an upload still needs it', async (t) => {
  const { staging, folders } = setUp(t);
  const { id, localPath } = await staging.stage({ key: 'fall/a.jpg', stream: streamOf('a') });

  staging.removeStaged(localPath);
  assert.deepEqual(folders(), [id]);

  staging.finish(id);
  staging.removeStaged(localPath);
  assert.deepEqual(folders(), []);
});

test('discard removes the copy, unless the queue still needs it', async (t) => {
  const { staging, folders } = setUp(t);
  const a = await staging.stage({ key: 'fall/a.jpg', stream: streamOf('a') });
  const b = await staging.stage({ key: 'fall/b.jpg', stream: streamOf('b') });

  for (const { id } of [a, b]) staging.discard(id, [{ key: 'fall/b.jpg', localPath: b.localPath }]);

  assert.deepEqual(folders(), [b.id]);
  assert.deepEqual(staging.uploads(), []);
});

test('drafts are kept, and a rename carries drafts and uploads', async (t) => {
  const { staging, open } = setUp(t);
  staging.addDraft('fall');
  staging.addDraft('fall');
  staging.addDraft('fall-2');
  const { id, localPath } = await staging.stage({ key: 'fall/a.jpg', stream: streamOf('a') });
  await staging.stage({ key: 'fall-2/a.jpg', stream: streamOf('b') });

  staging.renameAlbum('fall', 'autumn');

  assert.deepEqual(open().drafts(), ['autumn', 'fall-2']);
  assert.deepEqual(open().uploads().map(({ key }) => key), ['autumn/a.jpg', 'fall-2/a.jpg']);
  assert.deepEqual(open().uploads()[0], { id, key: 'autumn/a.jpg', localPath, size: 1 });

  staging.removeDraft('autumn');
  assert.deepEqual(open().drafts(), ['fall-2']);
});

// ── a project folder that moves ───────────────────────────────────────────────

test('staged copies are still found after the project folder is renamed', async (t) => {
  const parent = tempDir(t);
  const stagingIn = (root) => createStaging({ dir: join(root, 'staged'), statePath: join(root, 'state.json') });
  const before = join(parent, 'before');
  const after = join(parent, 'after');
  mkdirSync(before);
  const { id } = await stagingIn(before).stage({ key: 'fall/a.jpg', stream: streamOf('a') });
  renameSync(before, after);

  const staging = stagingIn(after);
  staging.sweep([]);

  const [{ localPath }] = staging.uploads();
  assert.equal(localPath, join(after, 'staged', id, 'a.jpg'));
  assert.equal(readFileSync(localPath, 'utf8'), 'a');
  assert.ok(!readFileSync(join(after, 'state.json'), 'utf8').includes(parent));
});

test('sweep keeps a copy named by any path, whatever folder that path is in', async (t) => {
  const { staging, statePath, folders } = setUp(t);
  const recorded = await staging.stage({ key: 'fall/a.jpg', stream: streamOf('a') });
  const queued = await staging.stage({ key: 'fall/b.jpg', stream: streamOf('b') });
  writeFileSync(statePath, JSON.stringify({
    drafts: [], uploads: [{ ...recorded, localPath: `/old/project/${recorded.id}/a.jpg` }],
  }));

  staging.sweep([{ key: 'fall/b.jpg', localPath: `/old/project/.staged-originals/${queued.id}/b.jpg` }]);

  assert.deepEqual(folders().sort(), [recorded.id, queued.id].sort());
});

test('a copy that sweep cannot delete is reported, and the rest still go', async (t) => {
  const { staging, dir, folders } = setUp(t);
  const warn = t.mock.method(console, 'warn', () => {});
  const uploads = [];
  for (const name of ['a', 'b', 'c']) uploads.push(await staging.stage({ key: `fall/${name}.jpg`, stream: streamOf(name) }));
  for (const { id } of uploads) staging.finish(id);
  const stuck = join(dir, uploads[1].id);
  chmodSync(stuck, 0o500);

  staging.sweep([]);
  chmodSync(stuck, 0o700);

  assert.deepEqual(folders(), [uploads[1].id]);
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(warn.mock.calls[0].arguments[0].includes(stuck));
});
