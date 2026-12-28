# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev              # Local dev server (Vite), view-only
npm run admin            # Admin on 127.0.0.1:5180. Edits the LIVE site (below)
npm run admin:demo       # The same over made-up photos (port 5181). Safe
npm test                 # Unit tests (node --test)
npm test --prefix infra  # CDK tests (jest) and Lambda tests (node --test)
npm run upload           # <album> <paths...> — files or folders; skips photos already in S3
npm run upload:originals # Drain queued full-size originals (run on fast wifi)
npm run publish          # Rebuild the live album list in S3. No deploy
npm run process          # Backfill derivatives/EXIF for photos already in S3, then publish
npm run favorite         # -- <album> <file>: toggle a favorite, then publish
npm run set-cover        # -- <album> <file>: then publish
npm run set-lens         # -- <album> <file> "<lens>": omit the lens to clear it
npm run s3               # -- ls [prefix] | mv <src> <dest> | rm <key>
npm run setup:client-key # One-time signing key for private albums. Writes to AWS
npm run build:photos     # Album list → src/data/photos.json only; the live site is untouched
npm run build            # Compile React app with Vite → dist/ (same as build:site)
npm run preview          # Preview the production build locally
```

The move from Cloudflare R2 and GitHub Pages finished on 2026-12-24, and
`PHOTOS_PUBLIC_URL` is `https://photos.joneisen.me`; every publish prints the host
it used. Do not use `migrate:copy`: S3 is now the newer side, and it refuses to run
against that address. The old bucket and Pages site are kept until about
2027-01-23 as a way back. Then `scripts/migrate/`, the `migrate:*` scripts and the
`R2_*` settings and secrets go.

Note it is `npm run publish`: bare `npm publish` is npm's registry command, not
this script.

### Photos need no deploy

Photos and the album list are live data in S3. `upload`, `process`, `favorite`,
`set-cover`, `set-lens`, `s3 mv`/`rm` and the admin publish the list
themselves, then ask the blog to sync through `gh` (a failure only warns).
`upload` does not publish if a photo failed or the album lacks EXIF, and
`process` does not if any photo failed. GitHub Actions runs for code changes only.

### Passing flags

npm does not forward flags to the script unless they follow a bare `--`, and it
absorbs `--force` silently because that is one of its own options:

```bash
npm run upload --force album ~/Export      # WRONG — npm eats --force, this is a normal run
npm run upload -- --force album ~/Export   # right
```

`upload` takes `--force` (re-upload photos already in S3) and `--concurrency N`.
`--deploy` is still accepted but does nothing.

### AWS account

Scripts read `.env` (see `.env.example`) and sign in with
`aws sso login --profile personal`. They refuse to run unless the signed-in
account is `AWS_ACCOUNT_ID`. CDK and any hand deploy need `--profile personal`:
the `default` profile is a different account.

```bash
cd infra && npx cdk diff PhotosSite --profile personal
cd infra && npx cdk deploy PhotosSite --profile personal
```

### The admin edits the live site

`npm run admin` (`scripts/admin/`, page in `admin/`) changes the real bucket and
publishes at once; there is no test copy, and agents must not run it.
`npm run admin:demo` is safe: it never reads `.env` or reaches AWS, and has
`POST /demo/fail-next-upload`, `/demo/expire-sign-in` and `/demo/sign-in`.
`npm run dev` only reads: it proxies `/data` from `PHOTOS_PUBLIC_URL`.

- Dropped files are copied to `.staged-originals/` (disk use) until S3 confirms the
  original. Originals wait for **Upload originals** or `upload:originals`.
- Records at the repo root (gitignored): `.pending-originals.json`,
  `.admin-state.json`, `.admin-rename.json`. Locks: `.admin.lock` (one admin),
  `.originals.lock`, `.album-action.lock`, `.publish.lock`, `.edit.lock`,
  `.pending-originals.lock`. A dead holder's lock is normally taken over; otherwise
  delete the file the error names (and its `.takeover`) once nothing is running.
  Never delete a record to clear an error, and never delete `.staged-originals/`
  by hand: it can hold the only copy of an original.
