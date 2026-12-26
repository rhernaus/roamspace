#!/bin/bash
# apt, apt-get and apt-cache as agents expect them: also without sudo, without questions, and with a list of packages.
name=${0##*/} real=/usr/bin/${0##*/} verb=
skip=
for word; do [ -z "$skip" ] || { skip=; continue; }; case $word in -o | -c | -t) skip=1 ;; -s | --simulate | --dry-run | --just-print) verb=look; break ;; -*) ;; *) verb=${verb:-$word} ;; esac; done
root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi; }
export DEBIAN_FRONTEND=${DEBIAN_FRONTEND:-noninteractive}
if [ "$verb" != update ] && [ -n "$verb" ] && ! compgen -G '/var/lib/apt/lists/*Packages*' > /dev/null; then root /usr/bin/apt-get -qq update >&2; fi
case $name:$verb in
  apt-cache:* | *: | *:look | *:search | *:show | *:list | *:policy | *:depends | *:rdepends | *:changelog | *:download | *:source | *:help) exec "$real" "$@" ;;
esac
# Something else can be installing, such as upkeep.sh.
wait=(-o DPkg::Lock::Timeout=600)
[ "$(id -u)" = 0 ] && exec "$real" "${wait[@]}" "$@"
exec sudo -n "$real" "${wait[@]}" "$@"
