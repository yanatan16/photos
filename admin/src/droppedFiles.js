// What was dropped on the page, with the files directly inside any folder.

const isHidden = ({ name }) => name.startsWith('.');

const fileOf = (entry) => new Promise((resolve, reject) => { entry.file(resolve, reject); });

// A browser gives a long folder in parts, and an empty one when there are no more.
const entriesIn = async (folder) => {
  const reader = folder.createReader();
  const entries = [];
  for (;;) {
    const some = await new Promise((resolve, reject) => { reader.readEntries(resolve, reject); });
    if (some.length === 0) return entries;
    entries.push(...some);
  }
};

const NOT_READ = 'It could not be read. Check that the disk it is on is connected, then drop it again.';
const TOO_DEEP = 'A folder inside a folder is not opened. Drop it by itself to add its photos.';

const readEntry = async (entry) => {
  const files = [];
  const refused = [];

  const add = async (file) => {
    try {
      files.push(await fileOf(file));
    } catch {
      refused.push({ name: file.name, reason: NOT_READ });
    }
  };

  if (!entry.isDirectory) {
    await add(entry);
    return { files, refused };
  }
  try {
    for (const inside of (await entriesIn(entry)).filter(one => !isHidden(one))) {
      if (inside.isDirectory) refused.push({ name: `${entry.name}/${inside.name}`, reason: TOO_DEEP });
      else await add(inside);
    }
  } catch {
    refused.push({ name: entry.name, reason: NOT_READ });
  }
  return { files, refused };
};

export const readDropped = async ({ items }) => {
  // At once: the browser empties `items` when the drop event ends.
  const dropped = [...items].filter(({ kind }) => kind === 'file').map((item) => {
    const entry = item.webkitGetAsEntry?.();
    return entry ? { entry } : { file: item.getAsFile() };
  });

  const read = [];
  for (const { entry, file } of dropped) {
    if (file) read.push({ files: [file], refused: [] });
    else if (entry && !isHidden(entry)) read.push(await readEntry(entry));
  }
  return { files: read.flatMap(({ files }) => files), refused: read.flatMap(({ refused }) => refused) };
};
