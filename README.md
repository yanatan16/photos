# Photo Albums Website

The photo site at `photos.joneisen.me`: a React app and the photos it shows,
served from AWS.

## Features

- 📸 Photos organized in albums, with favorites and browsing by camera
- 🎨 Clean, minimal dark-themed design
- 📱 Fully responsive (mobile-first)
- ⌨️ Keyboard navigation in photo viewer (arrow keys, escape)
- 🚀 New photos go live without a deploy
- 🗂️ A local admin for albums and photos; the public site is view-only

## Architecture

- **Frontend:** Vite + React + React Router (hash routes)
- **Storage:** two private S3 buckets, one for the built site and one for photos
- **Delivery:** CloudFront, on `photos.joneisen.me`
- **Album list:** built on the laptop and written to S3; the app fetches it when it opens
- **Admin:** `npm run admin`, a page served to this laptop only (`admin/`, `scripts/admin/`)
- **Infrastructure:** CDK (TypeScript) in `infra/`
- **CI/CD:** GitHub Actions, signing in to AWS through OIDC, for code changes only

`CLAUDE.md` has the details, including the shape of the album list.

## Local development

Needs Node.js 22, the AWS CLI and access to the AWS account. `gh` is used to tell
the blog about new albums.

```bash
npm install
cp .env.example .env        # then fill it in
aws sso login --profile personal   # for the admin and the commands below
npm run dev                        # the public app, on the live album list
```

`npm run dev` is view-only: it reads the album list from `PHOTOS_PUBLIC_URL` and
changes nothing. To change what is on the site, use the admin.

## Environment variables

`.env` is never committed.

| Variable | What it is |
|----------|------------|
| `AWS_PROFILE` | `personal` |
| `AWS_REGION` | `us-west-2` |
| `AWS_ACCOUNT_ID` | The account that holds the site. Scripts and CDK refuse any other |
| `PHOTOS_BUCKET` | The photos bucket (`PhotosBucketName` output) |
| `PHOTOS_PUBLIC_URL` | Where photos are served from, used in the album list and by `npm run dev`. The `https://….cloudfront.net` address until cutover, then `https://photos.joneisen.me` |
| `DISTRIBUTION_ID` | The CloudFront distribution (`DistributionId` output) |
| `CERTIFICATE_ARN` | CDK only: the certificate in `us-east-1` |
| `ALERT_EMAIL` | CDK only: who gets the budget alert |

The `R2_*` variables are only for copying the old Cloudflare R2 bucket, and go
when it is deleted.

## The admin

```bash
aws sso login --profile personal
npm run admin        # opens http://127.0.0.1:5180
```

**It edits the live site.** There is no test copy and no deploy button (deploys
are only for code). It answers this laptop only. Ctrl-C in the terminal closes it.
If the sign-in expires, the page shows the command to run; sign in, then choose
**Try again**. There is no need to restart.

It can create, rename and delete albums, add photos, delete them, choose covers
and favorites, upload originals and republish. Changes publish on their own;
**Publish albums** does it again by hand. A new album appears on the site once it
has photos. Lens corrections are terminal only (`set-lens`).

- **Adding photos.** Drop files or a folder on an album, or use **Choose files**.
  Folders inside a folder are not opened. A name already in the album asks before
  replacing.
- **Originals wait** until you choose **Upload originals** (or run
  `npm run upload:originals`).
- **Disk use.** A browser does not say where a dropped file is, so the admin
  copies each one into `.staged-originals/` in this folder. A copy is removed once
  S3 confirms its original, or when its photo is deleted, replaced or discarded.
  The album list shows how much space the copies take.
- **Closing and resuming.** Closing the tab leaves uploads running. Closing the
  admin stops them; next time it offers to **Resume** or **Discard** what was not
  uploaded. If it closed before a change was published, choose **Publish albums**.
- **Missing full-size files.** The album says which photos have none. Drop the
  full-size file under the same name, choose to replace, then upload originals.
- **Renaming** breaks links to the old name.
- **Deleted files** stay recoverable in S3 for 30 days, by hand only.

### Practising

```bash
npm run admin:demo   # http://127.0.0.1:5181
```

