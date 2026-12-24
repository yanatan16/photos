# AWS Stage 1: Public Site Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Serve the public photos site and its images from AWS at `photos.joneisen.me`, with an album list that updates without a deploy.

**Architecture:** One CloudFront distribution fronts two private S3 buckets: site build output and public photos. Scripts on Jon's laptop write photos and a generated `data/photos.json` straight to S3; the React app fetches that list at startup. GitHub Actions deploys only code, through OIDC. A re-runnable script copies R2 to S3 before cutover.

**Tech Stack:** Node 22 ES modules, `node --test`, AWS SDK v3, React 18, Vite 6, AWS CDK (TypeScript, jest), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-23-aws-private-albums-design.md` (this plan covers "Stages" item 1 only)

## Global Constraints

- AWS account: the "Personal" account, profile `personal`. Never the Freestone account. Every script and CDK refuses to run if `AWS_ACCOUNT_ID` is unset or differs from the signed-in account.
- Region `us-west-2`; CloudFront certificate in `us-east-1`.
- The repo and its Actions logs are public. Never commit account IDs, email addresses, bucket names or distribution IDs; they live in `.env` and GitHub repository variables.
- Existing image URLs `https://photos.joneisen.me/<album>/[.thumbnails/|.web/]<file>` keep working.
- `photos.json` keeps today's data shape. Public routes stay hash routes. Vite `base` is `/`.
- Reserved album slugs: `client`, `api`, `p`, `assets`, `data`.
- All buckets block public access. The photos bucket is retained on stack deletion and keeps old versions 30 days.
- Deploy roles trust only `repo:yanatan16/photos:ref:refs/heads/main`. Pull requests get no AWS access.
- Budget alert at $10 a month.
- Tests: `npm test` at the root, `npm test --prefix infra` for CDK.

### Configuration names (used by every task)

`.env`: `AWS_PROFILE=personal`, `AWS_REGION=us-west-2`, `AWS_ACCOUNT_ID`, `PHOTOS_BUCKET`, `PHOTOS_PUBLIC_URL`, `DISTRIBUTION_ID`, and for infra `CERTIFICATE_ARN`, `ALERT_EMAIL`. The `R2_*` values stay until R2 is deleted; only migration code reads them.

GitHub secrets, because logs are public and only secrets are masked: `AWS_ACCOUNT_ID`, `CERTIFICATE_ARN`. GitHub repository variables: `SITE_BUCKET`, `DISTRIBUTION_ID`, `SITE_URL` (the `https://….cloudfront.net` address, so the smoke test does not depend on DNS).

## Review Focus

- S3 read fails briefly while rebuilding the list: abort and leave the live list alone, never publish without favorites or covers (Task 2, Task 3).
- The bucket listing comes back empty, for example from a wrong bucket: refuse to publish an empty site (Task 3).
- The visitor's connection drops while loading the list: show a message and a working Retry button, not a blank page (Task 4).
- File names with spaces (`DSCF4036 1.jpg` exists): rename, cache clearing and migration all work (Task 2, Task 5).
- A photo deleted from R2 between the first copy and cutover must not reappear on the new site (Task 5).

## File Structure

| File | Responsibility |
|---|---|
| `scripts/s3client.js` (replaces `r2client.js`) | S3 client with account check, bucket and URL config |
| `scripts/cdn.js` | Clear CloudFront copies of changed photos |
| `scripts/jsonStore.js` | Strict JSON load and save in S3 |
| `scripts/albumList.js` (from `fetch-photos.js`) | Pure: objects + metadata → album list and summary |
| `scripts/publishList.js` | Load inputs, build, write the list to S3, one at a time |
| `scripts/blogSync.js` (from `deploy.js`) | Trigger the blog's sync through `gh` |
| `src/data/loadPhotos.js`, `src/data/usePhotos.js` | Fetch the list; React loading state |
| `scripts/migrate/` | R2 → S3 copy, verify and compare. Deleted with R2 |
| `infra/` | CDK app: `PhotosAccount` (hand-deployed) and `PhotosSite` |
| `scripts/smoke-test.js` | Checks a deployed site |

---

### Task 1: CDK infrastructure

