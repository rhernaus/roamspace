#!/usr/bin/python3
"""Which files of the system an agent changed, and how they come back. as-root.sh uses this.

  changes image                         when the image is built: writes down what it has below /opt and /usr/local
  changes list <since> <state> <last>   names what changed since the file <since> was made, with a NUL after each. Writes
                                        to <state> what it saw. Exit code 3 if that is the same as in <last>
  changes restore <archive>             puts all of it back that it can, and says what it cannot. Then the exit code is 1
  changes owners <archive> <since>      once the users of packages are there: gives them the files that are theirs
"""

import grp
import hashlib
import json
import os
import pwd
import re
import shutil
import stat
import sys
import tarfile

ROOT = os.environ.get("CHANGES_ROOT", "/")
IMAGE = os.environ.get("CHANGES_IMAGE", "/usr/local/lib/roamspace/image.json")
PLACES = ["etc", "opt", "root", "srv", "usr/local", "usr/share/keyrings", "var/lib/dpkg/arch"]
# The engine writes the names of this machine, and users come back with their packages.
NEVER = re.compile(r"etc/((passwd|group|g?shadow|subuid|subgid)-?|hosts|hostname|resolv\.conf|mtab|machine-id|ld\.so\.cache"
                   r"|\.pwd\.lock)|root/\.cache(/.*)?", re.S)
# Of roamspace itself. An old one that comes back would run instead of the one in a newer image.
OURS = re.compile(r"opt/t3-[^/]*(/.*)?|usr/local/(lib|share)/roamspace(/.*)?|usr/local/share/novnc(/.*)?"
                  r"|usr/local/lib/node_modules/(@anthropic-ai|@openai|@opencode)(/.*)?"
                  r"|usr/local/bin/(t3|start-workspace|start-lent|tailscale|away|screens|apt|apt-get|apt-cache|systemctl"
                  r"|service|systemd-run|journalctl|claude|codex|opencode|google-chrome|google-chrome-stable|chromium|chromium-browser"
                  r"|workspace-doctor)", re.S)


def content(path: str) -> str:
    if os.path.islink(path):
        return "link " + os.readlink(path)
    with open(path, "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def walk(place: str):
    """Each path below it, and itself, without going to another disk."""
    top = os.path.join(ROOT, place)
    try:
        device = os.lstat(top).st_dev
    except OSError:
        return
    waiting = [top]
    while waiting:
        path = waiting.pop()
        try:
            about = os.lstat(path)
            if about.st_dev != device:
                continue
            if stat.S_ISDIR(about.st_mode):
                waiting += (os.path.join(path, name) for name in os.listdir(path))
        except OSError:
            continue  # gone meanwhile
        yield os.path.relpath(path, ROOT), about


def image() -> None:
    known = {name: content(os.path.join(ROOT, name)) for place in ("opt", "usr/local") for name, about in walk(place)
             if stat.S_ISREG(about.st_mode) or stat.S_ISLNK(about.st_mode)}
    with open(IMAGE, "w") as file:
        json.dump(known, file)


def changed(since: str, state: str, last: str) -> int:
    began = os.stat(since).st_ctime_ns
    packaged = set()
    lists = os.path.join(ROOT, "var/lib/dpkg/info")
    for name in os.listdir(lists):
        if name.endswith(".list"):
            with open(os.path.join(lists, name), errors="surrogateescape") as file:
                packaged.update(line[1:-1] for line in file)
    found = sorted(
        (name, about) for place in PLACES for name, about in walk(place)
        if about.st_ctime_ns > began and not stat.S_ISSOCK(about.st_mode) and not NEVER.fullmatch(name) and not OURS.fullmatch(name)
        # What a package brought is there again anyway, except for settings.
        and (name.startswith("etc/") or name not in packaged))
    seen = "\n".join(repr((name, a.st_ino, a.st_ctime_ns, a.st_size, a.st_mode, a.st_uid, a.st_gid)) for name, a in found)
    with open(state, "w") as file:
        file.write(seen)
    if os.path.exists(last):
        with open(last) as file:
            if file.read() == seen:
                return 3
    with open(IMAGE) as file:
        known = json.load(file)
    for name, _ in found:
        try:
            # Such as after `chown -R` of all of /usr/local.
            if name in known and content(os.path.join(ROOT, name)) == known[name]:
                continue
        except OSError:
            continue
        sys.stdout.buffer.write(os.fsencode(name) + b"\0")
    return 0


def restore(archive: str) -> int:
    failed = []
    try:
        with tarfile.open(archive) as tar:
            # Newer versions of Python leave out owners and rights without this. The archive is the workspace's own.
            tar.extraction_filter = getattr(tarfile, "fully_trusted_filter", None)
            for one in tar:
                if NEVER.fullmatch(one.name) or OURS.fullmatch(one.name):
                    continue
                path = os.path.join(ROOT, one.name)
                try:
                    is_folder = os.path.isdir(path) and not os.path.islink(path)
                    if is_folder and not one.isdir():
                        shutil.rmtree(path)
                    elif os.path.lexists(path) and not is_folder:
                        os.remove(path)
                    tar.extract(one, ROOT)
                except (OSError, KeyError, tarfile.TarError) as error:
                    failed.append(f"{one.name}: {error}")
                    if one.isfile() and os.path.lexists(path) and not os.path.isdir(path):
                        os.remove(path)  # half of it
            # Python stops at a damaged part without a word. After the last file, there are only zeros.
            with open(archive, "rb") as file:
                file.seek(tar.offset)
                size = 0
                while part := file.read(1 << 20):
                    size += len(part)
                    if any(part):
                        raise tarfile.ReadError("a part of it is damaged")
                if size < 1024:
                    raise tarfile.ReadError("its end is missing")
    except (OSError, EOFError, tarfile.TarError) as error:
        failed.append(f"{archive}: {error}")
    for one in failed[:20]:
        print(f"Not put back: {one}")
    return 1 if failed else 0


def owners(archive: str, since: str) -> None:
    back = os.stat(since).st_ctime_ns
    with tarfile.open(archive) as tar:
        for one in tar:
            path = os.path.join(ROOT, one.name)
            try:
                now = os.lstat(path)
                user, group = pwd.getpwnam(one.uname).pw_uid, grp.getgrnam(one.gname).gr_gid
                # Not of what someone changed meanwhile.
                if now.st_ctime_ns <= back and (now.st_uid, now.st_gid) != (user, group):
                    os.lchown(path, user, group)
                    if not stat.S_ISLNK(now.st_mode):
                        os.chmod(path, one.mode)  # chown takes some away
            except (KeyError, OSError):
                pass


if __name__ == "__main__":
    sys.exit({"image": image, "list": changed, "restore": restore, "owners": owners}[sys.argv[1]](*sys.argv[2:]))
