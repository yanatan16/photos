# AWS Stage 3a: Private Albums, AWS Side and Client Page

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** AWS can hold private client albums, and a client with a link and password can open one, browse it and download from it.

**Architecture:** The existing CloudFront distribution gains a private bucket behind signed cookies (`/p/*`), an unlock API (`/api/unlock`) and a separate client page (`/client/<id>`). Two Lambdas check passwords and build zips. Nothing creates private albums yet: the admin does that in stage 3b, a separate plan and pull request.

**Tech Stack:** Node 22, AWS SDK v3, CDK (TypeScript), React 18, Vite 6. New dependencies, in `infra/package.json` only: `esbuild` (dev), `yazl`, `@aws-sdk/client-s3`, `@aws-sdk/client-ssm`, `@aws-sdk/cloudfront-signer`, `@aws-sdk/lib-storage`. In the root `package.json`, dev only: `@aws-sdk/client-ssm`.

**Spec:** `docs/superpowers/specs/2026-12-23-aws-private-albums-design.md` ("Storage", "Getting in", "What the client sees", "Deploying", "Testing")

## Global Constraints

- **Nobody runs anything against AWS while building this**: no `cdk deploy`/`diff`, setup script, upload, publish or admin command. Tests use fakes and never read `.env`.
- The repo and its Actions logs are public: no account IDs, emails, bucket names or distribution IDs in commits, and **no new stack outputs**, because `cdk deploy` prints them.
- CloudFront may read only `p/*` in the private bucket, never `access/*`.
- An unknown link and a wrong password get the same reply.
- `<id>` is 128 random bits as base64url: exactly 22 characters of `[A-Za-z0-9_-]`.
- Cookies: `Path=/p/<id>`, `Secure`, `HttpOnly`, `SameSite=Lax`, 7 days, no `Domain`.
- Client pages send `noindex` and `no-referrer`. `album.json` is never stored by browser or CDN caches.
- Lambdas never log a password, album id or album name.
- Existing public URLs and behaviour do not change.
- Style: `infra/**/*.ts` has double quotes and no semicolons; other JavaScript has single quotes and semicolons. Comments say why, not what.
- Root tests: `npm test`. Infra tests: `npm test --prefix infra`. Build: `npm run build`.

## Stored formats

`access/<id>.json`:

```json
{ "name": "Smith Family", "slug": "smith-family", "createdAt": "ISO date",
  "password": { "salt": "base64", "hash": "base64" } }
```

`p/<id>/album.json`. All addresses are site paths. `fullSize` (bytes) and `fullTag` (S3 ETag) are both null until the original is uploaded. `zip` is null when there is none for the current photos:

```json
{ "name": "Smith Family",
  "photos": [{ "filename": "a.jpg", "date": null, "camera": null, "lens": null,
    "focalLength": null, "aperture": null, "shutter": null, "iso": null,
    "thumbnail": "/p/<id>/view/thumb/a.jpg", "web": "/p/<id>/view/web/a.jpg",
    "url": "/p/<id>/full/a.jpg", "fullSize": 123, "fullTag": "\"etag\"" }],
  "zip": { "state": "building | ready | failed", "fingerprint": "hex",
    "startedAt": "ISO date", "url": null, "size": null } }
```

The zip is stored at `p/<id>/full/<first 16 of fingerprint>/<slug>.zip`. The fingerprint folder means a new zip never replaces one being downloaded or cached.

## Review Focus

- The password is typed with capitals, spaces for hyphens, or stray spaces: it still works (Task 1).
- Photos change while a zip is being built: the zip is not offered and the newer `album.json` survives (Task 2).
- The browser refuses cookies: the page says so, rather than asking for the password forever (Task 5).
- The cookie expires mid-visit: the page returns to the password form instead of showing broken images (Task 5).
- S3 or SSM fails while unlocking: the client is told to try later, not that the password is wrong (Tasks 1, 5).

## File Structure

| File | Responsibility |
|---|---|
| `scripts/clientPassword.js` | Normalize, hash and verify passwords. Node built-ins only |
| `scripts/clientAlbumFormat.js` | Private keys, id check, zip fingerprint. Node built-ins only |
| `infra/lambda/unlock.mjs`, `infra/lambda/zip.mjs` | The two Lambdas |
| `scripts/setup-client-key.js` | One-time signing key setup |
| `infra/lib/client-albums.ts` | Construct: private bucket, key group, API, Lambdas, behaviors |
| `client.html`, `src/client/` | The client page |

