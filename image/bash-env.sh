# Every Bash of an agent reads this, through BASH_ENV. A program that it starts goes to the agent's own screen, if it has
# one. An agent that another one started has the name of both sessions, so then the parent decides.
if [ -z "${DISPLAY:-}" ] && [ -d /tmp/roamspace-screens/by-session ]; then
  _session=${CLAUDE_CODE_SESSION_ID:-${CODEX_THREAD_ID:-}}
  if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ] && [ -n "${CODEX_THREAD_ID:-}" ]; then
    read -r _parent < "/proc/$PPID/comm" && [[ $_parent = codex* ]] && _session=$CODEX_THREAD_ID
  fi
  [[ $_session =~ ^[A-Za-z0-9-]{1,64}$ ]] && [ -r "/tmp/roamspace-screens/by-session/$_session" ] \
    && read -r DISPLAY < "/tmp/roamspace-screens/by-session/$_session" && export DISPLAY
  unset _session _parent
fi
# It also says what to do about a command that is not there.
command_not_found_handle() {
  # A script that only looks what is there should not install it.
  local ROAMSPACE_MISSING=${ROAMSPACE_MISSING:-}
  [ ! -f "${BASH_SOURCE[1]:-}" ] || ROAMSPACE_MISSING=1
  export ROAMSPACE_MISSING
  if [ -x /usr/local/lib/roamspace/missing ]; then /usr/local/lib/roamspace/missing "$@"; else echo "$1: command not found" >&2; return 127; fi
}
