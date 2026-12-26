#!/bin/bash
# What a workspace does as root, inside itself. Everyone in it can use sudo, so this decides nothing about safety. It
# makes the container behave as a computer that stays: what an agent changes in the system is there again after a
# restart or a move, although only /state is kept. The service on the owner's machine never runs this with more rights
# than the container has, because an agent can change it.
#   start <uid> <gid>     at each start, before T3 Code
#   keep                  writes the changes down now, and gives what root made in /state to the workspace's user
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/root LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive
umask 022
own=/run/roamspace own_programs=/usr/local/lib/roamspace
changes=/state/system.tar packages=/state/packages whose=/state/system.owners
# Archives from before the packages came back, which write over what an agent changed in their files. They are other names
# for the same files, and in a save, so that a stop or a move halfway loses nothing.
pending=/state/system-pending
# A half one is not in a save.
new=/state/cache/roamspace

# Those of another architecture are called `name:i386`.
# And some have another name in a newer system, which says what it stands in for.
installed() { { dpkg-query -W -f '${Package}\n${Package}:${Architecture}\n'; dpkg-query -W -f '${Provides}\n' | tr ',' '\n' | sed 's/^ *//; s/[ :(].*//'; } | sort -u; }
give() { chown "$(cat "$own/user")" "$@"; }

others_use_sudo() { pgrep -ax sudo | grep -qv roamspace/as-root; }
# The log has only the start of a command. So while one runs, it is not known whether this has all of it.
finished() { others_use_sudo || mv "$own/keeping" "$own/kept"; }
# Another name for the archive, before a new one takes its place. That is the same file, so it cannot end halfway.
set_aside() {
  local old=/state/system-old.tar one
  [ ! -e "$old" ] || old=/state/system-old-$(date +%Y%m%d-%H%M%S).tar
  # An earlier start that was cut off can have done this already.
  for one in /state/system-old*.tar; do [ -L "$one" ] || [ ! "$one" -ef "$changes" ] || old=$one; done
  if [ "$old" -ef "$changes" ] || ln "$changes" "$old"; then rm -f "$own/untouchable"; else echo "$1" > "$own/untouchable"; old=$changes; fi
  echo "$1 All of it is in $old." > "$own/incomplete"
  cat "$own/incomplete"
  cp "$own/incomplete" /state/system-note && give /state/system-note || true # until news.sh has told it
  [ ! -e "$own/untouchable" ]
}
# The same for the archive that this start put back, until the packages are back and a save has all of it again.
hold() {
  local last
  [ -e "$own/unheld" ] || return 0
  mkdir -p "$pending" || return 1
  last=$(find "$pending" -name '*.tar' | sort | tail -n 1)
  if [ -z "$last" ] || [ ! "$last" -ef "$changes" ]; then
    last=$pending/$(date +%s%N).tar
    ln "$changes" "$last" || return 1
  fi
  give "$pending" || true
  echo "$last" > "$own/restored"
  rm -f "$own/unheld"
}
keep() {
  [ ! -e /state/clean-system ] || return 0
  exec 8> "$own/lock"
  flock 8
  touch "$own/keeping"
  mkdir -p "$new"
  find /state -xdev -uid 0 -exec chown -h "$(cat "$own/user")" {} + 2> /dev/null || true

  # Those that could not be installed again were not removed by anybody.
  apt-mark showmanual | sort > "$own/manual"
  [ -s "$own/manual" ]
  { comm -13 "$own_programs/packages" "$own/manual"; cat "$own/missing"; } | sort -u > "$new/packages"
  give "$new/packages"
  mv "$new/packages" "$packages"

  # Someone made room by removing it. So there is nothing left to protect, and all of it has to be written again.
  [ -e "$changes" ] || rm -f "$own/untouchable" "$own/state.kept" "$own/unheld"
  # There was no second name for it yet, such as with a full disk. Without that, it stays as it is.
  [ ! -e "$own/untouchable" ] || set_aside "$(cat "$own/untouchable")" || { echo "$changes has what could not be put back, and there is no room for a second name." >&2; return 1; }
  hold || { echo "$changes has changes for packages that are not back yet, and there is no room for a second name." >&2; return 1; }
  local code
  for _ in 1 2 3; do
    code=0
    "$own_programs/changes" list "$own/began" "$own/state" "$own/state.kept" > "$own/changed" || code=$?
    # It can be large, so not if nothing is different.
    if [ "$code" = 3 ]; then finished; return 0; fi
    # 1 is for a file that changed meanwhile. The next time has it.
    if [ "$code" = 0 ] && { tar cSf "$new/system.tar" -C / --no-recursion --null --verbatim-files-from -T "$own/changed" 2> "$own/tar" || [ $? = 1 ]; }; then
      give "$new/system.tar"
      mv "$new/system.tar" "$changes"
      mv "$own/state" "$own/state.kept"
      finished
      return 0
    fi
    # A file can be gone since it was found, so look again. The old copy stays.
    rm -f "$new/system.tar"
  done
  tail -n 2 "$own/tar" >&2
  return 1
}
# Only for `watch`, which looks often. A root shell that was opened before goes on without a line in the log.
unkept() { [ ! -e "$own/kept" ] || [ /var/log/sudo.log -nt "$own/kept" ]; }