The demo is the admin over made-up photos in memory. It never reads `.env`,
reaches AWS or changes the project, and can run beside the real one. Only the demo
has these, to make things go wrong on purpose:

| Address | What happens |
|---------|--------------|
| `/demo/fail-next-upload` | The next photo or original sent fails, once |
| `/demo/expire-sign-in` | Everything fails as if signed out of AWS |
| `/demo/sign-in` | Signs in again |

```bash
curl -X POST -H 'Origin: http://127.0.0.1:5181' http://127.0.0.1:5181/demo/expire-sign-in
```

## Adding photos from the terminal

```bash
npm run upload -- <album> <files or folders...>   # small sizes, then publishes
npm run upload:originals                          # full size, on fast wifi
```

- Each top-level folder in the bucket is an album. `<album>` is that folder name
- Dashes become spaces (`family-photos` → `Family Photos`), and a leading year is
  split off (`2024-vacation` → `Vacation`)
- `client`, `api`, `p`, `assets` and `data` are reserved and refused
- The cover is the earliest photo, unless `npm run set-cover` chose another
- Camera RAW files are skipped; HEIC has to be converted to JPEG first

The site updates on the next page load. No deploy is involved.

## When something is interrupted or refused

- **One at a time.** Only one admin can be open. `upload:originals` refuses to run
  while originals are already uploading (here or in the admin) or an album is
  being renamed or deleted. While originals upload, renaming or deleting a whole
  album (the admin, `s3 mv`, `s3 rm`) is refused too.
- **Unfinished rename.** Until it is finished, neither album name can be changed,
  and `process` will not run. Finish it where it was started: **Finish rename** in
  the admin, or the same `npm run s3 -- mv <old> <new>` again. A rename started in
  the admin must be finished there.
- **`s3 mv`** renames an album only to an unused name (it does not merge two), and
  does not move folders inside an album.

### Files the tools keep in the project folder

All are gitignored.

| File | What it is |
|------|------------|
| `.pending-originals.json` | Originals waiting to upload |
| `.staged-originals/`, `.admin-state.json` | The admin's copies of dropped files, its record of uploads and its empty albums |
| `.admin-rename.json` | An unfinished rename |
| `.admin.lock`, `.originals.lock`, `.album-action.lock`, `.publish.lock`, `.edit.lock`, `.pending-originals.lock` | Held while something is running |

The first three rows are records: do not delete them to clear an error. A damaged
one stops the tools with its path; repair it by hand. A lock left by a program
that has died is normally taken over automatically. If a message says one is still
held and nothing is running (`ps -p <process ID>` shows nothing, or some
unrelated program), delete the file it names, and its `.takeover` file if there is
one.

## Scripts

| Command | What it does |
|---------|--------------|
| `npm run admin` | Manage albums and photos on the live site, in the browser |
| `npm run admin:demo` | Practise with made-up photos |
| `npm run upload -- <album> <paths...>` | Upload photos and publish. `--force` re-uploads, `--concurrency N` |
| `npm run upload:originals` | Upload the queued full-size originals |
| `npm run publish` | Rebuild the live album list. It does not deploy anything |
| `npm run favorite -- <album> <file>` | Toggle a favorite |
| `npm run set-cover -- <album> <file>` | Choose an album's cover |
| `npm run set-lens -- <album> <file> "<lens>"` | Correct the lens (omit it to clear) |
| `npm run s3 -- ls \| mv \| rm` | List, rename or delete in the photos bucket |
| `npm run process` | Fill in missing small sizes and camera details |
| `npm run copy-images -- <event>` | Copy RAW files from a camera card to `~/Photograph` |
| `npm run build:photos` | Write the album list to `src/data/photos.json`, without publishing |
| `npm run dev` | Local dev server for the public app (view-only) |
| `npm test` | Unit tests. `npm test --prefix infra` for CDK |
| `npm run build` | Build the site into `dist/` |
| `npm run preview` | Preview the production build |

## Deploying

Pushing to `main` (or running the Deploy workflow by hand) tests, deploys the
`PhotosSite` stack, publishes the site and smoke tests it. Pull requests run the
tests and `cdk synth`, with no AWS access.

### By hand

