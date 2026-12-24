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
npm run upload -- 2026-fall-portraits ~/Export/fall
npm run upload:originals            # later, on fast wifi
```

The album is live as soon as `upload` finishes. There is nothing to deploy.

## Change what is there

```bash
npm run favorite -- <album> <file>
npm run set-cover -- <album> <file>
npm run s3 -- ls <album>/
npm run s3 -- mv <old-album> <new-album>
```

Or run `npm run dev` and use the buttons in the photo viewer. **They change the
live site**, deletes included.

## Change the code

```bash
npm test
npm run dev
```

Pushing to `main` deploys.

## Troubleshooting

### "Could not check the signed-in AWS account"
Run `aws sso login --profile personal`.

### "Refusing to continue: signed in to AWS account ..."
Check `AWS_PROFILE` and `AWS_ACCOUNT_ID` in `.env`.

### A change is saved but not on the site
Run `npm run publish`, then reload the page.

### `upload` says "Not publishing"
It prints why: usually re-run the same command, or `npm run process` for missing
camera details.

### The blog does not show a new album
Check `gh auth status`. The blog also syncs once a day.

### Deploy fails
Read the failed job in the Actions tab. For a smoke test failure, run
`node scripts/smoke-test.js https://<distribution domain>` to see which check.