**Files:**
- Create: `infra/package.json`, `infra/tsconfig.json`, `infra/cdk.json`, `infra/bin/infra.ts`, `infra/lib/config.ts`, `infra/lib/site-stack.ts`, `infra/lib/account-stack.ts`
- Test: `infra/test/site-stack.test.ts`, `infra/test/account-stack.test.ts`, `infra/test/config.test.ts`
- Modify: `.gitignore` (add `infra/cdk.out`), `package.json` (`"test": "node --test scripts src"` so root tests skip `infra/`)

**Interfaces:**
- Produces: stacks `PhotosSite` (outputs `SiteBucketName`, `PhotosBucketName`, `DistributionId`, `DistributionDomain`) and `PhotosAccount` (outputs `InfraRoleArn`, `PublishRoleArn`). Role names `photos-infra-deploy`, `photos-site-publish`.
- `readConfig(env: NodeJS.ProcessEnv): { accountId: string; certificateArn: string; alertEmail?: string }`, throwing with the missing variable's name.

Copy the toolchain (versions, `tsconfig.json`, jest via ts-jest) from `/Users/joneisen/dev/freestone/lottery/infra`, without cdk-nag. `bin/infra.ts` loads `../.env` with `dotenv` and passes `env: { account, region: 'us-west-2' }`, which makes CDK reject credentials for another account.

- [ ] **Step 1: Write the failing tests** using `Template.fromStack`:

```ts
// site-stack.test.ts
test("both buckets block all public access and require TLS")
test("photos bucket is retained, versioned, and expires old versions after 30 days")
test("photos bucket aborts incomplete multipart uploads after 1 day")
test("viewers are redirected to HTTPS on every behavior")
test("distribution serves photos.joneisen.me with the given certificate")
test("behaviors are, in order: /assets/* → site, /albums.json → photos, /*/* → photos, default → site", () => {
  expect(behaviors.map((b) => b.PathPattern)).toEqual(["/assets/*", "/albums.json", "/*/*"])
  // plus: assert each TargetOriginId resolves to the expected bucket
})
// account-stack.test.ts
test("both roles trust only this repo's main branch", () => {
  // StringEquals sub === "repo:yanatan16/photos:ref:refs/heads/main", aud === "sts.amazonaws.com"
})
test("infra role may assume only the CDK deploy and file-publishing roles, and read the bootstrap version")
test("publish role may write only photossite-sitebucket* and create invalidations; no statement names the photos bucket")
test("a $10 monthly budget emails the alert address")
// config.test.ts
test("readConfig names the missing variable", () => {
  expect(() => readConfig({})).toThrow(/AWS_ACCOUNT_ID/)
})
```

Behavior order matters: `/*/*` matches only paths with a folder, so `/` and `/index.html` fall to the site bucket while every existing image URL and `/data/photos.json` reach the photos bucket. Root files such as `exif-cache.json` are deliberately unreachable.

- [ ] **Step 2: Run to verify failure.** `npm install --prefix infra && npm test --prefix infra`. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement the stacks.** Use `S3BucketOrigin.withOriginAccessControl`, `defaultRootObject: "index.html"`, `CachePolicy.CACHING_OPTIMIZED`, `ResponseHeadersPolicy.SECURITY_HEADERS`. Bucket names are generated. The site bucket is `DESTROY`; it holds only build output. Import the certificate by ARN. `PhotosAccount` creates the GitHub OIDC provider, both roles and the budget; it is never deployed by CI. In the app, create `PhotosAccount` only when `ALERT_EMAIL` is set.
- [ ] **Step 4: Verify.** `npm test --prefix infra` → PASS. `cd infra && AWS_ACCOUNT_ID=111111111111 CERTIFICATE_ARN=arn:aws:acm:us-east-1:111111111111:certificate/test ALERT_EMAIL=a@example.com npx cdk synth --all -q` → exits 0 with no AWS calls.
- [ ] **Step 5: Commit** `Add CDK stacks for the public photos site`

---

### Task 2: S3 client with account guard, strict stores, cache clearing

**Files:**
- Create: `scripts/s3client.js`, `scripts/cdn.js`; delete `scripts/r2client.js`
- Rename: `scripts/r2.js` → `scripts/s3.js`, `scripts/r2list.js` → `scripts/s3list.js` (and its test); `uploadToR2` → `uploadToS3`
- Modify: every importer of those files; `scripts/jsonStore.js`, `scripts/exifStore.js`, `scripts/keys.js`, `scripts/process.js`, `scripts/deletePhoto.js`, `scripts/upload-photos.js`, `package.json` (`"r2"` → `"s3"`; dev dependencies `@aws-sdk/client-sts`, `@aws-sdk/client-cloudfront`), `.env.example`
- Test: `scripts/s3client.test.js`, `scripts/jsonStore.test.js`, `scripts/cdn.test.js`, `scripts/keys.test.js`

