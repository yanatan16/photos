import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readDropped } from './droppedFiles.js';

const file = (name, error) => ({
  isFile: true, name, file: (resolve, reject) => (error ? reject(error) : resolve({ name })),
});

// A browser gives a folder's contents in parts, and an empty part at the end.
const folder = (name, parts, error) => ({
  isDirectory: true,
  name,
  createReader: () => {
    const left = [...parts, []];
    return { readEntries: (resolve, reject) => (error ? reject(error) : resolve(left.shift())) };
  },
});

const dropOf = (...entries) => ({ items: entries.map(entry => ({ kind: 'file', webkitGetAsEntry: () => entry })) });

const read = async (...entries) => {
  const { files, refused } = await readDropped(dropOf(...entries));
  return { names: files.map(({ name }) => name), refused };
};

test('reads files, and every part of a folder', async () => {
  const { names, refused } = await read(file('a.jpg'), folder('trip', [[file('b.jpg'), file('c.jpg')], [file('d.jpg')]]));
  assert.deepEqual(names, ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
  assert.deepEqual(refused, []);
});

test('reads folders one level deep, and says what it left out', async () => {
  const { names, refused } = await read(folder('trip', [[file('b.jpg'), folder('raw', [[file('x.jpg')]])]]));
  assert.deepEqual(names, ['b.jpg']);
  assert.deepEqual(refused.map(({ name }) => name), ['trip/raw']);
});

test('leaves out hidden files without a word', async () => {
  assert.deepEqual(await read(file('.DS_Store'), folder('trip', [[file('._b.jpg'), file('b.jpg')]])), { names: ['b.jpg'], refused: [] });
});

test('one file or folder that cannot be read does not lose the others', async () => {
  const { names, refused } = await read(file('a.jpg', new Error('no')), folder('trip', [], new Error('no')), file('c.jpg'));
  assert.deepEqual(names, ['c.jpg']);
  assert.deepEqual(refused.map(({ name }) => name), ['a.jpg', 'trip']);
});

test('takes the file itself where there is no entry, and ignores dropped text', async () => {
  const { files } = await readDropped({
    items: [
      { kind: 'string' },
      { kind: 'file', webkitGetAsEntry: () => null, getAsFile: () => ({ name: 'a.jpg' }) },
    ],
  });
  assert.deepEqual(files, [{ name: 'a.jpg' }]);
});
