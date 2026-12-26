# Every Bash of an agent reads this, through BASH_ENV. A program that it starts goes to the agent's own screen, if it has
# one. An agent that another one started has the name of both sessions, so then the parent decides.
# ROAMSPACE_DISPLAY is what an earlier shell got from here, which is not this agent's own if that shell started it.
if [ "${DISPLAY:-}" = "${ROAMSPACE_DISPLAY:-}" ]; then
  unset DISPLAY ROAMSPACE_DISPLAY
  _both=${CLAUDE_CODE_SESSION_ID:-}/${CODEX_THREAD_ID:-}
  if [ "$_both" = "${ROAMSPACE_SESSIONS:-}" ]; then _session=${ROAMSPACE_SESSION:-} # a shell in a shell of the same agent
  else
    _session=${CLAUDE_CODE_SESSION_ID:-${CODEX_THREAD_ID:-}}
    if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ] && [ -n "${CODEX_THREAD_ID:-}" ]; then
      read -r _parent < "/proc/$PPID/comm" && [[ $_parent = codex* ]] && _session=$CODEX_THREAD_ID
    fi
    export ROAMSPACE_SESSIONS=$_both ROAMSPACE_SESSION=$_session
  fi
  if [[ $_session =~ ^[A-Za-z0-9-]{1,64}$ ]] && [ -r "/tmp/roamspace-screens/by-session/$_session" ] \
    && read -r DISPLAY < "/tmp/roamspace-screens/by-session/$_session"; then export DISPLAY ROAMSPACE_DISPLAY=$DISPLAY; fi
  unset _session _parent _both
fi
# It also says what to do about a command that is not there.
command_not_found_handle() {
  # A script that only looks what is there should not install it.
  local ROAMSPACE_MISSING=${ROAMSPACE_MISSING:-}
  [ ! -f "${BASH_SOURCE[1]:-}" ] || ROAMSPACE_MISSING=1
  export ROAMSPACE_MISSING
  if [ -x /usr/local/lib/roamspace/missing ]; then /usr/local/lib/roamspace/missing "$@"; else echo "$1: command not found" >&2; return 127; fi
}
