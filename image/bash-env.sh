# Every Bash of an agent reads this, through BASH_ENV. It says what to do about a command that is not there.
command_not_found_handle() {
  # A script that only looks what is there should not install it.
  local ROAMSPACE_MISSING=${ROAMSPACE_MISSING:-}
  [ ! -f "${BASH_SOURCE[1]:-}" ] || ROAMSPACE_MISSING=1
  export ROAMSPACE_MISSING
  if [ -x /usr/local/lib/roamspace/missing ]; then /usr/local/lib/roamspace/missing "$@"; else echo "$1: command not found" >&2; return 127; fi
}
