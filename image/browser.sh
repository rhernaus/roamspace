#!/bin/bash
# google-chrome and chromium, which are both Google Chrome. On the screens of agents, it keeps its sign-ins in /state/browser,
# for all agents and later sessions. Only one browser can use that at a time, and would show the pages of all. So who comes
# second gets a copy, with the sign-ins of now, until its screen ends. A screen that waits for its agent gives the browser up.
screens=${SCREENS_DIR:-/tmp/roamspace-screens} cache=${SCREENS_CACHE:-/tmp/cache}
kept=${SCREENS_BROWSER:-/state/browser} lock=$cache/roamspace/browser start=()
# With this bus, Chrome asks systemd to take it out of its screen's slice. Then the memory limit is not for it, and it does
# not end with its screen.
export DBUS_SESSION_BUS_ADDRESS=disabled:
case " $* " in
  *" --headless"* | *" --user-data-dir"*) ;;
  *) n=${DISPLAY#:1} n=${n%.0}
    if [[ ${DISPLAY:-} =~ ^:1[0-9][0-9](\.0)?$ ]] && [ -d "$screens/$((10#$n))" ]; then
      n=$((10#$n)) own=$cache/screens/$n
      mkdir -p "$kept" "${lock%/*}"
      if [ ! -d "$own" ]; then
        # The browser itself holds this lock, until it ends. screens.py ends it before its screen.
        exec 9<> "$lock"
        mine() { [[ $(< "$lock") = "${DISPLAY%.0} "* ]]; }
        # After that one ended, its crash handler can still hold the lock for a moment.
        if flock -n 9 || { ! mine && "${0%/*}/screens" browser && flock -w 30 9; }; then
          # This process becomes the browser. screens.py ends only that one, because its helpers write down new sign-ins.
          echo "${DISPLAY%.0} $$" > "$lock"
          # Of a browser before a restart, perhaps on another machine.
          rm -f "$kept"/Singleton*
          own=$kept
        elif mine; then own=$kept
        else mkdir -p "$own"
          # Also if a file disappeared meanwhile: with these, it would hand the page to the other browser.
          cp -a --reflink=auto "$kept/." "$own"; rm -f "$own"/Singleton*
        fi
        [ "$own" = "$kept" ] || exec 9>&-
      fi
      set -- --user-data-dir="$own" --disk-cache-dir="$cache/browser/$n" --disable-component-update \
        --password-store=basic --no-first-run --no-default-browser-check --start-maximized "$@"
      # From an agent's own shell, it is not in the slice of its screen yet. This keeps the number of the process.
      run=${XDG_RUNTIME_DIR:-/run/user/$UID} before=${XDG_RUNTIME_DIR+XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR}
      [[ $(< /proc/self/cgroup) = *"/screen-$n.slice/"* ]] || [ ! -S "$run/systemd/private" ] \
        || start=(env "XDG_RUNTIME_DIR=$run" /usr/bin/systemd-run --user --scope --quiet --collect --expand-environment=no
          "--slice=screen-$n.slice" -- env "${before:---unset=XDG_RUNTIME_DIR}")
    fi ;;
esac
# Its own sandbox works in a workspace. Not everywhere else, such as in a build of an image.
unshare -Ur chroot / true 2> /dev/null || set -- --no-sandbox "$@"
exec "${start[@]}" /usr/bin/google-chrome-stable "$@"
