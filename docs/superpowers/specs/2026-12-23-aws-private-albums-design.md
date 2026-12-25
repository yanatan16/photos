# Move to AWS, with an admin and private client albums

## Intent

Jon photographs people and wants to hand them their finished photos: a custom
link and a password, a gallery to browse, and every full-size image to download.
Private albums must not be visible to the public. Jon also wants an admin
interface to create, manage and upload albums. Jon already runs two sites on AWS
with CDK and GitHub Actions and likes that workflow, so the photos site moves there.

Jon always uploads from a laptop, usually at home, sometimes on the road.

Items marked **(call)** are the author's proposals, not things Jon asked for.

## Goals

- The public photos site runs on AWS and looks and behaves as it does today.
- An admin on Jon's laptop creates, uploads to and manages all albums, public and
  private, and works on slow connections.
- Album changes go live without a deploy.
- A client with a link and password can browse, download one full-size photo, or
  download all. Private albums stay up indefinitely.
- Infrastructure is CDK (TypeScript), deployed by GitHub Actions through OIDC.

## Non-goals

- Payments of any kind. Only leave room for them (see Later).
- A hosted admin, or admin from a phone or another computer (see Later).
- Moving the blog (`joneisen.me`). It stays on GitHub Pages.
- Client accounts, client favorites or comments, email sending, raw files.

## Anti-goals

- A private album's name, link, photos or metadata appearing in anything public:
  the site, `albums.json`, the public album list, home, favorites, camera pages,
  the repo, or GitHub Actions logs. **The repo is public, so its logs are too.**
- A login screen over files that are still publicly reachable.
- Breaking existing links or image URLs.
- Deploying into the Freestone AWS account.
- Admin code or controls in the published site.

## Approaches considered

**How clients get in**

- **A. Album password, then a CloudFront signed cookie. Picked by Jon.** Fast,
  little to run. Cannot tell people sharing a password apart, and access already
  granted lasts until its cookie expires.
- **B. Album password, then a temporary link per image.** Finest control and
  suits paid photos, but more code and poorer caching for a feature not wanted yet.
- **C. Cognito accounts.** Real identities, but clients must sign up to see photos.

**Where the admin runs**

- **A. On Jon's laptop. Picked by Jon, to start with.** Keeps small-files-first
  uploads, needs no internet-facing login or image processing in AWS. Works only
  where the project and AWS login are set up.
- **B. Hosted, with a two-factor login.** Works from any computer, but uploads
  full-size files with the tab open and adds a login, an API and image processing.

## How it works today

- `fetch-photos.js` lists R2 and writes `src/data/photos.json`, which is compiled
  into the public JavaScript, so every change needs a deploy. Vite `base` is
  `/photos/`; routing is `HashRouter`.
- The site is served at `joneisen.me/photos/` from GitHub Pages. DNS is at
  Cloudflare. Production images are served from `photos.joneisen.me`, a custom
  domain on the R2 bucket, at `/<album>/<file>`, `/<album>/.thumbnails/<file>`
  and `/<album>/.web/<file>`. Local `.env` uses the bucket's `r2.dev` URL.
- R2 holds 903 photos, about 23 GB. All have a capture date in
  `exif-cache.json`, so the changed `LastModified` after a copy is harmless.
- `upload` sends thumbnail and web sizes and queues originals in the gitignored
  `.pending-originals.json`; `upload:originals` sends those later.
- `npm run dev` adds favorite, cover and delete buttons to the photo viewer,
  backed by `scripts/devApiServer.js`.
- The blog fetches `joneisen.me/photos/albums.json` with `curl -L`, embeds cover
  URLs on `photos.joneisen.me`, and links to `joneisen.me/photos/#/album/<id>`.

## Stages

Each stage is usable on its own and gets its own build plan:

1. **Move the public site** to AWS, with the live album list. Existing upload
   commands work against S3.
2. **Admin** for public albums.
3. **Private client albums**, managed from the admin.

## Design

### AWS account and region

The "Personal" AWS account, separate from Freestone's but in the same organization
and SSO login, through the `personal` profile. Jon chose this; it exists. Region `us-west-2`, with the
CloudFront certificate in `us-east-1`. On Jon's laptop the `default` AWS profile
is the Freestone account, so CDK, the admin and every script must use a dedicated
profile and check the account ID against configured `AWS_ACCOUNT_ID` before
writing, refusing on a mismatch or if it is unset. Local credentials come from
that profile, not keys in `.env`.

### Addresses

`photos.joneisen.me` becomes one CloudFront distribution serving:

