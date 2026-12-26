# Design: a workspace has a disk of its own

For 0.18.0, on top of #53 and #55. This file goes away before the merge. It was reviewed by three models, and tried on dev.

**The rule:** a workspace is a computer. Every file stays, wherever it is, except in `/tmp`.

**Decided by the owner:** only rootless Podman runs workspaces, and only on btrfs. Agents can still use Docker inside, with
`--docker`. Machines that lend or are rented run no workspace, and need neither.

## The disk

`states/<id>/` is a btrfs subvolume of the machine's own user, with two folders:

| Folder | In the workspace | What is in it |
| --- | --- | --- |
| `system` | `/`, with `podman run --rootfs` | A complete Ubuntu. Copied from the image by `create` |
| `state` | `/state`, a mount as before | What a workspace has now, at the same paths |

- **Why two:** the service reads and writes in `state`. As a folder in `system`, an agent could replace it with a link to files of
  the machine. And the subvolume has to belong to the machine's user, or nobody can snapshot or delete it.
- **`/tmp`** is a third folder beside the subvolume, on the disk of the machine. Empty at each start, in no save. All caches go there, also
  what Cargo builds. `/state/cache` and the rule for Cargo go away. Cookies are in the profile of the browser, which is saved.
- **`/run`** is in memory, as on any computer.
- **The user inside is always 1000:** `--userns=keep-id:uid=1000,gid=1000`. So the numbers in the saves mean the same on each machine.

## The steps

1. **Create:** copy the system to a folder with another name, write the user in it once, sync, rename. Only then the claim.
2. **Start:** refuse if `system/dev` is not a real folder. Pass the environment and the entrypoint, which `--rootfs` does not take
   from the image. Mount roamspace's programs and T3 Code read-only at `/opt/roamspace`, from a folder that each machine
   makes once per version. The service itself only calls programs from there. Nothing at a start needs the internet.
3. **Save:** snapshot, `podman unshare restic backup` in it, delete the snapshot. The workspace goes on meanwhile. This is the
   only way to save.
4. **Restore, move, takeover:** `podman unshare restic restore` in a new subvolume, as now.
5. **One file:** any path can come back, not only from `/state`. The command copies with `sudo`, and the service cleans up with
   `podman unshare`.
6. **Updates:** Ubuntu with `apt upgrade`, as now. roamspace and T3 Code with a new folder for `/opt/roamspace`.
7. **An existing workspace** changes at its first start: rename what is there into `state`, add a system, unpack its archive and
   install its packages once. Each step can be repeated after a crash. Restored old saves take the same way.
8. **The record gets `version: 2`.** An older roamspace then refuses the workspace, and does not start it empty.
9. **An agent cannot make subvolumes,** which a snapshot would miss. The filter of system calls that is there already blocks it.

## What goes away

`changes.py`, most of `as-root.sh`, the archive with its lists, installing packages at each start, writing changes down before a save,
the three ways to save without btrfs, the copies of files that changed meanwhile (`live`), `unreadable`, `hasGaps`, `clean-system`, and Docker
as the engine for workspaces.

**Later, if somebody needs it:** `--new-system`, and packages that a newer roamspace needs.

## Tried on dev, on btrfs, with the image of 0.17.0

| | |
| --- | --- |
| Start until T3 Code is ready, with screens and its own systemd | 4 s |
| Snapshot, while it runs | 0.1 s |
| First save of 6.2 GB | 28 s |
| A save with almost no changes | 5 s |
| Restore all of it | 33 s |
| Difference in owner, rights, size or link after the restore | None, in 69,935 files |

Also after the restore: a private file of another user, `/data`, a deleted program, the right of `ping`, and all checks of `workspace-doctor`.

**Links that an agent puts in its disk before a start:** 16 kinds were tried. Only `/dev` as a link did something outside: Podman made an empty
file `null` in that folder of the machine. So a start checks `/dev`.

## Not tried yet

- `--docker` with the two folders.
- An owner whose number is not 1000, and Ubuntu 24.04 with Podman 4.9.
- Changing an existing workspace, with a stop at each step.
