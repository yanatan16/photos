// Checks that a deployed site works, using only what any visitor can request.
//
//   node scripts/smoke-test.js https://<site address>

import { pathToFileURL } from 'url';

const ATTEMPTS = 5;
const DELAY_MS = 3000;
const REQUEST_TIMEOUT_MS = 5000;
const TOTAL_TIMEOUT_MS = 50_000;

// No such album, but shaped like a real id: any other is refused before the
// Lambda looks it up in S3, which is the part worth testing.
const MADE_UP_ATTEMPT = { id: 'smoke-test-00000000000', password: 'smoke-test' };

// ── checks ────────────────────────────────────────────────────────────────────

// Each check resolves when it passes, optionally with something worth reporting,
// and throws the reason when not.
const check = async (name, verify) => {
  try {
    return { name, ok: true, detail: await verify() };
  } catch (error) {
    return { name, ok: false, detail: error.message };
  }
};

export const resultLine = ({ name, ok, detail }) =>
  `${ok ? 'ok   ' : 'FAIL '} ${name}${detail ? `: ${detail}` : ''}`;

const expect = (condition, reason) => {
  if (!condition) throw new Error(reason);
};

const parseJson = (text, name) => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${name} is not JSON`);
  }
};

// The files a built page loads: its script, and the chunks the build split from
// it, which are named by modulepreload links.
const scriptPaths = (html, pageName) => {
  const tags = html.match(/<(?:script|link)\b[^>]*>/g) ?? [];
  const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]+)"`))?.[1];

  const scripts = tags.map(tag => attribute(tag, 'src')).filter(Boolean);
  expect(scripts.length > 0, `the ${pageName} references no script`);
  const chunks = tags
    .filter(tag => attribute(tag, 'rel') === 'modulepreload')
    .map(tag => attribute(tag, 'href'));
  return [...scripts, ...chunks];
};

