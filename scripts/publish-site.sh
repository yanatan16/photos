#!/usr/bin/env bash
# Uploads the built site (`npm run build`) to the site bucket and clears
# CloudFront's copy of the page. Photos and the album list live elsewhere and are
# not touched.
#
#   AWS_ACCOUNT_ID=... SITE_BUCKET=... DISTRIBUTION_ID=... ./scripts/publish-site.sh
set -euo pipefail

: "${AWS_ACCOUNT_ID:?is not set}" "${SITE_BUCKET:?is not set}" "${DISTRIBUTION_ID:?is not set}"
cd "$(dirname "$0")/.."

if [[ ! -f dist/index.html || ! -d dist/assets ]]; then
  echo "No built site in dist/. Run \`npm run build\` first." >&2
  exit 1
fi

# Neither account is printed: CI logs are public.
account=$(aws sts get-caller-identity --query Account --output text)
if [[ "$account" != "$AWS_ACCOUNT_ID" ]]; then
  echo "Signed in to a different AWS account than AWS_ACCOUNT_ID. Refusing to publish." >&2
  exit 1
fi

# Only these two, never all of dist/: a build on a laptop can carry a stale
# albums.json. `cp` rather than `sync`, and nothing is deleted, so that tabs
# opened before this deploy can still load the old assets.
# Asset names carry a content hash, so their contents never change.
aws s3 cp dist/assets "s3://$SITE_BUCKET/assets" --recursive --only-show-errors \
  --cache-control "public,max-age=31536000,immutable"

# Last, so that the page never names an asset that is not there yet.
aws s3 cp dist/index.html "s3://$SITE_BUCKET/index.html" --only-show-errors \
  --cache-control no-cache

aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION_ID" \
  --paths / /index.html --query Invalidation.Status --output text
