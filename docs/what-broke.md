# What broke?

**Was a machine stolen?** Then [begin there](#a-machine-is-stolen-or-sold). Otherwise you have time: leave what still runs as it is, and do not
restart it.

![First find what is lost. A machine without the storage: continue its workspaces on another one. The storage, or a machine that had it: use the second copy, and then continue the workspaces of that machine. Without a second copy, copy your work out of the workspaces that still run. All machines: with the save key, and a second copy or a bucket, start again on a new machine. Without those, only what is elsewhere is left, such as in Git. A machine that was stolen or sold: take its access away.](images/what-broke.svg)

| What happened | What you still have |
| --- | --- |
| **[A machine is lost](#a-machine-is-lost)** | All until the last save of its workspaces, mostly some minutes before |
| **[The storage is lost](#the-storage-is-lost)** | All in the workspaces on your other machines. Of the machine that broke, all until the second copy |
| **[Everything is lost](#everything-is-lost)** | With the save key: all until the last save in a bucket, or until the second copy |
| **[A machine is stolen, or sold](#a-machine-is-stolen-or-sold)** | The same as if it is lost. But someone else may have it too |

**Which machine has the storage?** `roamspace machine list` says it on each of them, also if the storage does not answer.

**Something smaller?** [A file or folder is gone](guide.md#get-a-file-or-folder-back) · [An agent broke the
workspace](guide.md#go-back-to-an-older-save) · [The saves are damaged](guide.md#damaged-saves) · [You see a message](known-problems.md)

## A machine is lost

Nothing takes over by itself, because a silent machine may still be working. Is it really gone, and did it have the storage? Then first
[bring that back](#the-storage-is-lost). `roamspace list` on another machine shows which workspaces it had. For each of them:

1. On a machine that you added: `roamspace start demo --continue-from-last-save`
2. Remove the old address. T3 Connect: **Settings → your account picture → Manage account → T3 Connect → Deregister**.
   Tailscale: remove the device under [Machines](https://login.tailscale.com/admin/machines).
3. Run `roamspace connect demo` again, with the option that you used before. Does a device still show it as offline? Press **Reconnect**.

**What is gone:** work after the last save, `/tmp`, and Docker's images and containers.

**What else did it do?** If it made a copy, `roamspace machine remove` names that. [Make it](guide.md#a-second-copy) on another machine. If it rented at Hetzner or
DigitalOcean, delete that machine on their website, or it goes on costing money.

**Will it never come back?** Once its workspaces run elsewhere, run `roamspace machine remove <machine>` on the machine that has the storage,
or on any if that is a bucket. Until then, `roamspace status` says that nothing was heard of it, and each update names it.

**Does it come back?** Then it stops its old copies and keeps their files. `roamspace list` there shows where, and [how to delete
them](guide.md#make-room-on-a-machine). If it had the storage, [first do this](#the-old-machine-comes-back).

## The storage is lost

Is its machine only off, or is its disk not mounted? Then solve that. Until then, work goes on, and saves wait.

**Does only the disk of that machine still work?** Its `~/.roamspace/storage` is newer than any copy. Copy that folder to
`~/.roamspace/storage` on another machine with `cp -a`, and run `roamspace setup` there. Then do the steps
[under "Then, on that same machine"](#use-the-second-copy).

### Use the second copy

`roamspace status` says where each copy is and until when, on the machine that made it. Choose the newest one that has all. **Does the machine that had the storage still run?** Then first set the old
one aside there:

```sh
systemctl --user disable --now roamspace-storage && mv ~/.roamspace/storage ~/.roamspace/storage-broken
```

**In a folder:** on the machine with that disk. `mv` moves the copy, so it is then the storage, and no second copy anymore.

```sh
mkdir -p -m 700 ~/.roamspace && mv -T /mnt/disk/roamspace ~/.roamspace/storage && roamspace setup
```

**No room on the main disk?** Use `ln -s /mnt/disk/roamspace ~/.roamspace/storage` instead of `mv`. That disk then has to be there after
each restart.

**In a bucket:** on any machine, with the file for the bucket of the copy:

```sh
roamspace setup --storage bucket.json
```

**Then, on that same machine:**

1. Run `roamspace machine add <machine>` for each of your others.
2. [Continue the workspaces](#a-machine-is-lost) of the machine that broke.
3. [Make a new copy](guide.md#a-second-copy).

**Did someone else change your bucket?** Then also saved logins, budgets or the record of a workspace can be wrong in the copy. In `older/` in the copy are those files as they were, in a folder for each day of the
last week. Before you use the copy:

1. Put the ones from before the change back in their place, such as `older/2027-01-05/secrets.json` to `secrets.json`.
2. In the folders `index/` and `snapshots/` of each `saves-…/` of the copy, delete the files that came since the change. One bad file there can make all saves of a workspace unreadable. Those from before the change are
   still there, and are enough for the saves from before it.

**The copy is older than your work.** A workspace on another machine goes on and saves again. One that you created, moved or restarted
after the copy cannot: it stops, or says that its record is gone. Its files stay on its machine, and `roamspace list` there shows where.

### The old machine comes back

It would start its old copies, with its old storage. So first run this there, and then `roamspace machine add` for it, on the machine that
has the storage now:

```sh
systemctl --user disable --now roamspace roamspace-storage
```

### No second copy

The saves are gone. But each workspace that still runs has all its work, as long as you do not stop it. Copy it to a new one:

1. On each machine: `mv ~/.roamspace/storage.json ~/.roamspace/storage-old.json`. On the one that had the storage, also [set that
   aside](#use-the-second-copy).
2. On the machine that will keep the new storage: `roamspace setup`. Then `roamspace machine add <machine>` for each of the others.
3. On the machine where `demo` runs:

   ```sh
   roamspace create demo2
   roamspace exec demo -- tar -c -C /state workspaces | roamspace exec demo2 -- tar -x -C /state
   ```

   **This takes only your projects.** Do you need more, such as files in your home folder? Copy them in the same way. A database: first
   export it to a file in a project, such as with `pg_dump`.

4. Give `demo2` [an address](guide.md#reach-a-workspace), sign in to your agents there, and [bring the threads
   along](guide.md#bring-projects-and-threads-along).

Use another name, as here: `roamspace create demo` would stop the old one. That one runs until the machine restarts, and saves nothing. So
look first if all is in the new one.

## Everything is lost

You need two things, and nobody can replace them:

| | Where it can be |
| --- | --- |
| **The save key** | Where you kept it after the first `setup`. Or in `~/.roamspace/save.key` on the disk of any of your machines |
| **The saves** | In your S3 bucket, in a second copy, or in `~/.roamspace/storage` on the disk of the machine that had the storage |

**Is one of them gone?** Then roamspace cannot bring anything back. What is left is what is elsewhere, such as commits that your agents
pushed.

**Do you have both?** On a new machine:

1. [Install roamspace](https://github.com/rhernaus/roamspace#set-it-up), and install what `roamspace doctor` misses. **Do not run
   `roamspace setup` yet,** also not if it says so: that would make a new, empty storage. Put the save key in a file, such as `save.key`.
2. With the saves in a folder:

   ```sh
   mkdir -p -m 700 ~/.roamspace && cp -a /mnt/disk/roamspace ~/.roamspace/storage && roamspace setup --save-key save.key
   ```

   Or in a bucket. Make a new key for it at your provider if you lost that, and use [the same `prefix`](guide.md#an-s3-bucket-instead) as before:

   ```sh
   roamspace setup --storage bucket.json --save-key save.key
   ```

3. `roamspace list` now shows your workspaces. **None?** Then the bucket or the `prefix` is another one. Run `rm ~/.roamspace/storage.json`,
   and do step 2 again with the right one.
4. Make [the disk for the workspaces](guide.md#a-disk-with-btrfs), if your home folder is not on btrfs: `roamspace setup --disk 100G`
5. Do your agents use API keys? `roamspace setup --login agents.env`. A workspace gets them when it starts, so do this first.
6. [Continue each workspace](#a-machine-is-lost).

**What else no save has:** the keys of cloud providers (`roamspace cloud add`), your other
machines (`roamspace machine add`), and [the second copy](guide.md#a-second-copy) for from now on.

## A machine is stolen, or sold

**Do you still have it?** Run `roamspace release` there for each workspace, [move the storage](guide.md#move-the-storage) if it has that,
and [remove roamspace](guide.md#remove-roamspace). Then do step 2, and erase its disk.

**Is it gone?** Whoever can read its disk has the save key, the keys of the storage, and all of the workspaces that ran there. So be quick:

1. **Remove it from your tailnet,** and the workspaces that ran there too, under [Machines](https://login.tailscale.com/admin/machines).
2. **Take its access to your saves away.** Did it have the storage itself? Then [use the second copy](#use-the-second-copy) first. On the
   machine that has the storage now, or on any if that is a bucket:

   ```sh
   roamspace machine remove my-server
   ```

   The storage and your other machines get new keys. If one is off, or was not added from here, this says what to run for it. Until then it
   works, but saves nothing. **With a bucket,** only your provider can make keys: make a second one, put it in `bucket.json`, and add
   `--storage bucket.json`. Delete the old key when this says so.
3. **[Continue its workspaces](#a-machine-is-lost)** on another machine.
4. **Replace what was on it:**

| What | Where |
| --- | --- |
| Sign-ins and API keys of your agents | At their provider. Then `roamspace setup --login agents.env` on each machine, and `roamspace restart demo --wait` for each workspace that runs there. Or sign in again in the workspace |
| All that `roamspace secret list` shows, also for other workspaces | At each website, and where you made each key. Then `roamspace secret change shop` |
| All other sign-ins in its workspaces, such as GitHub and websites | At each of them |
| Devices of T3 Code | **Settings → Sharing & access** |
| Its SSH key | Take it out of `~/.ssh/authorized_keys` on your other machines |
| The key of a cloud provider, if it could rent | At the provider. Then `roamspace cloud add` |
| The key of the bucket with a copy, if it made that | At the provider. Then `roamspace storage add <name> --storage <file>` on the machine that makes it now |

**Did it have the storage or a second copy?** Then it has the saves of all your workspaces, and the key that opens them. So replace the
sign-ins of all of them. The save key itself stays the same: without the storage's new keys, nobody can get your newer saves with it.
