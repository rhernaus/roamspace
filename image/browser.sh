#!/bin/bash
# google-chrome and chromium, which are both Google Chrome. A browser hands a page to the first one with the same profile, also on the screen of another
# agent. So on each screen it has a profile of its own, which goes away with the screen.
case " $* " in
  *" --headless"* | *" --user-data-dir"*) ;;
  *) n=${DISPLAY#:1} n=${n%.0}
    if [[ ${DISPLAY:-} =~ ^:1[0-9][0-9](\.0)?$ ]] && [ -d "/tmp/roamspace-screens/$((10#$n))" ]; then
      set -- --user-data-dir="/state/cache/screens/$((10#$n))" --password-store=basic --no-first-run --no-default-browser-check --start-maximized "$@"
    fi ;;
esac
# Its own sandbox works in a workspace. Not everywhere else, such as in a build of an image.
unshare -Ur chroot / true 2> /dev/null || set -- --no-sandbox "$@"
exec /usr/bin/google-chrome-stable "$@"
