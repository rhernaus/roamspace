# Every Bash of an agent reads this, through BASH_ENV. Bash skips that if its input is a socket, as in Claude Code, which
# therefore gets it from its hook too (see hooks). So it can run twice in one shell, and uses only what Bash has itself.
# That hook is from t3os (https://github.com/pingdotgg/t3os), Copyright (c) 2026 T3 Tools Inc., MIT.
# A program that it starts goes to the agent's own screen, if it has one. An agent that another one started has the name of
# both sessions, so then the parent decides.
# ROAMSPACE_DISPLAY is what an earlier shell got from here, which is not this agent's own if that shell started it. Any other
# DISPLAY is someone's choice. So is none, such as with `env -u DISPLAY`, but only for the agent that did it.
_both=${CLAUDE_CODE_SESSION_ID:-}/${CODEX_THREAD_ID:-}
if [ "${DISPLAY:-}" = "${ROAMSPACE_DISPLAY:-}" ] || { [ -z "${DISPLAY:-}" ] && [ "$_both" != "${ROAMSPACE_SESSIONS:-}" ]; }; then
  unset DISPLAY ROAMSPACE_DISPLAY
  if [ "$_both" = "${ROAMSPACE_SESSIONS:-}" ]; then _session=${ROAMSPACE_SESSION:-} # a shell in a shell of the same agent
  else
    _session=${CLAUDE_CODE_SESSION_ID:-${CODEX_THREAD_ID:-}}
    if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ] && [ -n "${CODEX_THREAD_ID:-}" ]; then
      read -r _parent < "/proc/$PPID/comm" && [[ $_parent = codex* ]] && _session=$CODEX_THREAD_ID
    fi
    export ROAMSPACE_SESSIONS=$_both ROAMSPACE_SESSION=$_session
  fi
  if [[ $_session =~ ^[A-Za-z0-9-]{1,64}$ ]] && [ -r "${SCREENS_DIR:-/tmp/roamspace-screens}/by-session/$_session" ] \
    && read -r DISPLAY < "${SCREENS_DIR:-/tmp/roamspace-screens}/by-session/$_session"; then export DISPLAY ROAMSPACE_DISPLAY=$DISPLAY; fi
  unset _session _parent
fi
unset _both
# So that a link opens in browser.sh, and not in Chrome itself. See chrome.desktop.
case ":${XDG_DATA_DIRS:=/usr/local/share:/usr/share}:" in
  *:/opt/roamspace/share:*) ;;
  *) XDG_DATA_DIRS=/opt/roamspace/share:$XDG_DATA_DIRS ;;
esac
export XDG_DATA_DIRS
# It also says what to do about a command that is not there.
command_not_found_handle() {
  # A script that only looks what is there should not install it.
  local ROAMSPACE_MISSING=${ROAMSPACE_MISSING:-}
  [ ! -f "${BASH_SOURCE[1]:-}" ] || ROAMSPACE_MISSING=1
  export ROAMSPACE_MISSING
  if [ -x /opt/roamspace/lib/missing ]; then /opt/roamspace/lib/missing "$@"; else echo "$1: command not found" >&2; return 127; fi
}
