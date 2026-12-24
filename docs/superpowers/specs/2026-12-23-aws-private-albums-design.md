# Move to AWS, with private client albums

## Intent

Jon photographs people and wants to hand them their finished photos: a custom
link and a password, a gallery to browse, and every full-size image to download.
Private albums must not be visible to the public. Jon already runs two sites on
AWS with CDK and GitHub Actions and likes that workflow, so the whole photos
site moves there.

Items marked **(call)** are the author's proposals, not things Jon asked for.

## Goals

- The public photos site runs on AWS and looks and behaves as it does today.
- One command uploads a private album and prints a link and password to send.
- A client with both can browse, download one full-size photo, or download all.
- Private albums stay up indefinitely.
- Infrastructure is CDK (TypeScript), deployed by GitHub Actions through OIDC.

## Non-goals

- Payments of any kind. Only leave room for them (see Later: payments).
- Moving the blog (`joneisen.me`). It stays on GitHub Pages.
- Client accounts, client favorites or comments, email sending, raw files.
- An admin web page. Management stays on the command line.
- Converting an existing public album to private. Re-upload it instead.

## Anti-goals

- A private album's name, link, photos or metadata appearing in anything public:
  the site bundle, `albums.json`, home, favorites, camera pages, the repo, or
  GitHub Actions logs. **The repo is public, so its logs are too.**
- A login screen over files that are still publicly reachable.
- Breaking existing links or image URLs.
- Deploying into the Freestone AWS account.

## Approaches considered

- **A. Album password, then a CloudFront signed cookie. Picked by Jon.** Fast,
  little to run. Cannot tell people sharing a password apart, and access already
  granted lasts until its cookie expires.
- **B. Album password, then a temporary link per image.** Finest control and
  suits paid photos, but more code and poorer caching for a feature not wanted yet.
- **C. Cognito accounts.** Real identities, but clients must sign up to see photos.

## How it works today

- `fetch-photos.js` lists R2 and writes `src/data/photos.json`, which is compiled
  into the public JavaScript. Vite `base` is `/photos/`; routing is `HashRouter`.
- The site is served at `joneisen.me/photos/` from GitHub Pages. DNS is at
  Cloudflare. Production images are served from `photos.joneisen.me`, a custom
  domain on the R2 bucket, at `/<album>/<file>`, `/<album>/.thumbnails/<file>`
  and `/<album>/.web/<file>`. Local `.env` uses the bucket's `r2.dev` URL.
- R2 holds 903 photos, about 23 GB. All have a capture date in
  `exif-cache.json`, so the changed `LastModified` after a copy is harmless.
- `upload` sends thumbnail and web sizes and queues originals in the gitignored
  `.pending-originals.json`; `upload:originals` sends those later.
- The blog fetches `joneisen.me/photos/albums.json` with `curl -L`, embeds cover
  URLs on `photos.joneisen.me`, and links to `joneisen.me/photos/#/album/<id>`.

## Design

### AWS account and region

A separate personal AWS account **(call; raised with Jon, no objection)**.
Creating it and signing in are Jon's steps. Region `us-west-2`, with the
CloudFront certificate in `us-east-1`. On Jon's machine the `default` AWS profile
is the Freestone account, so CDK and every script must use a dedicated profile
and check the account ID against configured `AWS_ACCOUNT_ID` before writing,
refusing on a mismatch or if it is unset. Local credentials come from that
profile, not keys in `.env`.

### Addresses

`photos.joneisen.me` becomes one CloudFront distribution serving:

| Path | Serves | Access |
|---|---|---|
| `/`, built assets, `/albums.json` | public site | public |
| `/<album>/...` images | public photos, same URLs as now | public |
| `/client/<id>` | client gallery page | public shell, reveals nothing |
| `/api/unlock` | password check | public, throttled |
| `/p/<id>/*` | private album files | signed cookie required |

