#!/usr/bin/env bash
# Uploads the built site (`npm run build`) to the site bucket and clears
# CloudFront's copies of its pages. Photos and the album list live elsewhere and
# are not touched.
#
#   AWS_ACCOUNT_ID=... SITE_BUCKET=... DISTRIBUTION_ID=... ./scripts/publish-site.sh
set -euo pipefail

: "${AWS_ACCOUNT_ID:?is not set}" "${SITE_BUCKET:?is not set}" "${DISTRIBUTION_ID:?is not set}"
cd "$(dirname "$0")/.."

if [[ ! -f dist/index.html || ! -f dist/client.html || ! -d dist/assets ]]; then
  echo "No built site in dist/. Run \`npm run build\` first." >&2
  exit 1
fi

# Neither account is printed: CI logs are public.
account=$(aws sts get-caller-identity --query Account --output text)
if [[ "$account" != "$AWS_ACCOUNT_ID" ]]; then
  echo "Signed in to a different AWS account than AWS_ACCOUNT_ID. Refusing to publish." >&2
  exit 1
fi

# Only these, never all of dist/: a build on a laptop can carry a stale
# albums.json. `cp` rather than `sync`, and nothing is deleted, so that tabs
# opened before this deploy can still load the old assets.
# Asset names carry a content hash, so their contents never change.
aws s3 cp dist/assets "s3://$SITE_BUCKET/assets" --recursive --only-show-errors \
  --cache-control "public,max-age=31536000,immutable"

# After the assets, so that a page never names one that is not there yet. The
# public page goes last, so that a failure before it leaves it as it was.
aws s3 cp dist/client.html "s3://$SITE_BUCKET/client.html" --only-show-errors \
  --cache-control no-cache
aws s3 cp dist/index.html "s3://$SITE_BUCKET/index.html" --only-show-errors \
  --cache-control no-cache

# CloudFront answers every /client/ address with client.html, so both are cleared.
aws cloudfront create-invalidation --distribution-id "$DISTRIBUTION_ID" \
  --paths / /index.html /client.html '/client/*' --query Invalidation.Status --output text
