#!/bin/bash
# When a session of an agent starts: is there a newer roamspace? upkeep.sh looked. At most once a day for each version.
said=/state/home/.config/roamspace
if [ -s /run/roamspace/incomplete ] && ! cmp -s /run/roamspace/incomplete "$said/told-incomplete"; then
  mkdir -p "$said" && cp /run/roamspace/incomplete "$said/told-incomplete"
  echo "About this workspace: $(cat /run/roamspace/incomplete) Tell the user, and put back what your work needs."
fi
version=$(cat /state/cache/roamspace/newest 2> /dev/null) || exit 0
mine=$(cat /run/away/out/version 2> /dev/null) || exit 0
[ -n "$version" ] && [ "$version" != "$mine" ] && [ "$(printf '%s\n' "$mine" "$version" | sort -V | tail -1)" = "$version" ] || exit 0
[ ! -e "$said/skip-$version" ] && [ -z "$(find "$said/told-$version" -mmin -1440 2> /dev/null)" ] || exit 0
mkdir -p "$said" && touch "$said/told-$version"
echo "roamspace $version is out. This workspace runs on $mine. At the end of your next reply, tell the user in one line, with https://github.com/rhernaus/roamspace/releases/tag/v$version. They update with \`roamspace update\` on the machine, not in here. If they do not want it: touch $said/skip-$version"
