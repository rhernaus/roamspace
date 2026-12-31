#!/bin/bash
# Releases the version in package.json with the program in folder $1, if this commit changed it. Only the job `release` of CI runs this.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p 'require("./package.json").version')
# The run of a later merge can be done first. That one may not bring its own changes into this version.
before=$(git show HEAD^:package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')
if [ "$version" = "$before" ]; then echo "This commit has no new version, so there is nothing to release."; exit; fi
# A draft is what is left of a run that failed.
released=$(gh release list --repo "$GITHUB_REPOSITORY" --exclude-drafts --json tagName --jq '.[].tagName')
if grep -qxF "v$version" <<< "$released"; then echo "$version has a release already, so there is nothing to do."; exit; fi
node scripts/notes.mjs "$version" > "$RUNNER_TEMP/notes.md"
gh release create "v$version" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --title "v$version" \
  --notes-file "$RUNNER_TEMP/notes.md" "$1/roamspace-linux-x64" "$1/SHA256SUMS"
