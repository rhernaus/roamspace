#!/bin/bash
# `docker` in a workspace. The engine that it talks to runs beside the workspace, and starts after it. So this waits until that is
# ready, and adds what is wrong if it does not come. The service on the owner's machine writes how it is.
real=/opt/roamspace/docker/docker socket=/tmp/docker.sock told=/run/away/out/docker
# Someone can use another engine.
[ "${DOCKER_HOST:-}" = "unix://$socket" ] || exec "$real" "$@"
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
