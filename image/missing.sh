#!/bin/bash
# A command that is not there. This only says how to get it.
name=$1 tool=$1
# Where mise has another name for it.
case $name in
  javac | jar | keytool) tool=java ;;
  mvn) tool=maven ;;
  cargo | rustc | rustup) tool=rust ;;
  bunx) tool=bun ;;
  az) tool=azure-cli ;;
  tofu) tool=opentofu ;;
esac
mise registry "$tool" > /dev/null 2>&1 || tool=
packages=$(awk -v name="$name" '$1 == name {print $2}' /opt/roamspace/lib/commands 2> /dev/null | head -n 4 | paste -sd' ' -)
echo "$name: command not found" >&2
# Both, because Ubuntu can have another program with the same name, or an older one.
case $packages in
  '') if [ -n "$tool" ]; then echo "Install it with: mise use -g $tool"; else echo "Neither Ubuntu nor mise has a command with this name. Look for it with \`apt-cache search\` or \`mise search\`, or use \`npx\` or \`uvx\`."; fi ;;
  *' '*) echo "It is in these packages: $packages. Install one with: apt-get install -y <package>${tool:+, or: mise use -g $tool}" ;;
  *) echo "Install it with: apt-get install -y $packages${tool:+, or: mise use -g $tool}" ;;
esac >&2
exit 127
