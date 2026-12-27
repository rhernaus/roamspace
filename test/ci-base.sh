#!/bin/bash
# Both engines can start from the same Ubuntu and tools, up to the first file or build argument
# from the project. Build that part with no context, so it cannot depend on an uncounted file.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export DOCKER_CONFIG=$work REGISTRY_AUTH_FILE=$work/config.json
echo '{"auths":{}}' > "$REGISTRY_AUTH_FILE"
recipe=image/Dockerfile
first=$(awk 'toupper($1) ~ /^(COPY|ADD|ARG)$/ {print NR; exit}' "$recipe")
[ -n "$first" ] || exit 0
head -n "$((first - 1))" "$recipe" > "$work/base"
# Refresh even when only Ubuntu packages or Chrome have changed.
key=$(sha256sum < "$work/base" | cut -d' ' -f1)
repo=ghcr.io/${GITHUB_REPOSITORY,,}/ci-base
base=$repo:$(date -u +%G-%V)-$key

if [ "$1" = publish ]; then
  [ "$GITHUB_EVENT_NAME" = push ] && [ "$GITHUB_REF" = refs/heads/main ] || exit 1
  docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin <<< "$GH_TOKEN"
  if docker manifest inspect "$base" > /dev/null 2>&1; then echo "Already built $base"; exit 0; fi
  docker build -q -t "$base" - < "$work/base"
  docker push "$base"
  exit
fi

case $1 in docker|podman) ;; *) exit 1 ;; esac
if "$1" login ghcr.io -u "$GITHUB_ACTOR" --password-stdin <<< "$GH_TOKEN"; then
  # Until the first push of the week, last week's build of the same recipe will do.
  for image in "$base" "$repo:$(date -u -d '7 days ago' +%G-%V)-$key"; do
    "$1" pull -q "$image" || continue
    # The build runs after we remove the login.
    "$1" tag "$image" "localhost/ci-base:$key"
    { echo "FROM localhost/ci-base:$key"; tail -n "+$first" "$recipe"; } > "$RUNNER_TEMP/Dockerfile"
    echo "CI_DOCKERFILE=$RUNNER_TEMP/Dockerfile" >> "$GITHUB_ENV"
    echo "Using $image"
    exit 0
  done
fi
echo "No cached base available. Building the whole image with $1."