**Interfaces:**
- `createAccountGuard({ expected, lookup }): () => Promise<void>`: `lookup(): Promise<string>` returns the signed-in account; the result is remembered, so STS is called once per process.
- `createS3Client(): S3Client`, `createCloudFrontClient()`: both run the guard as an `initialize` middleware before every command, so no caller can skip it.
- `getBucketName(): string`, `getPublicUrl(): string` (no trailing slash).
- `createJsonStore(key, fallback, { client?, bucketName? } = {}): { load, save }`: `load` returns `fallback` only for a missing object and otherwise throws. `isMissingObject` moves here from `exifStore.js`, which now uses this store.
- `invalidationPaths(keys: string[]): string[]`, `clearCdn(keys, { client?, distributionId? } = {}): Promise<void>`
- `keys.js`: `RESERVED_SLUGS: Set<string>`, `assertAlbumSlug(slug): void`

- [ ] **Step 1: Write the failing tests**

```js
test('guard refuses a different account', async () => {
  const guard = createAccountGuard({ expected: '111111111111', lookup: async () => '222222222222' });
  await assert.rejects(guard, /signed in to AWS account 222222222222.*expected 111111111111/s);
});
test('guard refuses when AWS_ACCOUNT_ID is unset, without calling AWS')
test('guard looks the account up once for many calls')
test('guard explains an expired sign-in', /* lookup throws → message includes "aws sso login --profile personal" */)
test('load returns the fallback when the object does not exist', /* error name NoSuchKey */)
test('load throws on any other failure instead of returning the fallback', /* error name TimeoutError */)
test('invalidationPaths encodes spaces', () => {
  assert.deepEqual(invalidationPaths(['a/.web/DSCF4036 1.jpg']), ['/a/.web/DSCF4036%201.jpg']);
});
test('clearCdn does nothing for no keys')
test('assertAlbumSlug refuses every reserved slug', () => {
  for (const s of ['client', 'api', 'p', 'assets', 'data']) assert.throws(() => assertAlbumSlug(s), /reserved/);
});
test('assertAlbumSlug accepts a normal slug')
```

