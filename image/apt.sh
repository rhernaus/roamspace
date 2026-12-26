#!/bin/bash
# What agents and scripts type for a Debian package. There is no root here, so the service on the owner's machine
# installs it. This is called apt, apt-get and sudo.
set -euo pipefail
name=${0##*/}
# While an image is built from this one, there is a root.
if [ "$(id -u)" = 0 ]; then
  [ "$name" != sudo ] || exec env "$@"
  exec "/usr/bin/$name" "$@"
fi
if [ "$name" = sudo ]; then
  while [[ ${1:-} == -[nEHS] || ${1:-} == -- || ${1:-} == [A-Za-z_]*=* ]]; do shift; done
  case ${1:-} in
    apt | apt-get) exec "$@" ;;
  esac
  echo "sudo: there is no root in this workspace. Only \`apt-get install <package>\` works." >&2
  exit 1
fi
words=() verb=
for ((i = 1; i <= $#; i++)); do
  case ${!i} in
    -o | --option) i=$((i + 1)) ;;
    -y | --yes | --assume-yes | -q | -qq | -q=* | --quiet | --no-install-recommends | --no-install-suggests | -f | --fix-broken | -o?* | --option=*) ;;
    # Such as --simulate or --download-only.
    -*) exec "/usr/bin/$name" "$@" ;;
    *) if [ -z "$verb" ]; then verb=${!i}; else words+=("${!i}"); fi ;;
  esac
done
case $verb in
  update) echo "The service does this itself when it installs something." ;;
  install)
    [ ${#words[@]} -gt 0 ] || exit 0
    exec away --install "${words[@]}"
    ;;
  *) exec "/usr/bin/$name" "$@" ;;
esac
