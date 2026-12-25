# AWS Stage 2: Local Admin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `npm run admin` opens a browser page on Jon's laptop to create, fill and manage public albums, with changes live without a deploy.

**Architecture:** A small Node HTTP server on `127.0.0.1` serves a separately built React page and a JSON API. The API calls the same functions as the existing commands, which are first extracted and made safe to run side by side. Dropped originals are copied to a staging folder; small versions upload first and originals wait in the existing queue.

**Tech Stack:** Node 22 ES modules, `node:http`, `node --test`, AWS SDK v3, sharp, React 18, Vite 6. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-23-aws-private-albums-design.md` ("Stages" item 2; "Admin"; "Testing"). Approved additions: renaming an album, and a **Publish albums** button. There is deliberately no deploy button.

## Global Constraints

- Public albums only. Show no private option, link or password control; stage 3 adds them.
- The server listens on `127.0.0.1` only and refuses any request whose Host or Origin is not its own.
- Every AWS call goes through `createS3Client` / `createCloudFrontClient`, whose guard refuses the wrong account. Never bypass it.
- The repo and its logs are public: no account IDs, emails, bucket names or distribution IDs in commits.
- No admin code or controls in the published site. The admin page carries the marker `photos-admin`.
- `data/photos.json`, `albums.json` and the root JSON files keep their data shapes. Existing commands keep their arguments, output and exit codes unless a task says otherwise.
- Reserved album slugs stay refused: `client`, `api`, `p`, `assets`, `data`.
- Originals upload only when asked. A staged copy is deleted only after S3 confirms that upload, or when its photo or album is deleted, replaced or discarded.
- Tests never touch AWS, GitHub or the real `.env`, `.pending-originals.json` or `.staged-originals/`; use temp folders outside the repo and injected fakes. **Implementers never run upload, publish, process, favorite, set-cover, set-lens, `s3 mv`/`rm`, `npm run dev` or `npm run admin`: they change the live site.** `npm run admin:demo` is safe.
- Tests: `npm test`; build: `npm run build`.

## Review Focus

- `.pending-originals.json` is damaged: stop with an error naming the file; never treat it as empty, overwrite it, or delete staged photos because of it (Tasks 1, 4).
- A photo is replaced while its older original is uploading: the newer waiting original stays queued and its staged copy survives (Task 2).
- A rename is cut off partway: running it again finishes it, and no photo is ever missing from both names (Task 3).
- The AWS sign-in expires during a session: the page shows the sign-in command, and work continues after signing in without restarting (Tasks 4, 6).
- The disk fills while copying dropped photos: that file is reported, no partial copy is kept or uploaded (Task 4).

## File Structure

| File | Responsibility |
|---|---|
| `scripts/fileLock.js` | Cross-process lock, moved from `publishList.js` |
| `scripts/uploadPhotos.js`, `scripts/uploadOriginals.js` | Upload logic shared by commands and admin |
| `scripts/albumNames.js`, `scripts/albumActions.js` | Album slugs; rename and delete a whole album |
| `scripts/admin/staging.js` | Staged copies and the admin's local state file |
| `scripts/admin/service.js` | What the admin can do; no HTTP |
| `scripts/admin/http.js`, `scripts/admin/index.js` | Routes and request checks; start-up |
| `scripts/admin/demo.js`, `scripts/testing/fakeS3.js` | The admin against in-memory storage |
| `admin/` | The page: `index.html`, `vite.config.js`, `src/` |

---

### Task 1: Make shared edits safe

**Files:**
- Create: `scripts/fileLock.js`, `scripts/fileLock.test.js`, `scripts/testing/fakeS3.js`
- Modify: `scripts/publishList.js`, `scripts/jsonStore.js`, `scripts/{exif,favorites,covers,lensOverrides}Store.js`, `scripts/pendingOriginals.js`, `scripts/favorite.js`, `scripts/set-cover.js`, `scripts/set-lens.js`, `scripts/deletePhoto.js`, `scripts/devApiServer.js`, `scripts/upload-photos.js`, `scripts/process.js`, `.gitignore`, and matching tests

**Interfaces — Produces:**
- `createFileLock({ path, timeoutMs, pollMs, isAlive }) => () => Promise<release>` (moved; `path` now required)
- `createExclusive(lock) => (fn) => Promise<T>`: runs `fn` holding `lock`, queues callers within the process, always releases
- `createJsonStore(...)` gains `update(change: (current) => next) => Promise<next>`; it does not save when `next === current`
- `updateFavorites`, `updateCovers`, `updateLensOverrides`, `updateExifCache`: each store's `update`
- `createPendingQueue({ path = PENDING_PATH }) => { load(), add(entry), remove(key), removeEntry(entry), update(change) }`
- `createFakeS3(initial: Record<key, Buffer|string>) => { client, objects: Map, failOn(commandName, key, error) }`, supporting Get (with Range), Put, Copy, Delete, Head and paginated ListObjectsV2

- [ ] **Step 1: Failing tests, `fileLock.test.js`:** move the existing lock tests here; add `an unreadable lock file older than 10 seconds is taken over`, `a fresh empty lock file is waited on`, `createExclusive runs overlapping callers one at a time`, `createExclusive releases after a throw`.
- [ ] **Step 2: Failing tests, `jsonStore.test.js`:** `overlapping updates both survive` (two parallel `update` calls adding different keys; both present), `update does not save an unchanged value`, `update does not save after a failed read`.
- [ ] **Step 3: Failing tests, `pendingOriginals.test.js`:** `load throws on a damaged file and names it` (message contains the path; replaces any test expecting `[]`), `a missing file is an empty queue`, `add on a damaged file leaves its bytes unchanged`, `two queue instances on one path keep both entries`, `removeEntry keeps an entry whose localPath differs`.
- [ ] **Step 4:** Run `npm test`. Expected: the new tests fail.
- [ ] **Step 5: Implement.** All four stores share one lock, `.edit.lock`; the queue uses `.pending-originals.lock`; publishing keeps `.publish.lock`. Lock order is edit, then queue; never publish while holding either. The queue writes a temp file beside the target, then renames it. Git-ignore both locks.
- [ ] **Step 6: Convert every load-change-save** in the listed scripts to `update`. `process.js` saves only entries it produced, merged through `update`, instead of its whole in-memory cache. `deletePhoto` also removes the photo's EXIF entry, and clears the CDN even when a delete fails partway.
- [ ] **Step 7:** Check none is left: `grep -rnE 'save(Favorites|Covers|LensOverrides|ExifCache)' scripts` shows no caller outside tests. Run `npm test`. Expected: all pass.
- [ ] **Step 8: Commit** `Make edits from two programs at once safe`

### Task 2: Share the upload code

**Files:**
- Create: `scripts/uploadPhotos.js`, `scripts/uploadOriginals.js`, and tests
- Modify: `scripts/upload-photos.js`, `scripts/upload-originals.js` (argument handling and terminal display only), their tests

**Interfaces — Produces:**
- `uploadPhotos({ client, bucketName, items: [{ filePath, key }], queue, concurrency = 6, replacedKeys = new Set(), hooks, send = uploadToS3, clear = clearCdn, updateExif = updateExifCache }) => Promise<{ results: [{ item, error? }], exifSaved }>`
- `checkAndPublish({ client, bucketName, album, failureCount, exifSaved, publish }) => Promise<{ published: boolean, reason: string|null }>`; wraps the existing `publishSkipReason` checks
- `uploadOriginals({ client, bucketName, queue, entries = queue.load(), concurrency = 6, hooks, send, clear, isStaged = () => false, removeStaged }) => Promise<{ results, dropped: entry[] }>`
- `hooks`: `{ onStart(item), onNote(item, text), onTotal(item, bytes), onProgress(item, bytes), onFinish(item, { error }?) }`, all optional

- [ ] **Step 1: Failing tests, `uploadPhotos.test.js`** with `createFakeS3` and small sharp-made JPEGs: `thumbnail lands before web, then the original is queued`, `a failed photo is not queued and gets no EXIF entry`, `one bad photo does not stop the rest`, `replaced keys clear both small versions from the CDN`, `an incomplete album is not published and says why`.
- [ ] **Step 2: Failing tests, `uploadOriginals.test.js`:** `a confirmed original leaves the queue, then its staged copy is removed`, `a size mismatch after upload keeps the queue entry and the staged copy`, `a photo replaced mid-upload keeps its newer entry and staged copy`, `a file that is not staged is never deleted`, `a missing local file is dropped and reported`.
- [ ] **Step 3:** Run `npm test`. Expected: the new tests fail.
- [ ] **Step 4: Implement** by moving code, not rewriting it. S3 confirming an original means the upload resolved and a `HeadObject` returns the local size. Use `queue.removeEntry` after each upload.
- [ ] **Step 5:** Reduce the two commands to parsing, selection and display over these functions. Run `npm test`. Expected: all pass, with no existing assertion about output or exit codes weakened.
- [ ] **Step 6: Commit** `Share upload logic between the commands and the admin`

### Task 3: Whole-album actions

**Files:**
- Create: `scripts/albumNames.js`, `scripts/albumActions.js`, and tests
- Modify: `scripts/s3.js`, `scripts/s3.test.js`

**Interfaces — Produces:**
- `slugFromName(name) => string`, and `displayName(slug) => { name, year }` (the logic now private to `albumList.js`, moved and imported there)
- `assertNewSlug(slug, existingSlugs)`: throws if empty, reserved, or taken ignoring case
- `renameAlbum({ client, bucketName, from, to, queue, stores, clear }) => Promise<void>`
- `deleteAlbum({ client, bucketName, slug, queue, stores, clear }) => Promise<void>`
- `stores` is `{ favorites, covers, lensOverrides, exif }`, each with `load` and `update`, defaulting to the real ones. Neither function publishes.

- [ ] **Step 1: Failing tests, `albumNames.test.js`:** `"2026 Hardrock 100"` → `2026-hardrock-100`, displayed as `Hardrock 100`, year `2026`; `"Brad's Birthday"` → `brad's-birthday`; `"Café / Été"` → `cafe-ete`; `"  A -- B "` → `a-b`; `"!!!"`, `"Client"` and `"SMITH family"` beside `smith-family` are refused by `assertNewSlug`. Allowed characters are `a-z`, `0-9`, `'` and `-`.
- [ ] **Step 2: Failing tests, `albumActions.test.js`:**
  - rename: `carries favorites, cover, lens fixes, EXIF and waiting originals`; `handles spaces in file names`; `refuses a target that holds other photos`; `a rename that fails on any copy or delete finishes when run again` (fail at each operation in turn; after every failure each photo exists under at least one name); `leaves an album whose name starts the same alone` (`fall` and `fall-2`)
  - delete: `removes objects, all metadata and waiting originals`; `can be run again after a failure`; `leaves other albums untouched`
- [ ] **Step 3:** Run `npm test`. Expected: the new tests fail.
- [ ] **Step 4: Implement.** Rename in this order: check target, copy every object, add metadata under the new keys, point queue entries at the new keys, delete old objects, drop old metadata, clear both names from the CDN. The target may already hold objects only if each matches a source object by relative path and size, which is a rename being resumed; objects already moved are absent from the source, so also accept targets whose album has a rename recorded in `.admin-rename.json` (`{ from, to }`, written before the first copy and removed at the end, git-ignored). Delete in this order: queue entries, objects, CDN, metadata.
- [ ] **Step 5:** `s3 mv <album> <album>` uses `renameAlbum`, and `s3 rm <album>` uses `deleteAlbum`. Single-file `mv` and `rm` are unchanged. Run `npm test`. Expected: all pass.
- [ ] **Step 6: Commit** `Rename and delete whole albums with their metadata`

### Task 4: Staging and the admin service

**Files:**
- Create: `scripts/admin/staging.js`, `scripts/admin/service.js`, `scripts/admin/errors.js`, and tests
- Modify: `.gitignore` (`.staged-originals/`, `.admin-state.json`)

**Interfaces**
- Consumes: Tasks 1–3 as listed there; `loadAlbumList`, `createPublisher` from `publishList.js`
- Produces:
- `createStaging({ dir, statePath }) => { stage({ key, stream }) => Promise<{ id, key, localPath, size }>, uploads(), finish(id), discard(id), drafts(), addDraft(slug), removeDraft(slug), renameAlbum(from, to), sweep(queueEntries), isStaged(path), removeStaged(path), bytes() }`
- `AdminError(message, { status, code })`, and `toAdminError(error)`, which maps expired or missing sign-ins to `{ status: 401, code: 'sign-in', command: 'aws sso login --profile personal' }`
- `createService(deps) =>` these methods, all async:
  - `state()` → `{ albums: [{ id, name, year, count, cover, draft, waiting, photos }], originals: { count, bytes }, stagedBytes, interrupted: [{ id, key }], jobs: Job[], publish: { state: 'idle'|'running'|'failed', message } }`; each photo adds `key`, `favorite`, `isCover`, `waiting`
  - `status()` → the same without `albums`, and without calling AWS
  - `previewName(name)` → `{ slug, name, year }`; `createAlbum(name)` → `{ slug }`
  - `stagePhoto({ album, filename, replace, stream })` → `{ id }`
  - `startUpload({ album, ids })`, `startOriginals()` → `{ jobId }`; `discardUploads(ids)`
  - `setFavorite({ key, favorite })`, `setCover(key)`, `deletePhoto(key)`, `renameAlbum({ from, name })`, `deleteAlbum(slug)`, `publish()`
- `Job`: `{ id, kind: 'photos'|'originals', album, state: 'running'|'done'|'failed', total, done, bytesDone, items: [{ key, state, note, error }], message }`

- [ ] **Step 1: Failing tests, `staging.test.js`:** `a stream that fails leaves no file and no record`; `a finished copy survives a new instance`; `sweep removes only folders that nothing refers to`; `sweep leaves a copy still being written`; `a damaged state file throws and nothing is removed`; `isStaged refuses paths outside the folder, including ..`.
- [ ] **Step 2: Failing tests, `service.test.js`** with `createFakeS3`:
  - `refuses unsupported files by name` (`.cr3`, `.heic`, `.tiff`, `.xmp`; status 415), `refuses file names with a slash, a leading dot or control characters` (400)
  - `an existing file name needs replace` (409, code `exists`; covers a photo in S3, one waiting and one staged)
  - `a draft appears in state, then becomes an album after its first upload`
  - `a finished batch publishes once`; `a batch with a failure does not publish, says why, and its failed photos can be started again`
  - `rename, delete and photo delete are refused while a job uses that album` (409, code `busy`)
  - `the last photo of an album can be deleted`
  - `a change that saved but failed to publish reports publish.state failed`; `publish() clears it`
  - `a damaged queue stops uploads and leaves staged copies alone`
  - `an expired sign-in maps to 401 and the next call after signing in works`
- [ ] **Step 3:** Run `npm test`. Expected: the new tests fail.
- [ ] **Step 4: Implement staging.** One folder per photo, `.staged-originals/<uuid>/<filename>`, written as `.part` and renamed when complete. `.admin-state.json` holds `{ drafts, uploads }`; an upload leaves it only after the queue has its entry. Sweep at start-up and after each job.
- [ ] **Step 5: Implement the service.** Jobs live in memory and hold their album until they end; an originals job holds every album it uploads to, though adding photos to those stays allowed. Edits return once saved and publish in the background. Albums come from the bucket, not the published list, so unpublished photos show. Create AWS clients per operation so that a new sign-in is picked up.
- [ ] **Step 6:** Run `npm test`. Expected: all pass. **Commit** `Add the admin's staging and service`