- `upload:originals` refuses to run while originals are uploading anywhere, the
  admin is deleting a photo, or a whole album is being renamed or deleted. While
  it runs, the admin refuses to delete photos, and every whole-album rename or
  delete is refused, except of an album that has never been uploaded. While the
  admin uploads originals, `s3 mv`/`rm` of an album are refused, but the admin
  refuses only the albums in its upload.
- Never run `s3 mv`/`rm` on an album while photos are being added to it (admin or
  `upload`): nothing prevents it, and it can split the album.
- While a rename is unfinished, edits to both names, `process` and every upload
  of originals (admin or `upload:originals`, any album) are refused.
  Finish it in the admin if started there, else repeat the `s3 mv`.
- `s3 mv` renames albums only to an unused name (no merging) and does not move
  subfolders. Renaming breaks old links. Deleted files that were in S3 are
  recoverable for 30 days, by hand; an original not uploaded yet is not, as
  deleting or discarding removes the admin's copy.
- To add a missing full-size file, drop it on the album and choose replace.

### Code rules

- A program that works on the live site imports `scripts/env.js` first. Shared
  modules and the demo must not: that is what keeps the demo away from `.env`.
- Tests use temp folders and injected fakes. Never run a failing test against live
  defaults: if the code does not yet honour a `path`, client or lock the test
  passes, add that first, or the test writes to the real file or bucket.
- Admin code must not reach the public site. Every admin request carries the
  marker `photos-admin` (`admin/src/api.js`); CI greps `dist/` for it and the
  smoke test reads the live scripts of both pages.

## Architecture

The site is a Vite + React app served from `https://photos.joneisen.me` by one
CloudFront distribution over three private S3 buckets (`infra/`):

- **Site bucket** — build output only: `/`, `/assets/*`, and `client.html` for
  every `/client/*` address.
- **Photos bucket** — the photos (`/<album>/...`), the album list
  (`/data/photos.json`) and the blog's summary (`/albums.json`). Its root files,
  such as `exif-cache.json` and `favorites.json`, are deliberately unreachable.
  Top-level names the site uses (`client`, `api`, `p`, `assets`, `data`) are
  refused as album names.
- **Private bucket** — client albums (below). Its name is not a stack output, as
  deploy logs are public; `README.md` has the command to look it up.

**The album list.** `scripts/publishList.js` lists the bucket, reads the JSON
files beside the photos, builds the list with `scripts/albumList.js`, and writes
`data/photos.json` and `albums.json`. Each top-level folder is an album;
root-level and hidden files are ignored. Album names come from folder slugs
(`2024-vacation-photos` → `Vacation Photos`, year `2024`). Albums are sorted by
their latest photo, newest first.

**The app** fetches `/data/photos.json` when it opens (`src/data/loadPhotos.js`),
showing a loading state and then a retry button on failure. Hash routes:
- `/` → `Home` — latest 8 favorites + 4 newest albums, each with a link to the full list
- `/albums` → `AlbumGrid` — grid of album covers
- `/favorites` → `FavoritesGallery` — gallery of favorite photos
- `/camera` → `CameraGrid`, `/camera/:cameraSlug` → `CameraPhotos` — photos by camera
- `/album/:albumId` → `PhotoGallery` — photo grid with `PhotoViewer` lightbox overlay

`PhotoViewer` handles keyboard navigation (arrow keys, escape) and is rendered inside `PhotoGallery` when a photo is selected (controlled by index state).

**Private client albums** (`infra/lib/client-albums.ts`, `infra/lambda/`,
`client.html`, `src/client/`). They cannot be created until the admin supports them.
- `/client/<id>` — the client page. It says nothing about the album until unlocked
- `POST /api/unlock` — takes `{ id, password }`; the unlock Lambda sets signed
  cookies for `/p/<id>/*`. They last 7 days, and a new password does not cut off
  someone already in. An unknown id and a wrong password get the same reply