- [ ] **Step 2: Run** `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement**, and update callers:
  - `upload-photos.js` and the destination of `s3 mv` call `assertAlbumSlug` before any network work.
  - `s3 mv` URL-encodes `CopySource`.
  - `process.js` reads EXIF bytes with `GetObjectCommand` and `Range`, not over the public URL.
  - `clearCdn` runs after `deletePhoto`, `s3 rm`, `s3 mv` (old and new keys), and `upload --force`. More than 1,000 paths are sent as one `/<album>/*` per album.
  - A `clearCdn` failure warns and sets `process.exitCode = 1`; it never undoes the finished change.
- [ ] **Step 4: Verify.** `npm test` → PASS. `grep -rniE "r2client|r2list|uploadToR2|R2_" scripts src` → no matches outside comments, except `fetch-photos.js`, which Task 3 replaces.
- [ ] **Step 5: Commit** `Point scripts at S3 with an AWS account guard`

---

### Task 3: Publish the live album list

**Files:**
- Create: `scripts/albumList.js`, `scripts/publishList.js`, `scripts/blogSync.js`
- Delete: `scripts/fetch-photos.js`, `scripts/deploy.js` (move their tests to `albumList.test.js`, `blogSync.test.js`)
- Modify: `scripts/publish.js`, `scripts/upload-photos.js`, `scripts/favorite.js`, `scripts/set-cover.js`, `scripts/set-lens.js`, `scripts/process.js`, `scripts/s3.js`, `scripts/devApiServer.js`, `package.json`, `.gitignore`
- Test: `scripts/publishList.test.js`

**Interfaces:**
- Consumes: Task 2's client, stores and `getPublicUrl`.
- `albumList.js`: existing `parseObjects(...)` and `albumSummary(...)` unchanged, plus `buildAlbumList(objects, publicUrl, { exifCache, albumCovers, favoriteKeys, lensOverrides }): { albums, favorites }`.
- `publishList.js`: `loadAlbumList({ client, bucketName, publicUrl }): Promise<{ albums, favorites }>`; `createPublisher({ load, read, write, syncBlog, lock }): () => Promise<{ albums: number, favorites: number }>`; and `publishList()`, the ready-wired version all callers use.
- `blogSync.js`: `syncBlog({ run } = {}): Promise<void>`, running `gh workflow run sync-photos.yml -R yanatan16/yanatan16.github.io`; keeps `describeGhFailure`.
- `upload-photos.js`: `deploySkipReason` → `publishSkipReason`, same conditions and messages reworded from "deploy" to "publish".

- [ ] **Step 1: Write the failing tests** for `createPublisher` with fakes:

```js
test('writes data/photos.json, then albums.json, both with Cache-Control no-cache')
test('syncs the blog only when albums.json changed')
test('a blog sync failure warns but the publish succeeds')
test('refuses to publish an empty album list', /* rejects /no albums/, write never called */)
test('writes nothing when loading fails')
test('calls made during a publish share one follow-up publish', async () => {
  // start one, call three more before it finishes → load called exactly 2 times,
  // and never while another load/write is in progress
})
test('releases the lock when a publish fails')
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** `lock` is a gitignored `.publish.lock` file opened with flag `wx` and holding the process ID, so two terminals cannot publish at once. Wait up to 60 seconds for it, and take it over if that process is no longer running.
- [ ] **Step 4: Wire up callers.**
  - `npm run publish` calls `publishList()` and prints the counts.
  - `npm run build:photos` writes the same data to `src/data/photos.json` without publishing, because the blog's local `rake photos` reads that file. `build` becomes just `build:site`.
  - `upload` publishes on success, honoring `publishSkipReason`, and also when everything was already uploaded. `--deploy` is accepted and prints that it is no longer needed.
  - `favorite`, `set-cover`, `set-lens`, `process`, `s3 mv` and `s3 rm` publish when they finish. So do the dev server's favorite, cover and delete handlers, after responding, logging any failure.
  - Remove the `gh-pages` dependency and the `predeploy` and `deploy` scripts.
- [ ] **Step 5: Verify.** `npm test` → PASS, including the moved tests.
- [ ] **Step 6: Commit** `Publish the album list to S3 instead of the build`

---

### Task 4: Load the album list in the browser

**Files:**
- Create: `src/data/loadPhotos.js`, `src/data/usePhotos.js`, `src/components/LoadStatus.jsx`
- Modify: `src/App.jsx`, `vite.config.js`, `.gitignore`
- Test: `src/data/loadPhotos.test.js`

**Interfaces:**
- `loadPhotos(fetchImpl = fetch): Promise<{ albums: Album[], favorites: Photo[] }>` requests `/data/photos.json` with `{ cache: 'no-cache' }`.
- `usePhotos(): { status: 'loading' | 'error' | 'ready', data, retry }`

- [ ] **Step 1: Write the failing tests**

```js
test('returns albums and favorites')
test('favorites default to an empty list')
test('rejects on a non-200 response', /* /HTTP 503/ */)
test('rejects when albums is missing or not a list')
test('rejects when the network fails')
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** `App` renders `LoadStatus` until ready. Copy: `Loading photos…`; on failure `Couldn't load the photos.` with a `Retry` button. Delay the loading text 300 ms to avoid a flash. Set `base: '/'` and proxy `/data` to `PHOTOS_PUBLIC_URL` (`changeOrigin: true`) in dev, reading `.env` with Vite's `loadEnv(mode, cwd, '')`.
- [ ] **Step 4: Verify.** `npm test` → PASS. `npm run build` succeeds with no `src/data/photos.json` present, and `grep -rl "\.thumbnails" dist` finds nothing, proving the list is not compiled in. Move an existing local `photos.json` aside for this and put it back.
- [ ] **Step 5: Check in a browser** with `npm run dev` against a local fixture: home, albums, an `#/album/<id>` link opened directly, favorites and camera pages. Block `/data/photos.json`, see the message, unblock, and Retry recovers.
- [ ] **Step 6: Commit** `Load the album list at runtime`

---

### Task 5: Migration tools