| Path | Serves | Access |
|---|---|---|
| `/`, built assets | public site | public |
| `/data/photos.json`, `/albums.json` | live public album list, blog summary | public |
| `/<album>/...` images | public photos, same URLs as now | public |
| `/client/<id>` | client gallery page | public shell, reveals nothing |
| `/api/unlock` | password check | public, throttled |
| `/p/<id>/*` | private album files | signed cookie required |

The routing technique is the builder's, provided existing image URLs keep
working. Album slugs that collide with a reserved first segment (`client`, `api`,
`p`, `assets`, `data`) are refused. Vite `base` becomes `/`. Public routes stay
hash routes. A Cloudflare redirect sends `joneisen.me/photos` and everything
under it to the matching path on `photos.joneisen.me`; browsers carry the `#/...`
part across, so album links survive. DNS stays at Cloudflare, unproxied for this
hostname.

### Live album list

The site loads `/data/photos.json` when it opens instead of compiling it in. The
existing `fetch-photos.js` logic builds it, now run on Jon's laptop by the admin
and commands, which write it and `/albums.json` to the public bucket. It keeps
today's data shape. Browsers and CloudFront must revalidate it, so changes show on
the next page load. The site shows a loading state and a retry message on failure.

The list is rebuilt after an upload batch finishes, with the same safeguards as
`--deploy` today: not if photos failed or camera details were not saved. Favorite,
cover and delete changes rebuild it immediately. Two rebuilds never run at once.
After a rebuild, the blog's `sync-photos.yml` workflow is triggered through `gh`;
failure only warns, because the blog also syncs daily **(call)**.

### Storage

Three S3 buckets, all blocking public access and readable only through CloudFront:

- **Site:** build output. Disposable.
- **Public photos:** the same keys as R2, including the root JSON files, plus the
  album list and blog summary.
- **Private photos:**

```
access/<id>.json          name, slug, password hash, created date
p/<id>/album.json         album name and photo list for the gallery
p/<id>/view/thumb/<file>  p/<id>/view/web/<file>
p/<id>/full/<file>        full-size originals
p/<id>/full/<name>.zip    everything in one file
```

Both photo buckets keep deleted files recoverable for 30 days **(call)** and are
retained if the stack is deleted. CloudFront may read only `p/*` in the private
bucket, never `access/*`. Originals and the zip are stored with an attachment
content disposition so they download rather than open. Nothing expires.

### Admin

`npm run admin` starts a local server and opens the admin in the browser. It
replaces the editing buttons in `npm run dev`, which becomes view-only **(call)**.

```
┌──────────────────────────────────────────────────────────┐
│ Albums   [ + New album ]      12 originals waiting (310MB)│
│                                      [ Upload originals ] │
│ ┌──────┐ Smith Family      PRIVATE   48 photos   ready    │
│ ┌──────┐ Fall 2026         public    23 photos   ready    │
│ ┌──────┐ Hardrock 100      public    61 photos   12 waiting│
├──────────────────────────────────────────────────────────┤
│ Smith Family   PRIVATE            [Copy link] [New password]│
│ ┌ drop photos here, or choose files ┐    [Make public] [Delete]│
│ [photo] [photo] [photo] ...   per photo: cover · delete   │
└──────────────────────────────────────────────────────────┘
```

It can:

- Create an album, public or private. Names are unique across both kinds, so two
  clients called "Smith Family" can never share a gallery by accident.
- Add photos by dropping or choosing files. Raw files are refused, and a file name
  already in the album asks before replacing.
- Rename albums. Links to the old name stop working.
- Set the cover and delete photos or whole albums, with confirmation.
- Mark favorites, in public albums only.
- For private albums, copy the link and issue a new password.
- Switch an album between public and private.
- Show progress, failures with retry, and originals still waiting.
- **Publish albums**: rebuild the live album list by hand.

There is no deploy button: deploys are only for code.

**Uploads.** The laptop makes the thumbnail and web sizes and sends those first;
originals wait for **Upload originals**, as today. Browsers do not reveal where a
dropped file lives on disk, so the admin copies each original into a gitignored
staging folder in the project, and removes it only once S3 confirms the upload.
Waiting originals therefore survive closing the admin or moving the source files,
at the cost of temporary disk space, which the admin shows **(call)**.

**Safety.** The server listens only on this computer (`127.0.0.1`) and rejects
requests whose Host or Origin is not its own, so other websites cannot drive it.
If the AWS sign-in has expired, it says so and shows the command to run.

**Switching to private** copies the files, verifies them, removes the album from
the list and from favorites, covers and other public JSON, deletes the public
files, and clears CloudFront's copies. The admin warns that anyone who already
saved the photos keeps them, and that the old R2 copy stays public until R2 is
deleted. A switch interrupted partway can be resumed, and never leaves the album
missing from both places. Switching to public reverses this and removes the
client link.

