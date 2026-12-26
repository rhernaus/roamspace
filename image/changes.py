#!/usr/bin/python3
"""Which files of the system an agent changed, and how they come back. as-root.sh uses this.

  changes image                         when the image is built: writes down what it has below /opt and /usr/local
  changes list <since> <state> <last>   names what changed since the file <since> was made, with a NUL after each. Writes
                                        to <state> what it saw. Exit code 3 if that is the same as in <last>
  changes restore <archive> [other]     puts all of it back that it can, and says what it cannot. Then the exit code is 1.
                                        With `other`, the archive is of another system than this one, such as Debian. Its
                                        settings and sources of packages do not fit here
  changes names <archive> <file> [other] remembers in <file> which files are of users that are not there yet
  changes packaged <archive> <missing>  once the packages are there: puts back what an agent changed in their files.
                                        <missing> has the names of those that are not
  changes owners <file> <since>         and gives the files of <file> to the users of the packages
"""

import contextlib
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
# Where packages put programs below /etc. Someone can turn one off by taking away that right.
SCRIPTS = re.compile(r"etc/(cron\.(hourly|daily|weekly|monthly)|init\.d|network/if-[a-z-]+\.d|kernel/[a-z]+\.d)/")
# What belongs to one system, and does not fit in another.
SETTINGS = re.compile(r"(etc|usr/share/keyrings|var/lib/dpkg)(/|$)")
OWNER = int(os.environ.get("CHANGES_OWNER", "0"))
IMAGE = os.environ.get("CHANGES_IMAGE", "/usr/local/lib/roamspace/image.json")
PLACES = ["etc", "opt", "root", "srv", "usr/local", "usr/share/keyrings", "var/lib/dpkg/arch"]
# The engine writes the names of this machine, users come back with their packages, and as-root.sh makes the list of
# trusted certificates again.
NEVER = re.compile(r"etc/((passwd|group|g?shadow|subuid|subgid)-?|hosts|hostname|resolv\.conf|mtab|machine-id|ld\.so\.cache"
                   r"|\.pwd\.lock|ssl/certs/ca-certificates\.crt)|root/\.cache(/.*)?", re.S)
# Of roamspace itself. An old one that comes back would run instead of the one in a newer image.
OURS = re.compile(r"opt/t3-[^/]*(/.*)?|usr/local/(lib|share)/roamspace(/.*)?|usr/local/share/novnc(/.*)?"
                  r"|usr/local/lib/node_modules/(@anthropic-ai|@openai|@opencode)(/.*)?"
                  r"|usr/local/bin/(t3|start-workspace|start-lent|tailscale|away|screens|apt|apt-get|apt-cache|systemctl"
                  r"|service|systemd-run|journalctl|claude|codex|opencode|google-chrome|google-chrome-stable|chromium|chromium-browser"
                  r"|workspace-(doctor|save|restore))", re.S)