The routing technique is the builder's, provided existing image URLs keep
working. Album slugs that collide with a reserved first segment (`client`, `api`,
`p`, `assets`) are refused at upload. Vite `base` becomes `/`. Public routes stay
hash routes. A Cloudflare redirect sends `joneisen.me/photos` and everything
under it to the matching path on `photos.joneisen.me`; browsers carry the `#/...`
part across, so album links survive. DNS stays at Cloudflare, unproxied for this
hostname.

### Storage

Three S3 buckets, all blocking public access and readable only through CloudFront:

- **Site:** build output. Disposable.
- **Public photos:** the same keys as R2, including the root JSON files.
- **Private photos:** versioned, with old versions kept 30 days **(call)**:

```
access/<id>.json          name, slug, password hash, created date
p/<id>/album.json         album name and photo list for the gallery
p/<id>/view/thumb/<file>  p/<id>/view/web/<file>
p/<id>/full/<file>        full-size originals
p/<id>/full/<name>.zip    everything in one file
```

Both photo buckets are retained if the stack is deleted. CloudFront may read only
`p/*` in the private bucket, never `access/*`. Originals and the zip are stored
with an attachment content disposition so they download rather than open.
Nothing expires.

### Getting in

`<id>` is random and unguessable (at least 128 bits), unrelated to the name.

1. `/client/<id>` tries `/p/<id>/album.json`. If allowed, it shows the gallery.
2. Otherwise it shows a password form with no album name.
3. The form posts to `/api/unlock` (API Gateway HTTP API and a Lambda, throttled).
4. The Lambda reads `access/<id>.json` and checks the password against a salted
   scrypt hash. An unknown link and a wrong password get the same reply.
5. On success it sets CloudFront signed cookies covering `/p/<id>/*`, with cookie
   `Path=/p/<id>`, `Secure`, `HttpOnly`, `SameSite=Lax`, lasting 7 days. Path
   scoping lets one browser hold several unlocked albums.

If a cookie expires mid-visit, the page returns to the password form. The signing
private key lives in SSM as a SecureString, created once by a setup script, and
only the unlock Lambda can read it. Client pages send `noindex` and a
`no-referrer` policy, and `album.json` is never stored by browser or CDN caches.

### What the client sees

```
┌──────────────────────────────────────────┐
│  Smith Family                            │
│  48 photos          [ Download all 1.2GB]│
│  ┌────┐ ┌────┐ ┌────┐ ┌────┐             │
│  │    │ │    │ │    │ │    │   ...       │
│  └────┘ └────┘ └────┘ └────┘             │
└──────────────────────────────────────────┘
```

It reuses the existing grid and viewer styling. Differences **(call)**: no links
into the public site, and no CC BY-NC-ND notice on download, since those are the
public terms. It is a separate page entry, so it does not load the public album
data. Until an original is uploaded, its download reads "Full size coming soon";
Download all appears only when the zip matches the current photo set.

### Commands

Public commands keep their names and behavior, pointed at S3. `npm run r2`
becomes `npm run s3` **(call)**. New:

```bash
npm run upload -- --private "Smith Family" ~/Export   # prints link + password
npm run upload:originals                               # drains public + private
npm run client -- list                                 # names, links, counts, status
npm run client -- password "Smith Family"              # new password, printed once
npm run client -- rm "Smith Family"                    # asks for confirmation
npm run client -- rm "Smith Family" DSCF0123.jpg       # removes one photo
npm run client -- check "Smith Family"                 # live access checks
```

- Album names must be unique; the slug derived from the name identifies the album.
  `--private` with an existing name is refused, so two clients called "Smith
  Family" can never share a gallery by accident. Adding photos to an existing
  album takes an explicit `--add`, which keeps its link and password **(call)**.
  A re-run to finish a partly failed upload also uses `--add`; the error says so.
- Passwords are generated, readable and strong (four or more random words). Only
  the hash is stored, so a lost password is replaced, not recovered **(call)**.
