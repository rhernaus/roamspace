#!/bin/bash
# systemctl, service, systemd-run and journalctl. A workspace has a systemd for its user, which programs do not find by
# themselves, and none for the whole system. For that, the start scripts in /etc/init.d do the same.
name=${0##*/}
[ "$name" = service ] || for word; do
  case $word in --user | --user-unit*) export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}; exec "/usr/bin/$name" "$@" ;; esac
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
    words=() now=
    for word; do case $word in --now) now=1 ;; -*) ;; *) words+=("$word") ;; esac; done
    verb=${words[0]:-} status=0
    case $verb in
      start | stop | restart | reload | status | try-restart | force-reload | is-active)
        for unit in "${words[@]:1}"; do
          if [ "$verb" = is-active ]; then run "$unit" status > /dev/null 2>&1 && echo active || { echo inactive; status=3; }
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