export const runChecks = async (siteUrl, fetchImpl = fetch) => {
  const site = new URL(siteUrl);

  // The body is read whatever the status, so that one bad status does not also
  // fail the checks that only need the content.
  const get = async (path, options) => {
    const url = new URL(path, site);
    const response = await fetchImpl(url, options);
    return {
      url,
      status: response.status,
      type: response.headers.get('content-type') ?? '',
      robots: response.headers.get('x-robots-tag') ?? '',
      referrerPolicy: response.headers.get('referrer-policy') ?? '',
      body: await response.text(),
    };
  };
  const expectOk = ({ url, status }) => expect(status === 200, `${url.pathname} returned ${status}`);

  // Requests shared between checks are made once. A failure is reported by
  // whichever checks await it, so it must not count as unhandled before then.
  const shared = (promise) => {
    promise.catch(() => {});
    return promise;
  };
  const files = new Map();
  const getFile = (path) => {
    if (!files.has(path)) files.set(path, shared(get(path)));
    return files.get(path);
  };
  const scriptsOf = (page, pageName) => shared(page.then(({ body }) =>
    Promise.all(scriptPaths(body, pageName).map(getFile))));

  const page = shared(get('/'));
  const scripts = scriptsOf(page, 'home page');
  const clientPage = shared(get('/client/smoke-test'));
  const clientScripts = scriptsOf(clientPage, 'client page');
  const list = shared(get('/data/photos.json'));
  const albums = shared(list.then(({ body }) => {
    const parsed = JSON.parse(body)?.albums;
    expect(Array.isArray(parsed) && parsed.length > 0, 'the photo list has no albums');
    return parsed;
  }));

  // Started now so that, if they hang, they do so together and leave time to retry.
  // The album and its photos, because CloudFront has separate rules for them.
  const privateAlbumFiles = ['/p/smoke-test/album.json', '/p/smoke-test/view/web/a.jpg']
    .map(path => shared(get(path)));
  const unlock = shared(get('/api/unlock', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(MADE_UP_ATTEMPT),
  }));

  return [
    await check('home page', async () => {
      const response = await page;
      expectOk(response);
      expect(response.body.includes('<div id="root">'), 'the page has no <div id="root">');
    }),
    await check('app script', async () => {
      (await scripts).forEach(expectOk);
    }),
    await check('client page', async () => {
      const response = await clientPage;
      expectOk(response);
      expect(response.body.includes('<div id="root">'), 'the page has no <div id="root">');
      expect(response.robots.includes('noindex'), 'the page has no x-robots-tag header with noindex');
      expect(response.referrerPolicy === 'no-referrer', 'the page has no referrer-policy header of no-referrer');
      (await clientScripts).forEach(expectOk);
    }),
    // The admin changes the live site, so none of it belongs on the site. All of
    // its requests go through code that carries this marker.
    await check('no admin code', async () => {
      for (const { url, body } of [...await scripts, ...await clientScripts]) {
        expect(!body.includes('photos-admin'), `${url.pathname} contains the admin marker, photos-admin`);
      }
    }),
    await check('photo list', async () => {
      expectOk(await list);
      await albums;
    }),
    await check('album summary', async () => {
      const response = await get('/albums.json');
      expectOk(response);
      const count = JSON.parse(response.body)?.albums?.length;
      const expected = (await albums).length;
      expect(count === expected, `albums.json has ${count} album(s), the photo list has ${expected}`);
    }),
    await check('album cover', async () => {
      const cover = (await albums)[0]?.cover;
      expect(URL.canParse(cover), `the first album's cover is not an absolute URL: ${cover}`);
      const { host, pathname } = new URL(cover);
      // Reported either way and never a failure: the site is tested at its own
      // address, but a list naming the wrong host shows no photos.
      const listed = `the list names images on ${host}`;

      // The list names the public host. Appending the path to this site's origin,
      // rather than resolving it, keeps a path starting "//" from leaving it.
      try {
        const response = await get(`${site.origin}${pathname}`);
        expectOk(response);
        expect(response.type.startsWith('image/'), `${response.url.pathname} is "${response.type}", not an image`);
      } catch (error) {
        throw new Error(`${error.message} (${listed})`);
      }
      return listed;
    }),
    // A root file of the photos bucket, which the site must not serve.
    await check('private files', async () => {
      const { status } = await get('/exif-cache.json');
      expect(status !== 200, '/exif-cache.json is publicly readable');
    }),
    // S3 refuses a missing file with a 403 too, so the status alone does not show
    // that CloudFront asked for a cookie. Its own error code does.
    await check('private albums', async () => {
      for (const { url, status, body } of await Promise.all(privateAlbumFiles)) {
        expect(status === 403, `${url.pathname} returned ${status}, not 403`);
        expect(body.includes('MissingKey'), `${url.pathname} was refused, but not by CloudFront for having no cookie`);
      }
    }),
    await check('unlock', async () => {
      const { url, status, body } = await unlock;
      expect(status !== 503, `${url.pathname} returned 503: the Lambda failed, probably because it cannot tell a missing album from a denied read`);
      expect(status === 403, `${url.pathname} returned ${status}, not 403`);
      const error = parseJson(body, `the reply of ${url.pathname}`)?.error;
      expect(error === 'wrong', `${url.pathname} gave the error "${error}", not "wrong"`);
    }),
  ];
};

// ── retries ───────────────────────────────────────────────────────────────────

const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// A deploy takes a few seconds to reach every edge, so a failure is tried again.
export const runUntilHealthy = async (run, {
  attempts = ATTEMPTS, delayMs = DELAY_MS, sleep = pause, signal,
} = {}) => {
  let completed;

  for (let attempt = 1; ; attempt += 1) {
    const results = await run();
    if (results.every(result => result.ok)) return results;
    // The deadline cuts off the attempt under way, whose errors would then say
    // only that, so the one before it is what tells what is wrong.
    if (signal?.aborted) return completed ?? results;
    completed = results;
    if (attempt >= attempts) return completed;

    await sleep(delayMs);
    if (signal?.aborted) return completed;
  }
};

// ── entry point ───────────────────────────────────────────────────────────────

const main = async () => {
  const siteUrl = process.argv[2];
  if (!siteUrl || !URL.canParse(siteUrl)) {
    throw new Error('Usage: node scripts/smoke-test.js <site URL>');
  }

  // One deadline for the whole run, so that a site that hangs cannot hold up CI.
  const deadline = AbortSignal.timeout(TOTAL_TIMEOUT_MS);
  const timedFetch = (url, options) => fetch(url, {
    ...options,
    signal: AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });

  const results = await runUntilHealthy(() => runChecks(siteUrl, timedFetch), { signal: deadline });
  for (const result of results) console.log(resultLine(result));
  if (!results.every(result => result.ok)) process.exitCode = 1;
};

const isEntryPoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  main().catch(error => {
    console.error('Error:', error.message);
    process.exit(1);
  });
}
