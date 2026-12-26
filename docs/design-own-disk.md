# Design: a workspace has a disk of its own

A proposal for 0.18.0, on top of #53 and #55. This file goes away before the merge.

**The rule:** a workspace is a computer. Every file stays, wherever it is, except in `/tmp`. The owner decided this, and also
that roamspace only runs workspaces with rootless Podman. Agents can still use Docker inside, with `--docker`.

## Now

Each start makes a new container from the image. `as-root.sh` and `changes.py` then rebuild what agents changed: an
archive of five folders, all packages installed again, and lists of what belongs to whom. All else is lost, such as
`/var/lib/postgresql`, users, `/data`, and deletions.

## New

1. **The disk is a plain folder** with a complete system: `states/<id>/` is `/` of the workspace. What is `/state` now is
   the folder `state` in it, at the same path for agents. On btrfs it is one subvolume. No overlay: its marks for deleted
   files differ between engines, and the base would have to stay the same forever.
2. **`create`** copies the system of the image into it, once.
3. **`start`** runs `podman run --rootfs <disk> --userns=keep-id:uid=1000,gid=1000`, with the rights of now. So the user
   inside is 1000 on every machine, whatever the owner's own number is.
4. **`/tmp` is a folder of this machine beside the disk.** It is empty at each start, in no save, and does not move. All caches
   go there (`XDG_CACHE_HOME=/tmp/cache`, npm, pip, Playwright, the browser's cache, and what Cargo builds). `/state/cache` goes away, and so
   does the rule for Cargo in the saves. Cookies are in the browser's profile, which is saved.
5. **roamspace's own programs and T3 Code** come from the image at each start, mounted read-only at `/opt/roamspace`, with links in
   `/usr/local/bin`. So an update never has to change the system, and an old copy cannot come back.
6. **The system updates itself** with `apt upgrade`, as #52 does already. If a newer roamspace needs another package, the start
   installs it. `roamspace start demo --new-system` replaces everything but `/state`.
7. **Saves run restic as root of a small container** of restic's own image, with the same user mapping and the disk mounted
   read-only. So it reads files of all users, and writes down the numbers that they have inside. A restore does the same
   the other way round. That container never runs anything of the workspace. The search for files that the owner cannot read goes away.
8. **An existing workspace** gets a disk at its first start: the system of the image, its `/state` moved into it, its archive
   unpacked once, and its packages installed once. That code goes away in a later version.
9. **Old saves** have what is in `/state` at the top, and new ones have it in `state`. `restore` looks in both.

## What goes away

`changes.py` (300 lines), most of `as-root.sh`, the archive and its lists, installing packages at each start, writing changes down
before each save, `unreadable`, the list of what is not saved, everything for Docker as the engine, and `clean-system`.

## Measured, with the image of 0.17.0

On dev, with rootless Podman 5.7 on ext4, and another build running:

| | |
| --- | --- |
| Size of a disk | 5.7 GB, 70,000 files |
| Copy the system for a new workspace | 76 s |
| Start from it | 1 s |
| First save | 38 to 72 s, 2.0 GB in the bucket |
| A save without changes | 3.8 s, of which 0.4 s for the container |
| Restore all of it in another folder | 32 s |

After a new container, and after the restore, all of these were there: Postgres' data in `/var/lib`, a package of apt, `/data`, a user and their
private file, a deleted file of the image, and the right of `ping`. Restic knew what had not changed only with a fixed `--host`.

## Not tried yet

- T3 Code, the screens and their systemd in a container with `--rootfs`.
- The same on btrfs, with snapshots.
- `keep-id:uid=1000` on a machine where the owner has another number.
- An image mount with a subfolder, and which version of Podman that needs. Ubuntu 24.04 has Podman 4.9.
- What an agent can do by changing the disk itself: Podman and crun start from a system that an agent can prepare. Links in place of `/etc/hosts`, `/proc`,
  `/opt/roamspace` or `/tmp` are the obvious ones. Until now, they started from a clean image.
- Machines without btrfs: a save there holds the workspace still while restic looks at 70,000 more files.
- Rented and lent machines keep the image of now, and run no workspace.
