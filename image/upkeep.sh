#!/bin/bash
# Each hour, while the workspace runs: security updates, and the newest Claude Code and Codex. T3 Code's own settings say
# nothing about this, so /state/no-updates turns it off.
set -uo pipefail
[ ! -e /state/no-updates ] || exit 0
# Playwright's own browser, which many projects ask for. Not in a save, so again after a move.
if ! compgen -G "$PLAYWRIGHT_BROWSERS_PATH/chromium*" > /dev/null; then npx -y playwright@latest install chromium > /dev/null 2>&1 || true; fi
# For news.sh.
mkdir -p /state/cache/roamspace
newest=$(curl -fsSI -m 20 https://github.com/rhernaus/roamspace/releases/latest | sed -n 's|^location: .*/tag/v\([0-9.]*\).*|\1|Ip')
[ -z "$newest" ] || echo "$newest" > /state/cache/roamspace/newest
last=/state/cache/roamspace/updated
if [ -z "$(find "$last" -newer /proc/1 -mmin -1200 2> /dev/null)" ]; then
  # In the system, so again after each start of the workspace. Running programs keep their version.
  sudo -n apt-get -q -o APT::Update::Error-Mode=any update \
    && sudo -n apt-get -q -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confold upgrade --with-new-pkgs \
    && touch "$last"
fi
# Only a workspace's own copy, and not while it works.
for agent in "claude @anthropic-ai/claude-code" "codex @openai/codex" "opencode @opencode/cli"; do
  read -r name package <<< "$agent"
  at=$HOME/.local/lib/node_modules/$package
  [ -d "$at" ] && ! pgrep -f "($HOME/.local/bin/$name|$at/)" > /dev/null || continue
  newest=$(npm view "$package" version 2> /dev/null) || continue
  [ "$newest" = "$(jq -r .version "$at/package.json")" ] || npm install -g --no-audit --no-fund --allow-scripts="$package" "$package@$newest"
done
