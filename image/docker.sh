#!/bin/bash
# `docker` in a workspace. The engine that it talks to runs beside the workspace, and starts after it. So this waits until that is
# ready, and adds what is wrong if it does not come. The service on the owner's machine writes how it is.
real=/opt/roamspace/docker/docker socket=/tmp/docker.sock told=/run/away/out/docker
# Whether it is for that engine. Someone can name another one before the command.
is_ours() {
  [ "${DOCKER_HOST:-}" = "unix://$socket" ] || return 1
  while [[ ${1:-} = -* ]]; do
    case $1 in
      -c* | --context | --context=* | -H* | --host | --host=*) return 1 ;;
      --config | -l | --log-level | --tlscacert | --tlscert | --tlskey) shift 2 || return 1 ;;
      *) shift ;;
    esac
  done
}
case ${1:-} in "" | -v | --version | help | --help) exec "$real" "$@" ;; esac
is_ours "$@" || exec "$real" "$@"
for ((i = 0; i < 1200; i++)); do
  if [ -S "$socket" ] || ! { read -r state < "$told"; } 2> /dev/null; then break; fi
  case $state in
    starting | ready) [ "$i" != 8 ] || echo "Docker is still starting. This waits for it." >&2 ;;
    off) why="Docker is off in this workspace. The user can turn it on, on the machine itself: roamspace start <workspace> --docker"; break ;;
    *) why=$state; break ;;
  esac
  sleep 0.25
done
[ -n "${why:-}" ] || exec "$real" "$@"
# Much of it needs no engine, such as `docker compose config`.
"$real" "$@"
code=$?
[ "$code" = 0 ] || echo "$why" >&2
exit "$code"