def content(path: str) -> str:
    if os.path.islink(path):
        return "link " + os.readlink(path)
    with open(path, "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def packages() -> set[str]:
    """What all packages brought."""
    names = set()
    lists = os.path.join(ROOT, "var/lib/dpkg/info")
    for name in os.listdir(lists):
        if name.endswith(".list"):
            with open(os.path.join(lists, name), errors="surrogateescape") as file:
                names.update(line[1:-1] for line in file)
    return names


def sums() -> dict[str, str]:
    """What the files of packages contain, as far as the packages say so."""
    known = {}
    lists = os.path.join(ROOT, "var/lib/dpkg/info")
    for name in os.listdir(lists):
        if name.endswith(".md5sums"):
            with open(os.path.join(lists, name), errors="surrogateescape") as file:
                known.update((line[34:].rstrip("\n"), line[:32]) for line in file)
    # Settings are in another list: ` /etc/app.conf <sum>`.
    with contextlib.suppress(OSError), open(os.path.join(ROOT, "var/lib/dpkg/status"), errors="surrogateescape") as file:
        known.update((match[1], match[2]) for match in re.finditer(r"^ /(etc/.+?) ([0-9a-f]{32})(?: obsolete)?$", file.read(), re.M))
    return known


def is_as_packaged(path: str, known: str) -> bool:
    with open(path, "rb") as file:
        return hashlib.file_digest(file, lambda: hashlib.md5(usedforsecurity=False)).hexdigest() == known


def is_made_again(path: str) -> bool:
    """A link that update-ca-certificates makes: to a certificate that it knows, or to such a link by the hash of its name."""
    to = os.readlink(path)
    if re.fullmatch(r"[0-9a-f]{8}\.\d+", os.path.basename(path)) and "/" not in to and os.path.islink(os.path.join(os.path.dirname(path), to)):
        to = os.readlink(os.path.join(os.path.dirname(path), to))
    return re.match(r"/usr/(local/)?share/ca-certificates/", to) is not None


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
        json.dump({"files": known, "modes": {name: stat.S_IMODE(about.st_mode) for name, about in walk("etc") if stat.S_ISREG(about.st_mode)}}, file)


def changed(since: str, state: str, last: str) -> int:
    began = os.stat(since).st_ctime_ns
    packaged = packages()
    found = sorted(
        (name, about) for place in PLACES for name, about in walk(place)
        if about.st_ctime_ns > began and not stat.S_ISSOCK(about.st_mode) and not NEVER.fullmatch(name) and not OURS.fullmatch(name)
        and (name.startswith("etc/") or name not in packaged or stat.S_ISREG(about.st_mode)))
    seen = "\n".join(repr((name, a.st_ino, a.st_ctime_ns, a.st_size, a.st_mode, a.st_uid, a.st_gid)) for name, a in found)
    with open(state, "w") as file:
        file.write(seen)
    if os.path.exists(last):
        with open(last) as file:
            if file.read() == seen:
                return 3
    with open(IMAGE) as file:
        known = json.load(file)
    original = sums()
    # First the one that says which system this is, for an archive that is cut off.
    for name, about in sorted(found, key=lambda one: one[0] != "etc/roamspace-system"):
        path = os.path.join(ROOT, name)
        try:
            if stat.S_ISREG(about.st_mode) or stat.S_ISLNK(about.st_mode):
                if stat.S_ISLNK(about.st_mode) and name.startswith("etc/ssl/certs/") and is_made_again(path):
                    continue
                # Such as after `chown -R` of all of /usr/local.
                if name in known["files"] and content(path) == known["files"][name]:
                    continue
                # What a package brought is there again anyway. Also a newer one, which must not become an old one later.
                # Unless someone changed who may read it.
                mode = known["modes"].get(name, 0o755 if SCRIPTS.match(name) else 0o644)
                usual = not name.startswith("etc/") or (about.st_uid, about.st_gid, stat.S_IMODE(about.st_mode)) == (OWNER, OWNER, mode)
                if stat.S_ISREG(about.st_mode) and usual and name in original and is_as_packaged(path, original[name]):
                    continue
                if not name.startswith("etc/") and name in packaged and name not in original:
                    continue
        except OSError:
            continue  # gone meanwhile
        sys.stdout.buffer.write(os.fsencode(name) + b"\0")
    return 0


def restore(archive: str, system: str = "") -> int:
    failed = []
    try:
        with tarfile.open(archive) as tar:
            # Newer versions of Python leave out owners and rights without this. The archive is the workspace's own.
            tar.extraction_filter = getattr(tarfile, "fully_trusted_filter", None)
            for one in tar:
                if NEVER.fullmatch(one.name) or OURS.fullmatch(one.name):
                    continue
                if system == "other" and SETTINGS.match(one.name):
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


def names(archive: str, file: str, system: str = "") -> None:
    """A save before the packages are back writes numbers in the archive. This has the names until then, also after a move."""
    waiting = {}
    with contextlib.suppress(OSError, ValueError), open(file) as old:
        waiting = {name: owner for name, owner in json.load(old).items() if system != "other" or not SETTINGS.match(name)}
    with contextlib.suppress(OSError, EOFError, tarfile.TarError), tarfile.open(archive) as tar:
        for one in tar:
            if system == "other" and SETTINGS.match(one.name):
                continue  # they are not put back either
            if one.uname and one.gname and not NEVER.fullmatch(one.name) and not OURS.fullmatch(one.name):
                try:
                    pwd.getpwnam(one.uname), grp.getgrnam(one.gname)
                    waiting.pop(one.name, None)
                except KeyError:
                    waiting[one.name] = [one.uname, one.gname, one.mode]
    if waiting:
        with open(f"{file}.next", "w") as new:
            json.dump(waiting, new)
        os.replace(f"{file}.next", file)
    elif os.path.exists(file):
        os.remove(file)


def packaged(archive: str, missing: str) -> int:
    """1 if one of them is still to do: with a full disk, or if its package can be one that is not there yet."""
    theirs, original = packages(), sums()
    left = 0
    waits = os.path.getsize(missing) > 0
    # What comes after a damaged part is not there.
    with contextlib.suppress(OSError, EOFError, tarfile.TarError), tarfile.open(archive) as tar:
        tar.extraction_filter = getattr(tarfile, "fully_trusted_filter", None)
        for one in tar:
            if one.isfile() and not one.name.startswith("etc/") and not OURS.fullmatch(one.name):
                path = os.path.join(ROOT, one.name)
                if one.name not in theirs:
                    left = left or int(waits and not os.path.lexists(path))
                    continue
                # Not if someone changed it since the package came back, or if it has no place anymore.
                with contextlib.suppress(OSError):
                    if one.name not in original or not is_as_packaged(path, original[one.name]):
                        continue
                    # Beside it first, because the archive can be damaged, or the disk full.
                    one.name += ".roamspace-next"
                    try:
                        tar.extract(one, ROOT)
                        os.replace(f"{path}.roamspace-next", path)
                    except OSError:
                        left = 1
                    finally:
                        with contextlib.suppress(OSError):
                            os.remove(f"{path}.roamspace-next")
    return left


def owners(file: str, since: str) -> None:
    back = os.stat(since).st_ctime_ns
    with open(file) as opened:
        waiting = json.load(opened)
    for name, (user, group, mode) in list(waiting.items()):
        path = os.path.join(ROOT, name)
        with contextlib.suppress(OSError):
            now = os.lstat(path)
            try:
                uid, gid = pwd.getpwnam(user).pw_uid, grp.getgrnam(group).gr_gid
            except KeyError:
                continue  # its package is still not there
            # Not of what someone changed meanwhile.
            if now.st_ctime_ns <= back:
                os.lchown(path, uid, gid)
                if not stat.S_ISLNK(now.st_mode):
                    os.chmod(path, mode)  # chown takes some away
        del waiting[name]
    if waiting:
        with open(f"{file}.next", "w") as opened:
            json.dump(waiting, opened)
        os.replace(f"{file}.next", file)
    else:
        os.remove(file)


if __name__ == "__main__":
    sys.exit({"image": image, "list": changed, "restore": restore, "names": names,
              "packaged": packaged, "owners": owners}[sys.argv[1]](*sys.argv[2:]))