# Those that are not from Ubuntu also need their source, which is back already.
install_again() {
  local names=() name one wait restored left='' options=(-q -y -o DPkg::Lock::Timeout=600 -o Dpkg::Options::=--force-confold)
  mapfile -t names < "$own/missing"
  if [ ${#names[@]} -gt 0 ]; then
    # Until Ubuntu answers. Another source can be gone for good.
    for _ in $(seq 60); do
      ! apt-get -q -o APT::Update::Error-Mode=any update || break
      ! compgen -G '/var/lib/apt/lists/*ubuntu.com*Packages*' > /dev/null || break
      sleep 10
    done
    # One of them can be gone.
    apt-get "${options[@]}" install -- "${names[@]}" || for name in "${names[@]}"; do apt-get "${options[@]}" install -- "$name" || true; done
    comm -13 <(installed) <(sort -u "$own/missing") > "$own/missing.next"
    mv "$own/missing.next" "$own/missing"
    [ ! -s "$own/missing" ] || echo "These packages could not be installed again: $(paste -sd' ' "$own/missing")"
  fi
  [ -e "$pending" ] || [ -e "$own/unheld" ] || [ -e "$whose" ] || return 0
  rm -f "$own/replayed"
  (
    flock 8 # not during a save
    hold || true # without room, no save took its place either
    restored=$(cat "$own/restored" 2> /dev/null || true)
    # The newest first, because this leaves alone what is not as the package made it. If that one does not fit, an older
    # one must not take its place.
    while read -r one; do
      wait=$own/missing
      # All of this one was put back at this start. So what is gone now was removed since, and needs no package.
      [ "$one" != "$changes" ] && [ "$one" != "$restored" ] || wait=/dev/null
      "$own_programs/changes" packaged "$one" "$wait" || { left=1; break; }
      # So only those of starts that were cut off can wait, and not one more for each start.
      [ "$wait" != /dev/null ] || { echo "$restored" > "$own/replayed"; rm -f "$own/unheld"; }
    done < <([ ! -e "$own/unheld" ] || echo "$changes"; find "$pending" -name '*.tar' 2> /dev/null | sort -r)
    # Now the users of these packages are there, who own some of the files.
    [ ! -e "$whose" ] || "$own_programs/changes" owners "$whose" "$own/back" || true
    # And the next archive has their names again.
    rm -f "$own/state.kept" "$own/kept"
    # What did not fit, or has no package yet, gets another chance at the next start.
    [ -n "$left" ] || echo "$pending" > "$own/replayed"
  ) 8> "$own/lock"
  # Not before a save has it all, because a stop can come at any moment.
  "$0" keep || return 0
  [ ! -e "$own/replayed" ] || rm -rf "$(cat "$own/replayed")" || true
}

watch() {
  local waited=0
  install_again
  touch "$own/installed"
  [ ! -e /state/startup.sh ] || bash /state/startup.sh || echo "/state/startup.sh failed."
  # An agent's own services can need one of these programs, and failed without it.
  runuser -u t3 -- env XDG_RUNTIME_DIR="/run/user/$(cut -d: -f1 "$own/user")" /usr/bin/systemctl --user --no-block start default.target || true
  while sleep 5; do
    # Not halfway through an installation, but do not wait forever for a program that stays.
    if others_use_sudo; then waited=$((waited + 1)); [ "$waited" -ge 12 ] || continue; else unkept || continue; fi
    waited=0
    nice "$0" keep || { echo "The changes could not be written down."; sleep 60; }
  done
}

# A systemd of the user's own needs a part of the control groups for itself. Only the owner of a group may move programs
# into it, and only a group without programs can be divided.
divide() {
  local groups=/sys/fs/cgroup uid=$1 gid=$2
  [ -e "$groups/cgroup.controllers" ] && [[ $(cat /proc/1/cgroup) =~ ^0::/$ ]] || { echo "The container has no control groups of its own."; return 1; }
  mkdir -p "$groups/main" "$groups/session" 2> /dev/null || { echo "The container engine keeps control groups read-only."; return 1; }
  for _ in $(seq 20); do
    while read -r pid; do echo "$pid" > "$groups/main/cgroup.procs" || true; done < "$groups/cgroup.procs" 2> /dev/null
    ! echo "+memory +pids" > "$groups/cgroup.subtree_control" 2> /dev/null || break
    sleep 0.1
  done
  grep -qw memory "$groups/cgroup.subtree_control" || { echo "The control groups cannot be divided."; return 1; }
  chown "$uid:$gid" "$groups/cgroup.procs" "$groups/session" "$groups"/session/cgroup.{procs,threads,subtree_control}
  # Without this folder, systemd thinks that it cannot work here.
  mkdir -p /run/systemd/system
  touch "$own/divided"
}

case $1 in
  start)
    mkdir -p "$own"
    echo "$2:$3" > "$own/user"
    # start.sh had to write these before it could use sudo.
    chmod 644 /etc/passwd /etc/group
    install -d -m 700 -o "$2" -g "$3" "/run/user/$2"
    touch "$own/began"
    [ ! -e /state/clean-system ] || rm -rf "$changes" "$packages" "$whose" "$pending" /state/clean-system
    # It asks for a right that a container may not have, and then does not start at all. It can do without.
    /usr/bin/ping -V > /dev/null 2>&1 || setcap -r /usr/bin/ping || true
    # What an agent changed in /etc of Debian does not fit in Ubuntu, and a source of its packages would stop all updates.
    # The archive itself says which system it is of, so that the two cannot differ. Before 0.17.0 it was always Debian 12.
    system=$(. /etc/os-release && echo "$ID-$VERSION_ID")
    before=$(tar --occurrence=1 -xOf "$changes" etc/roamspace-system 2> /dev/null || true) # it is the first one, so that damage further on does not matter
    before=${before:-debian-12}
    if [ -s "$changes" ] && [ "$system" != "$before" ]; then
      set_aside "The system was $before and is $system now. So your changes in /etc and the sources of packages are not put back." || true
      "$own_programs/changes" restore "$changes" other || true
    elif [ -s "$changes" ]; then
      "$own_programs/changes" restore "$changes" || set_aside "Not all changes to the system could be put back." || true
    fi
    echo "$system" > /etc/roamspace-system
    [ -z "$(ls /usr/local/share/ca-certificates 2> /dev/null)" ] || update-ca-certificates > /dev/null || true
    touch "$own/back"
    if [ "$system" = "$before" ]; then "$own_programs/changes" names "$changes" "$whose"; else "$own_programs/changes" names "$changes" "$whose" other; fi || true
    [ "$system" = "$before" ] || rm -rf "$pending"
    rm -f "$own/restored" "$own/unheld"
    if [ -s "$changes" ] && [ "$system" = "$before" ]; then
      touch "$own/unheld"
      hold || true # with a full disk, the next save does it
    fi
    comm -13 <(installed) <(sort -u "$packages" 2> /dev/null) > "$own/missing"
    divide "$2" "$3" || echo "So there are no screens in this workspace."
    setsid "$0" watch > /var/log/roamspace.log 2>&1 < /dev/null &
    ;;
  keep) keep ;;
  watch) watch ;;
esac