- A new password blocks new entry at once; existing cookies last up to 7 days.
- Private albums go live without a site deploy. `--private` with `--deploy` is
  an error.
- `upload` rejects raw files, as now.
- Pending-original entries gain a destination; old entries mean public.
- A private original whose local file has moved stays queued and is reported as an
  error, unlike public ones, which are dropped. Fix it by re-uploading that photo
  with `--add`, or removing it from the album **(call)**.
- Completeness is judged by comparing `album.json` with the originals in S3, never
  by the queue being empty. An incomplete zip is never offered. Adding or removing
  a photo invalidates the zip and triggers a rebuild once complete.
- When an album's last original lands, `upload:originals` starts a Lambda that
  streams the originals into an uncompressed zip in S3 and records it in
  `album.json`. It must handle zips over 4 GB. Failure leaves single downloads
  working and is reported by the command and `client list`, which can retry it.

The local dev server's favorite, cover and delete tools remain public-only.

### Deploying

`infra/` holds the CDK app. On push to `main` or `npm run publish`: test, deploy
infrastructure, build photo metadata from the public bucket, build and publish
the site, invalidate, smoke test, then notify the blog as today. Pull requests
run tests and `cdk synth` only, with no AWS access.

The OIDC role trusts only this repo's `main` branch. Infrastructure and site
publishing use separate roles. Neither has direct permission on private photos,
and no step lists, reads or prints them. This prevents accidents and log leaks. It
is not a barrier against someone who can push to `main`: they could change the
infrastructure itself, as on any CDK-deployed site **(call)**. Protect the GitHub
account and `main` accordingly.

### Moving over

1. Jon creates the account; bootstrap CDK; run the one-time setup.
2. Freeze public uploads and publishing, ideally for less than a day **(call)**.
   Disable the Pages workflow before merging, since `base: '/'` would break the
   current address; its last build stays live. Merge, which deploys to the
   CloudFront address. Copy R2 to S3 with a re-runnable script and verify counts
   and sizes.
3. Compare generated `photos.json` from both sources: identical apart from host.
4. Test public pages and a private test album there.
5. Confirm the copy is still complete, then switch `photos.joneisen.me` from R2 to CloudFront. The
   certificate is validated beforehand through DNS. Expect a few minutes when
   images may not load.
6. Turn on the `joneisen.me/photos` redirect. Check an old album link, an old
   image URL and the blog's sync.
7. End the freeze. Keep R2 and the Pages site untouched for 30 days, for rollback.
   Rolling back restores the site as it was at cutover: later public changes would
   need re-uploading, and client links would stop working until AWS is back
   **(call)**. Jon deletes the old copies.

Cloudflare changes are Jon's steps, with exact instructions supplied.

## Testing

- Unit tests (`node --test`, matching the repo) for keys, slugs, reserved names,
  password handling, manifest building and queue compatibility.
- CDK assertions: buckets block public access, `/p/*` requires a signed cookie,
  CloudFront cannot read `access/*`, neither CI role has a direct grant on private
  photos.
- CI smoke test, using no private data: public pages and an existing image load; a
  made-up `/p/` path without a cookie is refused.
- `client check`, run by Jon locally: the album's files are refused without a
  cookie and open with one; that cookie does not open another album (it creates and
  removes a throwaway one); the direct bucket URL is refused; the live public site
  does not contain the album's name or id.

## Later: payments

Not built. The layout allows it: narrow the cookie to `/p/<id>/view/*`, and issue
temporary links for purchased files in `/p/<id>/full/*`.

## Cost

Expected to be small at 23 GB and personal traffic: mainly S3 storage, plus
downloads beyond CloudFront's free allowance. Add a budget alert at $10 a month
**(call)**.

## Left to the builder

Stack boundaries, CloudFront behavior layout, API Gateway limits, zip library,
word list, script file layout, and exact wording and styling in the existing look.