The admin and existing commands share the same code. `upload`, `upload:originals`,
`favorite`, `set-cover`, `set-lens` and `process` stay, for public albums only;
private albums are handled only in the admin **(call)**. `npm run r2` becomes
`npm run s3`. `npm run publish` now rebuilds the live list, and `upload` does so
automatically; `--deploy` is accepted but no longer needed **(call)**.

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

Passwords are generated, readable and strong (four or more random words). Only the
hash is stored, so the admin shows a password once, with a button that copies the
link and password together; a lost one is replaced, not recovered **(call)**. A new
password blocks new entry at once; existing cookies last up to 7 days.

If a cookie expires mid-visit, the page returns to the password form. The signing
private key lives in SSM as a SecureString, created once by a setup script, and
among the site's running services only the unlock Lambda can read it. Client pages
send `noindex` and a `no-referrer` policy, and `album.json` is never stored by
browser or CDN caches.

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
list. Until an original is uploaded, its download reads "Full size coming soon".

When every original in `album.json` is in S3, the admin starts a Lambda that
streams them into one uncompressed zip in S3 and records it in `album.json`. It
must handle zips over 4 GB. Download all appears only when the zip matches the
current photos: adding or removing one hides it until a rebuild finishes. If the
zip fails, single downloads still work and the admin shows the failure with a retry.

### Deploying

`infra/` holds the CDK app. GitHub Actions now runs only for code changes. On push
to `main`: test, deploy infrastructure, build and publish the site, invalidate,
smoke test. Pull requests run tests and `cdk synth` only, with no AWS access.

The OIDC role trusts only this repo's `main` branch. Infrastructure and site
publishing use separate roles. Neither has direct permission on private photos,
and no step lists, reads or prints them. This prevents accidents and log leaks. It
is not a barrier against someone who can push to `main`: they could change the
infrastructure itself, as on any CDK-deployed site **(call)**. Protect the GitHub
account and `main` accordingly.

### Moving over (stage 1)

1. Bootstrap CDK, run the one-time setup, deploy from the laptop, and make the first
   full copy of the photos before any freeze.
2. Freeze public uploads and publishing, ideally for less than a day **(call)**.
   Merge, which replaces the Pages workflow and deploys to the CloudFront address;
   the last Pages build stays live. Copy what changed from R2 to S3 with a re-runnable script and verify counts
   and sizes.
3. Compare the generated `photos.json` from both sources: identical apart from host.
4. Test public pages there.
5. Confirm the copy is still complete, then switch `photos.joneisen.me` from R2 to
   CloudFront. The certificate is validated beforehand through DNS. Expect a few
   minutes when images may not load.
6. Turn on the `joneisen.me/photos` redirect. Check an old album link, an old
   image URL and the blog's sync.
7. End the freeze. Keep R2 and the Pages site untouched for 30 days, for rollback.
   Rolling back restores the site as it was at cutover: later public changes would
   need re-uploading, and any client links would stop working until AWS is back
   **(call)**. Jon deletes the old copies.

Cloudflare changes are Jon's steps, with exact instructions supplied.

## Testing

- Unit tests (`node --test`, matching the repo) for keys, slugs, reserved names,
  password handling, album list building, the originals queue and staging, and
  switching, including interruption at each step.
- Admin server: refuses foreign Host and Origin headers and the wrong AWS account.
- CDK assertions: buckets block public access, `/p/*` requires a signed cookie,
  CloudFront cannot read `access/*`, neither CI role has a direct grant on private
  photos.
- CI smoke test, using no private data: public pages, the album list and an
  existing image load; a made-up `/p/` path without a cookie is refused; the
  published site contains no admin code.
- `npm run check:private`, run by Jon locally with throwaway albums: files are
  refused without a cookie and open with one; one album's cookie does not open
  another; the direct bucket URL is refused; no real or test private album's name
  or id appears in the live public site, list or summary.

## Later

- **Payments.** Not built. The layout allows it: narrow the cookie to
  `/p/<id>/view/*`, and issue temporary links for purchased files in
  `/p/<id>/full/*`.
- **Hosted admin.** Not built. Keep the admin's screens separate from its local
  server so they can be reused; a login, an API and image processing would be new.

## Cost

Expected to be small at 23 GB and personal traffic: mainly S3 storage, plus
downloads beyond CloudFront's free allowance. Add a budget alert at $10 a month
**(call)**.

## Left to the builder

Stack boundaries, CloudFront behavior layout, API Gateway limits, zip library,
word list, script file layout, how `npm run dev` gets its album list, and exact
wording and styling in the existing look.
