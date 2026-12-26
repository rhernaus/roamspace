#!/bin/bash
# What agents and scripts type for a Debian package. There is no root here, so the service on the owner's machine installs it.
# It is called apt, apt-get and sudo.
set -euo pipefail
name=${0##*/}
if [ "$name" = sudo ]; then
  # Runs it as the same user. That is enough for `sudo apt-get install`, and the rest fails as it would without sudo.
  while [ $# -gt 0 ]; do
    case $1 in
      --) shift; break ;;
      -u | -g | -h | -p | -C | -D | -R | -T) shift 2 ;;
      -*) shift ;;
      *) break ;;
    esac
  done
  [ $# -gt 0 ] || { echo "sudo: there is no root in this workspace. Only apt-get install works with it." >&2; exit 1; }
  exec env "$@"
fi
words=() verb=
for ((i = 1; i <= $#; i++)); do
  case ${!i} in
    -o | -c | -t | --option | --config-file | --target-release) i=$((i + 1)) ;;
    -*) ;;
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
