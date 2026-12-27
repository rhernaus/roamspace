#!/bin/bash
# systemctl, service, systemd-run and journalctl. A workspace has a systemd for its user, which programs do not find by
# themselves, and none for the whole system. For that, the start scripts in /etc/init.d do the same.
name=${0##*/}
# There is no journal here, so what a job of systemd-run prints goes to a file, with how it ended.
logs=/state/logs
job() {
  local word last='' unit=''
  for word; do
    case $last in
      -u | --unit) unit=$word last=''; continue ;;
      -E | --setenv | --slice | --description | --working-directory | --service-type | --nice | --on-*) last=''; continue ;;
    esac
    case $word in
      # It shows its output itself, or says where that goes.
      --wait | --pipe | --pty | --shell | --scope | -t | -P | -S | *StandardOutput=*) return 1 ;;
      --unit=*) unit=${word#*=} ;;
      --) break ;;
      -*) ;;
      *) [[ $last = -p || $last = --property ]] || break ;; # the command
    esac
    last=$word
  done
  # Or the same name could not be used again after a job that failed.
  own=(--user --collect)
  [ -n "$unit" ] || { unit=job-$(date +%H%M%S)-$$; own+=("--unit=$unit"); }
  unit=${unit%.service} log=$logs/${unit//\//-}.log
  mkdir -p "$logs"
  own+=(-p "StandardOutput=append:$log" -p "StandardError=append:$log"
    -p 'ExecStopPost=/bin/sh -c "echo Ended: $$SERVICE_RESULT, exit code $$EXIT_STATUS, at $$(date)"')
}
[ "$name" = service ] || for word; do
  case $word in
    --user | --user-unit*)
      export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
      if [ "$name" = systemd-run ] && job "$@"; then
        "/usr/bin/$name" "${own[@]}" "$@" && echo "What it prints, and how it ends: $log" >&2
        exit
      fi
      [ "$name" != journalctl ] || echo "There is no journal here. Jobs of systemd-run write to $logs. In a unit of your own, use StandardOutput=append:$logs/<name>.log" >&2
      exec "/usr/bin/$name" "$@"
      ;;
  esac
done
root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo -n "$@"; fi; }
run() {
  local unit=${1%.service} verb=$2
  if [ ! -x "/etc/init.d/$unit" ]; then
    echo "There is no systemd for the whole system here, and $unit has no script in /etc/init.d. Start its program yourself, or as a service of yours: systemd-run --user -d -E PATH <command>" >&2
    return 5
  fi
  # Without this, that script calls systemctl, which is this one.
  root env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LANG="${LANG:-}" SYSTEMCTL_SKIP_REDIRECT=1 "/etc/init.d/$unit" "$verb" "${@:3}"
}
case $name in
  service)
    [ $# -ge 2 ] || exec /usr/sbin/service "$@"
    run "$@"
    ;;
  systemctl)
    words=() now='' quiet=''
    for word; do case $word in --now) now=1 ;; -q | --quiet) quiet=1 ;; -*) ;; *) words+=("$word") ;; esac; done
    verb=${words[0]:-} status=0
    # While a package installs, nothing starts unless this allows it, and nobody reads advice. Ubuntu's own tools ask it too.
    if [ -n "${DPKG_MAINTSCRIPT_NAME:-}" ]; then
      allowed=()
      for unit in "${words[@]:1}"; do /usr/sbin/policy-rc.d "${unit%.service}" "$verb" > /dev/null 2>&1; [ $? = 101 ] || allowed+=("$unit"); done
      case $verb in
        enable) exit 0 ;;
        start | stop | restart | reload | try-restart | force-reload) words=("$verb" "${allowed[@]}") ;;
      esac
    fi
    case $verb in
      start | stop | restart | reload | status | try-restart | force-reload | is-active)
        for unit in "${words[@]:1}"; do
          if [ "$verb" = is-active ]; then run "$unit" status > /dev/null 2>&1 && word=active || word=inactive status=3; [ -n "$quiet" ] || echo $word
          else run "$unit" "$verb" || status=$?; fi
        done
        ;;
      daemon-reload | daemon-reexec) ;;
      enable)
        for unit in "${words[@]:1}"; do
          [ -z "$now" ] || run "$unit" start || status=$?
          echo "To start $unit after each restart of this workspace, add this line to /state/startup.sh: service ${unit%.service} start" >&2
        done
        ;;
      *) exec "/usr/bin/$name" "$@" ;;
    esac
    exit "$status"
    ;;
  *) exec "/usr/bin/$name" "$@" ;;
esac