---

### Task 1: Passwords and the unlock Lambda

**Files:**
- Create: `scripts/clientPassword.js`, `scripts/clientAlbumFormat.js`, `infra/lambda/unlock.mjs`, and tests `scripts/clientPassword.test.js`, `scripts/clientAlbumFormat.test.js`, `infra/lambda/unlock.test.mjs`
- Modify: `infra/package.json` (dependencies; `test` becomes `jest && node --test "lambda/**/*.test.mjs"`), `infra/package-lock.json`

**Interfaces — Produces:**
- `normalizePassword(text) => string`: lower case; each run of whitespace or hyphens becomes one `-`; none at either end
- `hashPassword(password) => Promise<{ salt, hash }>`: 16-byte random salt, 32-byte scrypt hash, `N = 2 ** 15, r = 8, p = 1`, `maxmem` 64 MiB, over the normalized password
- `verifyPassword(password, { salt, hash }) => Promise<boolean>`: compares with `timingSafeEqual`
- `isAlbumId(value) => boolean`; `accessKey(id)`, `albumJsonKey(id)`, `thumbKey(id, filename)`, `webViewKey(id, filename)`, `fullKey(id, filename)`, `zipKey(id, fingerprint, slug)`
- `zipFingerprint(photos) => string | null`: sha256 hex of `JSON.stringify` of the `[filename, fullTag]` pairs sorted by filename; null if there are no photos or any `fullTag` is null
- `createUnlock({ loadAccess, loadPrivateKey, keyPairId, siteOrigin, now = Date.now }) => async (event) => response`, plus `handler`, which builds its real dependencies on first use. Environment: `PRIVATE_BUCKET`, `SIGNING_KEY_PARAMETER`, `KEY_PAIR_ID`, `SITE_ORIGIN`