**Files:**
- Create: `scripts/migrate/r2client.js` (the old client, reading `R2_*`), `scripts/migrate/plan.js`, `scripts/migrate/copy.js`, `scripts/migrate/compare.js`
- Modify: `package.json` (`migrate:copy`, `migrate:compare`)
- Test: `scripts/migrate/plan.test.js`, `scripts/migrate/compare.test.js`

**Interfaces:**
- `planCopy(source, dest): { copy: Object[], extra: string[] }` where objects are `{ Key, Size, LastModified }`.
- `normalizeHost(list, url): list`, `diffLists(a, b): string[]` (empty when identical)

- [ ] **Step 1: Write the failing tests**

```js
test('copies objects missing from the destination')
test('skips an object already copied with the same size')
test('recopies when the size differs or the source is newer')
test('always recopies the four root JSON files')
test('lists photos deleted from the source as extra')
test('never lists data/ or albums.json as extra, since only S3 has them')
test('diffLists is empty when only the image host differs')
test('diffLists names the album and photo that differ')
```

- [ ] **Step 2: Run** `npm test`. Expected: FAIL.
- [ ] **Step 3: Implement.** `copy.js` streams each object with its content type through the existing `mapWithConcurrency`, progress display and `uploadToS3`, recreating the source stream on each retry. It only reads R2. `--prune` deletes `extra` objects from S3 after listing them and asking for confirmation. It ends by listing both sides again and exits non-zero unless every key and size matches. `compare.js` builds the list from each side with `buildAlbumList` and prints `diffLists`.
- [ ] **Step 4: Verify.** `npm test` → PASS.
- [ ] **Step 5: Commit** `Add R2 to S3 migration tools`

---

### Task 6: Deploy workflow, smoke test and docs

**Files:**
- Create: `scripts/smoke-test.js`, `scripts/publish-site.sh`, `.github/workflows/ci.yml`
- Rewrite: `.github/workflows/deploy.yml`
- Modify: `CLAUDE.md`, `README.md`, `QUICKSTART.md`, `.env.example`
- Test: `scripts/smoke-test.test.js`

**Interfaces:**
- `runChecks(siteUrl, fetchImpl = fetch): Promise<{ name: string, ok: boolean, detail?: string }[]>`; the script exits 1 if any fail.

- [ ] **Step 1: Write the failing tests** with a fake fetch: all checks pass on a healthy site; each check fails alone when its response is wrong. The checks:
  - `/` is 200 and contains `<div id="root">`
  - the script that page references is 200
  - `/data/photos.json` is 200 with at least one album
  - `/albums.json` has the same number of albums
  - the first album's cover path, requested from `siteUrl`, is 200 `image/*`
  - `/exif-cache.json` is not 200
- [ ] **Step 2: Run** `npm test`. Expected: FAIL. Implement, then PASS.
- [ ] **Step 3: Write `publish-site.sh`.** Upload `dist/assets/` with `public,max-age=31536000,immutable` and never delete old assets, so open tabs keep working. Then upload `index.html` with `no-cache`, and invalidate `/` and `/index.html`.
- [ ] **Step 4: Write the workflows.** `ci.yml` runs on pull requests and as a reusable workflow: root tests, `build:site`, infra tests, and `cdk synth` with dummy values; `permissions: contents: read`. `deploy.yml` runs on push to `main` and `workflow_dispatch`, concurrency group `deploy-main` without cancelling:
  1. `ci`
  2. `infra`: assumes `photos-infra-deploy`, runs `cdk deploy PhotosSite --require-approval never`
  3. `site`: assumes `photos-site-publish`, builds, runs `publish-site.sh` and the smoke test

  Only jobs 2 and 3 get `id-token: write`. Pin `ubuntu-24.04` and Node 22. All identifiers come from repository variables.
- [ ] **Step 5: Update the docs** to match: commands, `.env`, the live list, no deploy needed for photos, `npm run s3`. Correct the stale `/photos.joneisen.me/` base path and remove Pages and R2 instructions.
- [ ] **Step 6: Verify.** `npm test && npm run build && npm test --prefix infra` → PASS. `git grep -nE "[0-9]{12}|@gmail" -- . ':!*package-lock.json'` → only the `111111111111`-style test values.
- [ ] **Step 7: Commit** `Deploy the site to AWS from GitHub Actions`

---