- `/p/<id>/*` — the album's files, refused by CloudFront without the cookie
- The zip Lambda builds an album's download. Nothing starts it yet
- The signing key's private half is in SSM. `npm run setup:client-key` makes it
  once and is safe to re-run; `infra/client-signing-key.pub.pem` must be
  committed, or CDK (so CI) fails

**Deploying.** A push to `main` runs `.github/workflows/deploy.yml`: CI
(`ci.yml`, which pull requests run too), then `cdk deploy PhotosSite`, then
`scripts/publish-site.sh` and `scripts/smoke-test.js`. The two AWS jobs assume
separate roles through OIDC that trust only `main`; neither job may set
`environment:`. The `PhotosAccount` stack (roles, budget alert) is only deployed
by hand, but a push to `main` is still effectively account admin, through the CDK
bootstrap roles. The repo and its Actions logs are public: no account IDs, emails,
bucket names or distribution IDs in commits.

## Data Shape

`data/photos.json` in S3 (`src/data/photos.json` from `build:photos` is the same):
```json
{
  "albums": [
    {
      "id": "album-slug",
      "name": "Album Name",
      "year": null,
      "cover": "https://...",
      "firstPhotoDate": "2026-01-01T12:00:00.000Z",
      "lastPhotoDate": "2026-01-03T12:00:00.000Z",
      "cameras": ["..."],
      "lenses": ["..."],
      "photos": [{
        "url": "https://...", "thumbnail": "https://...", "web": "https://...",
        "filename": "...", "date": "...",
        "camera": null, "lens": null, "focalLength": null,
        "aperture": null, "shutter": null, "iso": null
      }]
    }
  ],
  "favorites": ["photo objects, as above, newest first"]
}
```

`albums.json` is the blog's summary: `{ "albums": [{ "id", "name", "count", "cover" }] }`.

Note: `url` points at the full-size original, which may not be uploaded yet —
it is identity, not a fetched asset. The site renders `thumbnail` (600px) and
`web` (2048px), both generated locally at upload time. `uploadPhotos.js` (used by
`upload` and the admin) queues originals to a gitignored `.pending-originals.json`;
`upload:originals` or the admin drains it.

The private bucket has two JSON files per album; `<id>` is 22 random characters.
CloudFront may read only `p/*`, never `access/*`:

- `access/<id>.json`: `{ name, slug, createdAt, password: { salt, hash } }`
- `p/<id>/album.json`: `{ name, photos, zip }`. Photos are as above, but with site
  paths, plus `fullSize` and `fullTag`, both null until the original is uploaded.
  `zip` is null or `{ state, fingerprint, startedAt, url, size }`, with `state`
  `building`, `ready` or `failed`

## EXIF

`scripts/exif.js` holds `parseExif`; `exif-cache.json` in S3 is the cache that
the album list is built from. Two writers fill it:

- **`uploadPhotos.js`** (`upload` and the admin) parses the full original already
  in memory, then does one read-merge-write at the end of the run. Concurrent
  per-photo writes of a single JSON object would drop each other's entries.
- **`process.js`** backfills anything missing by range-reading the first 128KB
  from S3, preferring the original and falling back to the `.web/` derivative
  (which is why `makeWebSized` keeps metadata and `makeThumbnail` does not). If
  any photo fails it exits 1 without publishing. `--force` redoes every photo,
  but one that fails keeps its old entry.

A photo with no readable EXIF caches `{}` on purpose — that is the answer, so
`process.js` stops re-fetching it forever. `loadExifCache` throws on any read
failure other than a genuinely absent object, because both writers merge onto
what they read: a blip reported as "empty" would erase the whole cache.

Without this, a new album's `date` falls back to S3's `LastModified` — upload
time, not capture time — which mis-sorts the album and can pick the wrong cover.
