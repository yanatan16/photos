import { readFile } from 'fs/promises';
import { createServer } from 'http';
import { extname, join } from 'path';
import { PassThrough } from 'stream';
import { finished } from 'stream/promises';
import { AdminError, toAdminError } from './errors.js';

// Puts the service on this laptop only. The service can delete live photos, and
// any website open in the same browser can send requests to 127.0.0.1. So each
// request must name this server as its Host, which a foreign name pointed at
// 127.0.0.1 does not, and a change must come from this server's own page.

const ADDRESS = '127.0.0.1';

const MAX_JSON_BYTES = 1024 * 1024;

const HEADERS_TIMEOUT_MS = 60_000;

// How long a body may bring nothing before its sender is given up on, or up to
// twice that. A photo may come from a disk that has to wake, or a network drive.
const SILENCE_MS = { photo: 5 * 60_000, other: 30_000 };

const CONTENT_SECURITY_POLICY =
  "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";

const HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

const PAGE_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
};

const refuse = (status, message, headers) => {
  throw Object.assign(new AdminError(message, { status }), { headers });
};

const isRead = (method) => method === 'GET' || method === 'HEAD';

// ── who may ask ───────────────────────────────────────────────────────────────

const assertOwn = (req, port) => {
  const { host, origin } = req.headers;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(host)) refuse(403, 'This address is not the admin.');

  // An empty Origin is still one, and not ours.
  const isOwnOrigin = hosts.some(own => origin === `http://${own}`);
  if (origin === undefined ? !isRead(req.method) : !isOwnOrigin) {
    refuse(403, 'Only the admin page can do this.');
  }
};

// Browsers send no Origin for an image or a script, but do say this. Another port
// on this laptop counts as the same site, so that is refused too.
const assertOwnSite = (req) => {
  if (['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) refuse(403, 'Only the admin page can do this.');
};

// ── addresses ─────────────────────────────────────────────────────────────────

// Split before decoding, so that an escaped slash stays inside its name. Not
// `new URL`, which resolves `..` and would hide it.
const parseAddress = (url) => {
  const [path, ...query] = url.split('?');
  if (!path.startsWith('/')) refuse(400, 'That is not an address here.');
  let segments;
  try {
    segments = path.slice(1).split('/').map(decodeURIComponent);
  } catch {
    refuse(400, 'The address has a malformed escape.');
  }
  return { segments, query: new URLSearchParams(query.join('?')) };
};

// `:name` in a pattern matches any one segment.
const match = (pattern, segments) => {
  const parts = pattern.split('/');
  if (parts.length !== segments.length) return null;
  const params = {};
  for (const [index, part] of parts.entries()) {
    if (part.startsWith(':')) params[part.slice(1)] = segments[index];
    else if (part !== segments[index]) return null;
  }
  return params;
};

// ── request bodies ────────────────────────────────────────────────────────────

// Throws away what is left of a body.
const drain = (req) => {
  req.unpipe();
  req.resume();
};

// Closes the connection of a sender that has gone quiet: nothing would ever end
// its request. Time counts only while the body is being read and is not all here,
// so a slow service, or a disk slower than the browser, does not end one.
const limitSilence = (req, ms) => {
  let seen = null;
  const timer = setInterval(() => {
    const isWaiting = !req.complete && req.readableFlowing === true;
    const { bytesRead } = req.socket;
    if (isWaiting && seen === bytesRead) req.destroy();
    seen = isWaiting ? bytesRead : null;
  }, ms);
  req.on('close', () => clearInterval(timer));
};

const readText = (req) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  const onData = (chunk) => {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) {
      req.off('data', onData);
      reject(new AdminError('That is too much to send at once.', { status: 413 }));
      return;
    }
    chunks.push(chunk);
  };
  req.on('data', onData);
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('close', () => reject(new AdminError('The request was cut off.', { status: 400 })));
});

const readJson = async (req) => {
  // The one type here that a page of another site cannot send without asking.
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') refuse(415, 'Send this as application/json.');

  const text = await readText(req);
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    refuse(400, 'The request is not valid JSON.');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) refuse(400, 'The request is not a JSON object.');
  return value;
};

// Gives `use` the body as a stream of its own. A copy that fails destroys its
// source, and destroying the request itself would close the connection before the
// reason could be sent.
const withFileBody = async (req, use) => {
  const body = new PassThrough();
  // An error that nothing listens for would end the program.
  body.on('error', () => {});
  const onClose = () => {
    // Otherwise the copy would wait for ever for the rest. `req.complete` would not
    // do: the end of the file may have arrived without having been passed on.
    if (!body.writableEnded) body.destroy(new Error('The browser stopped sending the file.'));
  };
  req.on('close', onClose);
  // Has to happen at once, as nothing else would read the rest.
  body.on('close', () => drain(req));
  req.pipe(body);
  try {
    return await use(body);
  } finally {
    req.off('close', onClose);
    body.destroy();
  }
};

// ── the API ───────────────────────────────────────────────────────────────────