### Task 7: Stand up AWS and copy the photos (live site untouched)

No code. Steps marked **Jon** need Jon; ask before each step that changes AWS, naming it. Every `aws` and `cdk` command uses `--profile personal`.

**From step 5 until Task 8 step 2, never run an upload, edit, `process` or `s3 mv`/`rm` command, or click a dev button, from this branch.** It writes to S3 while R2 is still the live copy, and the final copy would overwrite or delete that work. Add photos only from a separate checkout of the old `main`, and not while `migrate:copy` is running: a photo replaced by one of the same size during a copy can be missed.

- [ ] **Step 0:** Push the branch and open the pull request, so CI runs on GitHub well before the freeze. It deploys nothing.

- [ ] **Step 1:** Request the certificate for `photos.joneisen.me` in `us-east-1` with DNS validation. **Jon** adds the validation CNAME in Cloudflare, DNS only. Wait for `ISSUED`.
- [ ] **Step 2:** Bootstrap CDK with the explicit `aws://<account>/us-west-2` target. Check the account has no GitHub OIDC provider yet. Fill in `.env` and deploy `PhotosAccount` and `PhotosSite` from the laptop. **Jon** confirms the budget email address.
- [ ] **Step 3:** Set the two GitHub secrets and three variables (see README).
- [ ] **Step 4:** Put the outputs in `.env`: `PHOTOS_BUCKET`, `DISTRIBUTION_ID`, and `PHOTOS_PUBLIC_URL` as the CloudFront address, not the old R2 one.
- [ ] **Step 5:** Run `npm run migrate:copy`. It moves about 23 GB through the laptop, so use fast wifi; it can be stopped and re-run. This happens before the freeze, which keeps the freeze short.
- [ ] **Step 6:** Run `npm run migrate:compare`. Expected: `Identical (26 albums, 903 photos)`, or current counts.
- [ ] **Step 7:** Run `npm run publish`, `npm run build`, `publish-site.sh` (with `AWS_PROFILE`, `AWS_ACCOUNT_ID`, `SITE_BUCKET` and `DISTRIBUTION_ID` set) and the smoke test. Both the publish message and the smoke test must name the CloudFront address as the image host. **Jon** looks over the site there, on laptop and phone.

---

### Task 8: Cutover

- [ ] **Step 1: Freeze.** **Jon** runs `upload:originals` from the old `main` checkout if any originals are waiting, then stops uploading and publishing. Re-run `migrate:copy -- --prune` and `migrate:compare`. Read the prune list before typing `yes`: it should hold only photos deleted from R2 since the first copy. Expected: identical.
- [ ] **Step 2:** Set `PHOTOS_PUBLIC_URL=https://photos.joneisen.me`, then `npm run publish`. `migrate:copy` refuses to run from here on.
- [ ] **Step 3:** Merge the pull request once **Jon** approves it. The new workflow replaces the Pages one, and the last Pages build stays live. Expected: deploy and smoke test green.
- [ ] **Step 4: Switch the address.** **Jon**, in Cloudflare: remove the `photos.joneisen.me` custom domain from the R2 bucket, then add CNAME `photos` → the distribution domain, DNS only. Images may not load for a few minutes.
- [ ] **Step 5: Verify** at `https://photos.joneisen.me`: smoke test passes, an old `.thumbnails` URL from the blog returns an image with a CloudFront `via` header, and Download saves the original.
- [ ] **Step 6: Redirect.** **Jon** adds a Cloudflare redirect rule: `https://joneisen.me/photos/*` → `https://photos.joneisen.me/${1}`, status 302, keeping the query string. GitHub Pages already sends `/photos` to `/photos/`. Verify in a browser that `https://joneisen.me/photos/#/album/badwater-salton-sea-2026` opens that album.
- [ ] **Step 7:** Run the blog's `sync-photos.yml` and confirm it succeeds through the redirect.
- [ ] **Step 8: End the freeze.** Favorite and unfavorite one photo, and confirm the live site follows without a deploy.

**To undo within 30 days:** remove the redirect and the CNAME, then re-add the custom domain to the R2 bucket. The old site returns as it was at cutover.

**After 30 days, with Jon's go-ahead:** make the redirect permanent (301), delete `scripts/migrate/` and the `R2_*` secrets. **Jon** deletes the R2 bucket and turns off Pages for this repo.