Always pass `--profile personal` to CDK: the `default` profile is another account.

```bash
cd infra
npm install
npx cdk diff PhotosSite --profile personal
npx cdk deploy PhotosSite --profile personal
```

Publishing the site itself:

```bash
npm run build
AWS_PROFILE=personal AWS_ACCOUNT_ID=... SITE_BUCKET=... DISTRIBUTION_ID=... \
  ./scripts/publish-site.sh
node scripts/smoke-test.js https://<distribution domain>
```

### One-time setup

1. `aws sso login --profile personal`
2. In `infra/`: `npm install`, then
   `npx cdk bootstrap aws://<account id>/us-west-2 --profile personal`
3. Request a certificate for `photos.joneisen.me` in ACM in **us-east-1**, and
   add its validation record in DNS. Wait until it is issued.
4. Set `AWS_ACCOUNT_ID`, `CERTIFICATE_ARN` and `ALERT_EMAIL` in `.env`
5. `npx cdk deploy PhotosAccount PhotosSite --profile personal`. `PhotosAccount`
   holds the GitHub roles and a $10 monthly budget alert; CI never deploys it.
6. Put the `PhotosSite` outputs into `.env`: `PHOTOS_BUCKET`, `DISTRIBUTION_ID`,
   and `PHOTOS_PUBLIC_URL`, which for now is `https://` + the
   `DistributionDomain` output, not the old R2 address
7. In GitHub (Settings → Secrets and variables → Actions), add:

   | Kind | Name | Value |
   |------|------|-------|
   | Secret | `AWS_ACCOUNT_ID` | The AWS account ID |
   | Secret | `CERTIFICATE_ARN` | The certificate from step 3 |
   | Variable | `SITE_BUCKET` | `SiteBucketName` output |
   | Variable | `DISTRIBUTION_ID` | `DistributionId` output |
   | Variable | `SITE_URL` | `https://` + the `DistributionDomain` output |

   The first two are secrets because the repository's Actions logs are public.
8. Copy the photos from R2 and publish, as below. The deploy's smoke test fails
   until the site has an album.
9. Cut over: point `photos.joneisen.me` at the distribution domain (DNS only, not
   proxied), set `PHOTOS_PUBLIC_URL` to `https://photos.joneisen.me` in `.env`,
   and run `npm run publish`. It prints the host the list now names.

### Copying the photos from R2

Set `PHOTOS_PUBLIC_URL` to the `https://….cloudfront.net` address before the first
copy. `migrate:copy` refuses to run without it, and after cutover.

```bash
npm run migrate:copy               # R2 → S3, then checks that they match
npm run migrate:copy -- --prune    # only if it lists extras: offers to delete them from S3
npm run publish                    # after every copy
npm run migrate:compare            # the album list from each side
```

**From the first `migrate:copy` until `PHOTOS_PUBLIC_URL` is
`https://photos.joneisen.me`, do not change photos from this code.** That means no
upload, `favorite`, `set-cover`, `set-lens`, `process`, `s3 mv` or `s3 rm`, and
no `npm run admin`. They write to S3 while the live site still
reads R2: every copy overwrites the favorites, covers, lens and camera details in
S3, and `--prune` offers to delete the photos that are not in R2.

Until then, add photos only from a checkout of the old `main`. Before the final
copy, run `npm run upload:originals` in that checkout so that waiting originals
reach R2. The list of waiting originals (`.pending-originals.json`) belongs to the
checkout that uploaded the photos.

## Project structure

```
├── .github/workflows/   # ci.yml (tests), deploy.yml
├── admin/               # the admin page (never part of the public build)
├── infra/               # CDK app: PhotosAccount and PhotosSite
├── scripts/             # upload, publish and maintenance commands, and their tests
│   ├── admin/           # the admin's server and demo
│   ├── publish-site.sh  # upload the built site
│   └── smoke-test.js    # check a deployed site
├── src/                 # the React app
└── vite.config.js
```

## Styling

All styles are in individual CSS files next to components. The design uses:
- Dark theme (`#0a0a0a` background)
- System fonts
- CSS Grid for responsive layouts
- Simple hover effects and transitions

## License

MIT