- [ ] **Step 1: Write failing tests** for both scripts modules: `' Red  Fox-Lamp Sun '` verifies against a hash of `red-fox-lamp-sun`; a wrong password does not; two hashes of one password differ; `isAlbumId` refuses 21 and 23 characters, `/`, `.`, and non-strings; every key matches "Stored formats"; the fingerprint ignores photo order and changes with a filename or tag
- [ ] **Step 2: Run them** with `node --test scripts/clientPassword.test.js scripts/clientAlbumFormat.test.js`. Expected: FAIL, modules not found
- [ ] **Step 3: Implement both modules.** Rerun: PASS
- [ ] **Step 4: Write failing unlock tests**, with a key pair generated in the test and API Gateway payload format 2.0 events:
  - A correct password returns 204 and exactly three cookies in the response's `cookies` array: `CloudFront-Policy`, `CloudFront-Signature`, `CloudFront-Key-Pair-Id`, each with the attributes in Global Constraints and `Max-Age=604800`
  - The decoded policy names only `https://photos.joneisen.me/p/<id>/*`, expires 7 days after `now`, and its signature verifies with the public key (RSA-SHA1; undo CloudFront's `-_~` substitutions first)
  - A wrong password, an unknown id (`loadAccess` resolves null) and a malformed id all return the same status 403, headers and body `{"error":"wrong"}`, with no cookies. The unknown id still runs one scrypt, against a fixed dummy hash, so timing does not tell them apart
  - A body that is not JSON, a missing or non-string password, or one over 200 characters returns that same 403. A base64-encoded body is decoded
  - `loadAccess` or `loadPrivateKey` rejecting returns 503 `{"error":"unavailable"}`, and the next request asks again rather than reusing the failure
  - The private key is loaded once across two successful requests
  - Every response has `cache-control: no-store`
- [ ] **Step 5: Implement `unlock.mjs`** with `getSignedCookies` from `@aws-sdk/cloudfront-signer` and a custom policy. Only S3's `NoSuchKey` means an unknown album. Log failures by error name only
- [ ] **Step 6: Run** `npm test && npm test --prefix infra`. Expected: PASS
- [ ] **Step 7: Commit** `Add the password check for private albums`

### Task 2: The zip Lambda

**Files:**
- Create: `infra/lambda/zip.mjs`, `infra/lambda/zip.test.mjs`
- Modify: `infra/package.json`, `infra/package-lock.json` if a dependency is missing

**Interfaces:**
- Consumes: `isAlbumId`, `albumJsonKey`, `fullKey`, `zipKey`, `zipFingerprint` from `scripts/clientAlbumFormat.js`; `slugFromName` from `scripts/albumNames.js`
- Produces: `createZipBuilder({ store, now }) => async ({ id, fingerprint }, { getRemainingTimeInMillis }) => { state: 'ready' | 'skipped' | 'failed' }` and `handler`. Environment: `PRIVATE_BUCKET`. `store` wraps S3 so that tests can fake it: `loadAlbum(id) => { album, etag }`, `saveAlbum(id, album, etag)` (S3 `IfMatch`; throws `code: 'ECONFLICT'` on 412 or 409), `openOriginal(key, tag) => stream` (`IfMatch: tag`), `putZip(key, stream, { filename, totalBytes, signal }) => size`, `listZips(id) => keys`, `remove(key)`

- [ ] **Step 1: Write failing tests** against an in-memory `store`:
  - The zip holds every original byte for byte, uncompressed (method 0), under its filename, including a non-ASCII one. `album.json` then has `zip.state` `ready` with `url` (a site path), `size` and `fingerprint`
  - Originals are opened one at a time, each only after the one before has ended
  - If the fingerprint asked for is not `zipFingerprint(album.photos)` at the start, it does nothing and returns `skipped`
  - If the photos change during the build, the newer `album.json` is left as it is, the new zip is removed, and the result is `skipped`
  - If only the name changes during the build (`saveAlbum` conflicts once), it reloads, keeps the new name and records the zip
  - If an original cannot be read, `zip.state` becomes `failed` with `url` null, unless the photos have changed; no zip is left behind; the result is `failed`
  - With under 30 seconds of Lambda time left it aborts the upload and records `failed`
  - After success, that album's older zips are removed, and nothing else is
  - An invalid `id` is refused before any call to `store`
- [ ] **Step 2: Run** `node --test infra/lambda/zip.test.mjs`. Expected: FAIL, module not found
- [ ] **Step 3: Implement** with `yazl` (`compress: false`, each entry's `size` given) piped into `Upload` from `@aws-sdk/lib-storage`: `queueSize` 4, `partSize` the larger of 16 MiB and `totalBytes / 9000` rounded up. Stored with `application/zip`, `Content-Disposition: attachment` and a safely quoted filename. An error in any stream must reject the build, never hang it
- [ ] **Step 4: Run it again.** Expected: PASS
- [ ] **Step 5: Check over 4 GB once, by hand**, in a throwaway script outside the repo: five generated 1 GiB streams through the same zip code into a counting sink. The output must exceed 5 GiB and its last 64 KiB contain the zip64 end record `50 4b 06 06`. Put the result in the report
- [ ] **Step 6: Run** `npm test --prefix infra`, then **commit** `Build an album's zip in a Lambda`

### Task 3: The signing key

**Files:**
- Create: `scripts/clientKey.js`, `scripts/clientKey.test.js`, `scripts/setup-client-key.js`
- Modify: `scripts/s3client.js` (`createSsmClient`, guarded like the others), `scripts/s3client.test.js`, `package.json` (script `setup:client-key`; dev dependency), `package-lock.json`

**Interfaces — Produces:**
- `KEY_PARAMETER = '/photos/client-signing-key'`; `PUBLIC_KEY_PATH`, which is `infra/client-signing-key.pub.pem`
- `ensureClientKey({ client, publicKeyPath }) => Promise<{ created: boolean }>`

- [ ] **Step 1: Write failing tests** with a fake SSM client and a temp folder:
  - With no parameter, it stores a 2048-bit RSA private key (PEM) as a `SecureString` with `Overwrite: false`, then writes the matching SPKI public PEM
  - With a parameter already there, it writes the public key derived from it, and sends no `PutParameter`
  - If `PutParameter` fails, no file is written
  - If another run created the parameter first (`ParameterAlreadyExists`), it uses the stored one
  - The private key never appears in an error or in anything returned
- [ ] **Step 2: Run them**: FAIL. **Step 3: Implement.** The command imports `./env.js` first, prints only what it did and that the `.pub.pem` file should be committed. **Step 4: Run them**: PASS
- [ ] **Step 5: Run** `npm test`, then **commit** `Add the one-time signing key setup`

### Task 4: Infrastructure

**Files:**
- Create: `infra/lib/client-albums.ts`, `infra/test/client-albums.test.ts`
- Modify: `infra/lib/site-stack.ts`, `infra/bin/infra.ts`, `infra/lib/config.ts`, `infra/test/site-stack.test.ts`, `infra/test/config.test.ts`, `infra/package.json` and its lock file

**Interfaces:**
- Consumes: both Lambda entry files and their environment variables; `/photos/client-signing-key`; `infra/client-signing-key.pub.pem`
- Produces: `SiteStackProps` gains `clientPublicKey: string`; `readClientPublicKey(path) => string` in `config.ts`, which throws `Run \`npm run setup:client-key\` and commit infra/client-signing-key.pub.pem` when the file is missing. So CI stays red, and nothing can deploy, until Jon has run the setup. Do not create a stand-in file

- [ ] **Step 1: Write failing tests.** Generate the public key in the test. Turn off Lambda bundling there with the context `"aws:cdk:bundling-stacks": []`
  - The private bucket has the photos bucket's settings: blocks public access, needs TLS, is retained and versioned, expires old versions after 30 days, aborts multipart uploads after 1 day
  - The only `Allow` for CloudFront in the private bucket's policy is `s3:GetObject` on `<bucket>/p/*`, limited to this distribution
  - Behaviors, in order: `/assets/*` → site, `/albums.json` → photos, `/client/*` → site, `/api/*` → API, `/p/*/album.json` → private, `/p/*` → private, `/*/*` → photos, default → site
  - Exactly the two `/p/` behaviors have `TrustedKeyGroups`, and it is this stack's group
  - `/p/*/album.json` and `/api/*` use the managed `CachingDisabled` policy; `/p/*/album.json` also sends `Cache-Control: no-store`, overriding the origin
  - `/client/*` has a viewer-request CloudFront Function that rewrites every address to `/client.html`, and sends `X-Robots-Tag: noindex`, `Referrer-Policy: no-referrer` and the headers of the managed security policy. Both `/p/` behaviors send the first two as well
  - `/api/*` allows POST and forwards all but the Host header. The API has only `POST /api/unlock`, throttled to 5 a second with a burst of 10
  - The unlock role can read only `access/*`, list only that prefix (so a missing album is `NoSuchKey`, not access denied), and read only the signing parameter. The zip role can read, write and delete only `p/*`, list only that prefix, and cannot read the parameter
  - Unlock: 512 MB, 10 seconds. Zip: 1769 MB, 15 minutes, no automatic retries. Both: `nodejs22.x`, one month of logs
  - The stack's outputs are the same four as before
- [ ] **Step 2: Run** `npm test --prefix infra`. Expected: FAIL
- [ ] **Step 3: Implement.** `NodejsFunction` with `externalModules: []`, so that nothing depends on the Lambda runtime's SDK. `S3BucketOrigin.withOriginAccessControl` grants the whole bucket by itself: pass it an imported reference to the bucket, add the narrow statement by hand, and acknowledge the CDK warning
- [ ] **Step 4: Run it again**: PASS
- [ ] **Step 5: Synthesize for real** with the dummy values in `ci.yml` and a temporary public key file, which proves that both Lambdas bundle. Load each bundled file with `node -e "require(...)"` to prove that it starts and exports `handler`. Delete the temporary key
- [ ] **Step 6: Commit** `Add storage, routes and Lambdas for private albums`

### Task 5: The client page

**Files:**
- Create: `client.html`, `src/client/main.jsx`, `src/client/ClientApp.jsx`, `src/client/PasswordForm.jsx`, `src/client/ClientGallery.jsx`, `src/client/client.css`, `src/client/clientAlbum.js`, `src/client/clientAlbum.test.js`
- Modify: `vite.config.js` (build both pages), `src/components/PhotoGrid.jsx`, `src/components/PhotoViewer.jsx`, `src/components/PhotoViewer.css`

**Interfaces — Produces**, in `clientAlbum.js`:
- `albumIdFromPath(pathname) => string | null`
- `loadAlbum(id, fetchImpl) => Promise<{ status: 'ready', album } | { status: 'locked' }>`: 403 is locked; anything else unexpected throws. Uses `cache: 'no-store'`
- `unlock(id, password, fetchImpl) => Promise<'ok' | 'wrong' | 'busy'>`: 204, 403, 429; anything else throws
- `openAlbum(id, password, fetchImpl) => Promise<{ status: 'ready', album } | { status: 'wrong' | 'busy' | 'cookies' }>`: unlocks, then loads; `cookies` when it is still locked after a correct password
- `formatSize(bytes) => string`: `1.2 GB`, `48 MB`

- [ ] **Step 1: Write failing tests** for every function and outcome above. **Step 2: Run them**: FAIL. **Step 3: Implement `clientAlbum.js`**; rerun: PASS
- [ ] **Step 4: Build the page**, reusing `PhotoGrid` and `PhotoViewer` inside a `HashRouter`:
  - Loading, then the gallery or the password form. The form shows no album name. Its messages: wrong, "That password did not work. Check it and try again."; busy, "Too many tries just now. Wait a moment and try again."; cookies, "The password is right, but this browser is blocking the cookie that opens the album. Allow cookies for this site and try again."; failure, "Something went wrong. Try again in a moment."
  - The gallery shows the album name, the photo count, and `Download all <size>` only when `zip.state` is `ready`. The browser tab shows the album name once open, and "Private album" before
  - Photos with `fullSize: null` show "Full size coming soon" in place of the download link. Public photos have no `fullSize` and keep today's behaviour exactly, license notice included. Client pages never show the license notice
  - When an image fails to load, or before any download starts, it loads `album.json` again, one request at a time. If locked, it returns to the password form with "Enter the password again to continue."
  - An address with no valid id shows "This link is incomplete. Check that you copied all of it."
  - No links into the public site. `client.html` has `robots` `noindex` and `referrer` `no-referrer` meta tags
  - The password field has a label, `autocomplete="current-password"` and a show/hide button. Messages are announced (`role="alert"`). It works at 360px wide
- [ ] **Step 5: Run** `npm test && npm run build`. Expected: PASS, and `dist/` has both pages. `grep -r photos-admin dist` finds nothing
- [ ] **Step 6: Commit** `Add the page where clients open private albums`

### Task 6: Publishing, smoke test and docs

**Files:**
- Modify: `scripts/publish-site.sh`, `scripts/smoke-test.js`, `scripts/smoke-test.test.js`, `.github/workflows/ci.yml`, `README.md`, `CLAUDE.md`

- [ ] **Step 1: Write failing smoke tests.** `runChecks` gains:
  - `client page`: `/client/smoke-test` returns 200, contains `<div id="root">`, and has an `x-robots-tag` header with `noindex`
  - `private albums`: `/p/smoke-test/album.json` returns 403 with CloudFront's `MissingKey` in the body. A plain `AccessDenied` fails, because it means the request got past the cookie check to S3
  - `unlock`: POST `/api/unlock` with a made-up valid-looking id and password returns 403 and `{"error":"wrong"}`
  - `no admin code` now reads every script and `modulepreload` file of both pages, because two pages make the build split shared code into chunks
- [ ] **Step 2: Run** `node --test scripts/smoke-test.test.js`: FAIL. **Step 3: Implement**, passing request options through `timedFetch`. Rerun: PASS
- [ ] **Step 4: `publish-site.sh`** refuses to run without `dist/client.html`, uploads it with `no-cache` after the assets, and invalidates `/client.html` and `/client/*` too. `ci.yml` also requires `dist/client.html` before its marker check
- [ ] **Step 5: Docs.** README: the one-time `npm run setup:client-key`, and how to look up the private bucket's name with the AWS CLI, as it is not an output. CLAUDE.md: the private bucket, the routes and the two formats, briefly; private albums cannot be created until the admin supports them
- [ ] **Step 6: Run** `npm test && npm test --prefix infra && npm run build && bash -n scripts/publish-site.sh`, then **commit** `Publish and check the client page`
