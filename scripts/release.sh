#!/bin/bash
# Releases the version in package.json with the program in folder $1, if it has no release yet. Only the job `release` of CI runs this.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p 'require("./package.json").version')
# A draft is what is left of a run that failed.
released=$(gh release list --repo "$GITHUB_REPOSITORY" --exclude-drafts --json tagName --jq '.[].tagName')
if grep -qxF "v$version" <<< "$released"; then echo "$version has a release already, so there is nothing to do."; exit; fi
node scripts/notes.mjs "$version" > "$RUNNER_TEMP/notes.md"
gh release create "v$version" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --title "v$version" \
  --notes-file "$RUNNER_TEMP/notes.md" "$1/roamspace-linux-x64" "$1/SHA256SUMS"