### Task 5: Local server and demo

**Files:**
- Create: `scripts/admin/http.js`, `scripts/admin/http.test.js`, `scripts/admin/index.js`, `scripts/admin/demo.js`, `admin/index.html`, `admin/vite.config.js`, `admin/src/main.jsx` (a placeholder heading)
- Modify: `package.json` (`admin`, `admin:demo`), `.gitignore` (`.admin-dist/`)

**Interfaces**
- Consumes: `createService`, `AdminError`, `toAdminError`
- Produces: `createAdminServer({ service, pageDir, port }) => http.Server`, and this API. Errors are `{ error, code?, command? }`.

```
GET    /api/state                 GET    /api/status
GET    /api/name?name=            POST   /api/albums {name}
PATCH  /api/albums/:slug {name}   DELETE /api/albums/:slug
PUT    /api/albums/:slug/photos/:filename?replace=1   raw file body → {id}
POST   /api/albums/:slug/uploads {ids}                DELETE /api/uploads {ids}
POST   /api/originals             POST   /api/publish
POST   /api/favorite {key, favorite}   POST /api/cover {key}   DELETE /api/photo {key}
```

- [ ] **Step 1: Failing tests, `http.test.js`** on a real server at port 0: `listens on 127.0.0.1 only`; `refuses a foreign Host` (403); `refuses a foreign Origin on any request` (403); `refuses a change with no Origin` (403); `accepts localhost and 127.0.0.1 with its own port`; `streams a file body to the service without buffering it`; `decodes spaces, % and ' in names`; `a malformed escape is 400`; `JSON bodies over 1 MB are 413`; `page files cannot escape the page folder` (`/..%2f.env` is 404); `service errors keep their status, code and command`; `no response carries Access-Control-Allow-Origin`.
- [ ] **Step 2:** Run `npm test`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** Port `5180`; if taken, exit with a message saying the admin may already be open. `index.js` builds `admin/` into `.admin-dist/` with Vite's `build()`, starts the server, checks the AWS sign-in without exiting if it has expired, prints the address, and opens it with `open`. Send `Content-Security-Policy: default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'` on the page. `admin/index.html` has `<html data-app="photos-admin">` and the title `Photos admin`.
- [ ] **Step 4: Demo.** `npm run admin:demo` runs the same server on port `5181` over `createFakeS3`, seeded with three generated albums, serves images from memory at `/demo-images/<key>`, uses a temp folder for all local state, and replaces publishing, blog sync and CDN clearing with no-ops. It must not load `.env` or construct a real AWS client; add the test `the demo starts with no AWS settings`.
- [ ] **Step 5:** Run `npm test` and `npm run build`. Expected: pass, and `grep -r photos-admin dist` finds nothing. **Commit** `Serve the admin on this laptop only`

### Task 6: The admin page

**Files:**
- Create in `admin/src/`: `api.js`, `useAdmin.js`, `uploadBatch.js`, `uploadBatch.test.js`, `App.jsx`, `AlbumList.jsx`, `AlbumPage.jsx`, `DropArea.jsx`, `PhotoTile.jsx`, `Jobs.jsx`, `Notices.jsx`, `admin.css`
- Modify: `admin/src/main.jsx`, `package.json` (add `"admin/src/**/*.test.js"` to `test`)

**Interfaces**
- Consumes: the API in Task 5
- Produces: `sendBatch({ files, album, confirmReplace, api, onProgress }) => Promise<{ ids, refused: [{ name, reason }] }>`

- [ ] **Step 1: Failing tests, `uploadBatch.test.js`:** `sends two files at a time`; `collects refused files and sends the rest`; `asks once for all names already in the album`; `declining skips those and sends the rest`; `two dropped files with one name are refused`; `starts one upload after every copy is made`; `starts nothing when every file was refused`.
- [ ] **Step 2:** Run `npm test`. Expected: the new tests fail.
- [ ] **Step 3: Implement the album list** in the public site's dark look: **New album** with a live preview of the resulting name and year; each album's cover, name, year, photo count, and `ready`, `N waiting` or `not uploaded yet`; the header shows `N originals waiting (size)`, **Upload originals** and **Publish albums**.
- [ ] **Step 4: Implement the album page:** drop area with a file chooser; folders dropped are read one level deep; per-photo favorite, cover and delete, and a link to the web size; rename, warning `Links to the old name will stop working.`; delete. Every delete confirms, names what goes, and says `S3 keeps deleted files for 30 days, but restoring them is a manual job.`
- [ ] **Step 5: Implement status:** poll `/api/status` every second while a job or publish runs, otherwise every 10 seconds; reload `/api/state` when a job or publish ends. Show per-file progress and failures with **Retry**; interrupted uploads with **Resume** and **Discard**; a failed publish with its reason; an expired sign-in as a banner with the command and **Try again**. Warn before closing the tab only while files are being copied in.
- [ ] **Step 6:** Buttons are keyboard-reachable with visible focus, and icon buttons have labels. Run `npm test`. Expected: all pass. Start `npm run admin:demo`, exercise each action, and stop it. **Commit** `Add the admin page`

### Task 7: Make the public site view-only, and document

**Files:**
- Delete: `scripts/devApiServer.js`, `src/context/DevToolsContext.jsx`
- Modify: `vite.config.js`, `src/main.jsx`, `src/components/PhotoViewer.jsx` and `.css`, `src/components/PhotoGrid.jsx`, `scripts/smoke-test.js` and its test, `.github/workflows/ci.yml`, `README.md`, `QUICKSTART.md`, `CLAUDE.md`, the spec

- [ ] **Step 1: Failing test, `smoke-test.test.js`:** `fails when the app script contains photos-admin` (check name `no admin code`).
- [ ] **Step 2: Implement,** removing the editing controls, their styles and the dev API. In `ci.yml`, after the build, add a step that fails if `grep -rq photos-admin dist` succeeds.
- [ ] **Step 3: Document** the admin, staging folder and its disk use, demo, and view-only `npm run dev`; remove the text about dev buttons changing the live bucket. Add renaming and **Publish albums** to the spec's Admin list.
- [ ] **Step 4:** Run `npm test`, `npm run build`, `npm test --prefix infra`. Expected: all pass; `grep -rnE 'DevTools|devApi|__favorites' src scripts vite.config.js` finds nothing. **Commit** `Move editing out of the dev server and into the admin`

### Task 8: Try it for real (with Jon)

Run by the session leading the build, not a subagent.

- [ ] **Step 1:** In a real browser against `npm run admin:demo`: create, drop, replace, refuse a raw file, favorite, cover, rename, delete, close and resume, upload originals. Check desktop width and keyboard use.
- [ ] **Step 2:** Start `npm run admin` and check, read-only, that it lists the same albums and photo counts as the live `data/photos.json`.
- [ ] **Step 3: Ask Jon first.** Create one throwaway album from generated images, upload its originals, rename it, delete it. Confirm the live list afterward equals the one saved before, and nothing remains in S3, the queue or the staging folder.
- [ ] **Step 4: Ask Jon first.** Push, open the pull request, and merge on approval. Confirm the deploy and smoke test pass.
