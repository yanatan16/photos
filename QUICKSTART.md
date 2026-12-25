# Quick Start Guide

Day-to-day use. For setting up AWS and GitHub from nothing, see `README.md`.

## Once per machine

```bash
npm install
cp .env.example .env    # then fill it in
```

## Put photos on the site

```bash
aws sso login --profile personal
npm run admin        # http://127.0.0.1:5180; Ctrl-C closes it
```

**It edits the live site.** Choose **New album**, open it and drop photos in; they
go live by themselves. Later, on fast wifi, choose **Upload originals**. Until
then the admin keeps a copy of each dropped file in `.staged-originals/`, which
takes disk space.

To practise first, with made-up photos and nothing real touched:
`npm run admin:demo`.

Or from the terminal:

```bash
aws sso login --profile personal
npm run upload -- 2026-fall-portraits ~/Export/fall
npm run upload:originals            # later, on fast wifi
```

The album is live as soon as `upload` finishes. There is nothing to deploy.

## Change what is there

In the admin: rename or delete albums and photos, choose covers and favorites.
Renaming breaks links to the old name. Deleted files can be restored by hand for
30 days. Or from the terminal:

```bash
npm run favorite -- <album> <file>
npm run set-cover -- <album> <file>
npm run s3 -- ls <album>/
npm run s3 -- mv <old-album> <new-album>
```

## Change the code

```bash
npm test
npm run dev             # view-only, on the live album list
```

Pushing to `main` deploys.

## Troubleshooting

### "Could not check the signed-in AWS account"
Run `aws sso login --profile personal`.

### "Refusing to continue: signed in to AWS account ..."
Check `AWS_PROFILE` and `AWS_ACCOUNT_ID` in `.env`.

### A change is saved but not on the site
Choose **Publish albums** in the admin, or run `npm run publish`, then reload the
page.

### A rename is unfinished
Choose **Finish rename** in the admin, or repeat the same `npm run s3 -- mv` if
you started it in the terminal.

### "The admin is already open", or a lock "is still held"
Use the one that is open. If nothing is running, see "Files the tools keep" in
`README.md`.

### `upload` says "Not publishing"
It prints why: usually re-run the same command, or `npm run process` for missing
camera details.

### The blog does not show a new album
Check `gh auth status`. The blog also syncs once a day.

### Deploy fails
Read the failed job in the Actions tab. For a smoke test failure, run
`node scripts/smoke-test.js https://<distribution domain>` to see which check.