const API = Object.entries({
  'api/state': { GET: ({ service }) => service.state() },
  'api/status': { GET: ({ service }) => service.status() },
  'api/name': { GET: ({ service, query }) => service.previewName(query.get('name') ?? '') },
  'api/albums': { POST: async ({ service, json }) => service.createAlbum((await json()).name) },
  'api/albums/:slug': {
    PATCH: async ({ service, params, json }) => service.renameAlbum({ from: params.slug, name: (await json()).name }),
    DELETE: ({ service, params }) => service.deleteAlbum(params.slug),
  },
  'api/rename/finish': { POST: ({ service }) => service.finishRename() },
  'api/albums/:slug/photos/:filename': {
    PUT: ({ service, params, query, file }) => file(stream => service.stagePhoto({
      album: params.slug, filename: params.filename, replace: query.get('replace') === '1', stream,
    })),
  },
  'api/albums/:slug/uploads': {
    POST: async ({ service, params, json }) => service.startUpload({ album: params.slug, ids: (await json()).ids }),
  },
  'api/uploads': { DELETE: async ({ service, json }) => service.discardUploads((await json()).ids) },
  'api/originals': { POST: ({ service }) => service.startOriginals() },
  'api/publish': { POST: ({ service }) => service.publish() },
  'api/favorite': {
    POST: async ({ service, json }) => {
      const { key, favorite } = await json();
      return service.setFavorite({ key, favorite });
    },
  },
  'api/cover': { POST: async ({ service, json }) => service.setCover((await json()).key) },
  'api/photo': { DELETE: async ({ service, json }) => service.deletePhoto((await json()).key) },
});

const jsonAnswer = (value) => ({ type: 'application/json; charset=utf-8', body: JSON.stringify(value) });

const answerApi = async ({ req, service, segments, query }) => {
  assertOwnSite(req);
  for (const [pattern, methods] of API) {
    const params = match(pattern, segments);
    if (!params) continue;
    if (!Object.hasOwn(methods, req.method)) {
      refuse(405, `${req.method} is not possible here.`, { Allow: Object.keys(methods).join(', ') });
    }
    return jsonAnswer(await methods[req.method]({
      service, params, query, json: () => readJson(req), file: (use) => withFileBody(req, use),
    }));
  }
  return refuse(404, 'The admin has no such address.');
};

// ── the page ──────────────────────────────────────────────────────────────────

const isPlainName = (segment) => segment !== '' && !segment.startsWith('.') && !/[/\\\0]/.test(segment);

const answerPage = async ({ req, pageDir, segments }) => {
  const names = segments.length === 1 && segments[0] === '' ? ['index.html'] : segments;
  if (!isRead(req.method)) refuse(405, `${req.method} is not possible here.`, { Allow: 'GET, HEAD' });
  if (!names.every(isPlainName)) refuse(404, 'There is no such page.');
  try {
    return {
      type: PAGE_TYPES[extname(names.at(-1))] ?? 'application/octet-stream',
      body: await readFile(join(pageDir, ...names)),
    };
  } catch (error) {
    if (['ENOENT', 'EISDIR', 'ENOTDIR', 'ENAMETOOLONG'].includes(error.code)) refuse(404, 'There is no such page.');
    throw error;
  }
};

// ── server ────────────────────────────────────────────────────────────────────

// Starts listening at once, so that no caller can choose another address: wait
// for 'listening', or 'error' if the port is taken. A port of 0 picks a free one.
//
// `handleOther({ method, segments })` may answer what is not under /api, with
// `{ type, body }`, or null to leave it to the page's files. It gets only
// requests that passed the same checks.
export const createAdminServer = ({
  service, pageDir, port, handleOther = async () => null, silence = SILENCE_MS,
}) => {
  let ownPort;

  const answer = async (req) => {
    assertOwn(req, ownPort);
    const { segments, query } = parseAddress(req.url);
    if (segments[0] === 'api') return answerApi({ req, service, segments, query });
    return await handleOther({ method: req.method, segments }) ?? answerPage({ req, pageDir, segments });
  };

  // Last, once the whole body has come. A browser sends all of a file before it
  // reads the answer, and if the connection is closed on it first, it reports a
  // network error in place of the reason.
  const respond = async (req, res, { status = 200, headers, type, body }) => {
    drain(req);
    await finished(req).catch(() => {});
    res.writeHead(status, {
      ...HEADERS, ...headers, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body),
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  };

  const server = createServer(async (req, res) => {
    limitSilence(req, req.method === 'PUT' ? silence.photo : silence.other);
    let result;
    try {
      result = await answer(req);
    } catch (error) {
      const { status, message, code, command } = toAdminError(error);
      result = { ...jsonAnswer({ error: message, code, command }), status, headers: error.headers };
    }
    await respond(req, res, result);
  });

  // Node allows a whole request five minutes, and a large photo from a slow disk
  // may need more: limitSilence stands in for that. Without a value of its own, the
  // limit on headers would go too.
  server.requestTimeout = 0;
  server.headersTimeout = HEADERS_TIMEOUT_MS;

  server.once('listening', () => { ownPort = server.address().port; });
  return server.listen(port, ADDRESS);
};
