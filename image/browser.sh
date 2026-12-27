#!/bin/bash
# google-chrome and chromium, which are both Google Chrome. On the screens of agents, it keeps its sign-ins in /state/browser,
# for all agents and later sessions. Only one browser can use that at a time, and would show the pages of all. So who comes
# second gets a copy, with the sign-ins of now, until its screen ends.
kept=/state/browser lock=/tmp/cache/roamspace/browser
# With this bus, Chrome asks systemd to take it out of its screen's slice. Then the memory limit is not for it, and it does
# not end with its screen.
export DBUS_SESSION_BUS_ADDRESS=disabled:
case " $* " in
  *" --headless"* | *" --user-data-dir"*) ;;
  *) n=${DISPLAY#:1} n=${n%.0}
    if [[ ${DISPLAY:-} =~ ^:1[0-9][0-9](\.0)?$ ]] && [ -d "/tmp/roamspace-screens/$((10#$n))" ]; then
      own=/tmp/cache/screens/$((10#$n))
      mkdir -p "$kept" "${lock%/*}"
      if [ ! -d "$own" ]; then
        # The browser itself holds this lock, until it ends. screens.py ends it before its screen.
        exec 9<> "$lock"
        if flock -n 9; then
          # This process becomes the browser. screens.py ends only that one, because its helpers write down new sign-ins.
          echo "${DISPLAY%.0} $$" > "$lock"
          # Of a browser before a restart, perhaps on another machine.
          rm -f "$kept"/Singleton*
          own=$kept
        elif [[ $(cat "$lock") = "${DISPLAY%.0} "* ]]; then own=$kept
        else mkdir -p "$own"
          # Also if a file disappeared meanwhile: with these, it would hand the page to the other browser.
          cp -a --reflink=auto "$kept/." "$own"; rm -f "$own"/Singleton*
        fi
        [ "$own" = "$kept" ] || exec 9>&-
      fi
      set -- --user-data-dir="$own" --disk-cache-dir="/tmp/cache/browser/$((10#$n))" --disable-component-update \
        --password-store=basic --no-first-run --no-default-browser-check --start-maximized "$@"
    fi ;;
esac
# Its own sandbox works in a workspace. Not everywhere else, such as in a build of an image.
unshare -Ur chroot / true 2> /dev/null || set -- --no-sandbox "$@"
exec /usr/bin/google-chrome-stable "$@"
