#!/bin/sh
# Puts lifecycle.json and cors.json on the bucket, then prints what R2 holds
# afterwards. Run `npx wrangler@4.165.0 login` once first.
#
# Both commands replace the bucket's rules rather than adding to them, and
# wrangler asks before overwriting, so a rule added by hand in the dashboard
# has to go into these files or it's lost.
set -eu

bucket=${1:?usage: infra/r2/apply.sh <bucket name>}
dir=$(dirname "$0")
wrangler="npx --yes wrangler@4.165.0"

$wrangler r2 bucket lifecycle set "$bucket" --file "$dir/lifecycle.json"
$wrangler r2 bucket cors set "$bucket" --file "$dir/cors.json"
$wrangler r2 bucket lifecycle list "$bucket"
$wrangler r2 bucket cors list "$bucket"
