#!/bin/bash
# A command that is not there. This only says how to get it.
name=$1 tool=$1 lib=/opt/roamspace/lib where=
# In the two of Postgres, there are only wrappers for the real programs.
packages=$(awk -v name="$name" '$1 == name {print $2}' $lib/commands 2> /dev/null | head -n 4 | sed 's/^\(postgresql\(-client\)\?\)-common$/\1/')
case $name:$packages in
  # Ubuntu names no package for these, because they are not in PATH.
  initdb: | postgres: | pg_*:) packages=postgresql where=". Then it is in /usr/lib/postgresql/18/bin" ;;
esac
case $name in
  # This one of Ubuntu is for telephones.
  gsutil) tool=gcloud packages= ;;
  # Where mise has another name for it.
  gofmt) tool=go ;;
  javac | jar | keytool) tool=java ;;
  mvn) tool=maven ;;
  cargo | rustc | rustup | rustfmt) tool=rust ;;
  bunx) tool=bun ;;
  az) tool=azure-cli ;;
  tofu) tool=opentofu ;;
esac
timeout 10 mise registry -- "$tool" > /dev/null 2>&1 || tool=
echo "$name: command not found" >&2
# With what Ubuntu says about it, because that can be another program with the same name.
about() { awk -F '\t' -v name="$1" '$1 == name {print " (" $2 ")"}' $lib/descriptions 2> /dev/null; }
case $packages in
  '') if [ -n "$tool" ]; then echo "Install it with: mise use -g $tool"; else echo "Neither Ubuntu nor mise has a command with this name. Look for it with \`apt-cache search\` or \`mise search\`, or use \`npx\` or \`uvx\`."; fi ;;
  *$'\n'*) echo "It is in these packages: $(for one in $packages; do printf '%s, ' "$one$(about "$one")"; done | sed 's/, $//'). Install one with: apt-get install -y <package>${tool:+, or: mise use -g $tool}" ;;
  *) echo "Install it with: apt-get install -y $packages$(about "$packages")${tool:+, or: mise use -g $tool}$where" ;;
esac >&2
exit 127
