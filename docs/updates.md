# Updating

## roamspace itself

Do this on all machines at the same time. They all need the same version.

**From before 0.14.0, first update to 0.21.0,** on all machines. Newer versions cannot read all that such an old one wrote.

1. Follow [this page as it was for 0.21.0](https://github.com/rhernaus/roamspace/blob/v0.21.0/docs/updates.md), with the notes for the versions
   after yours. In its step 3, use `base=https://github.com/rhernaus/roamspace/releases/download/v0.21.0`, because `latest` is newer. Do not run
   `roamspace update` yet, also where that page says so: it gets the newest version too.
2. Restart each workspace once with `roamspace restart demo --wait`, or start it if it was released. Wait until `roamspace list` shows a save from after that.
3. May agents rent? Set each budget again, with `roamspace cloud budget`.
4. Go on below.

**From 0.21.0 on,** read the notes, do step 2 below, and run this on the machine where you added the others. It does steps 3 and 4 below on
all of them:

```sh
roamspace update --all --restart
```

Each workspace restarts as soon as no agent in it is busy. At the end, it says which ones restarted, and what to do about the others. The
machines restart them by themselves, so you can stop looking with Ctrl-C. In a script, add `--yes`.

From 0.17.0 to 0.20.0, `roamspace update --all` does step 3 below on all of them.

1. Read [the notes](#notes-for-each-version) between your version and the new one, also [the older ones](older-versions.md) if you come from before 0.20.0.
   Some need a step before the update.
2. End what is in use on other machines: `roamspace burst demo --stop`. Wait until `roamspace list` shows none.
3. Install the new version. Your workspaces keep running.

   ```sh
   base=https://github.com/rhernaus/roamspace/releases/latest/download
   mkdir -p ~/.local/bin && new=$(mktemp -d) && cd "$new" &&
     curl -fsSL --fail-early -O $base/roamspace-linux-x64 -O $base/SHA256SUMS &&
     sha256sum --check SHA256SUMS && install -m 755 roamspace-linux-x64 ~/.local/bin/roamspace &&
     ~/.local/bin/roamspace refresh
   ```

4. Restart each workspace once: `roamspace restart demo --wait`. That gives it the new image, with the newest `away`. It waits
   until no agent is busy. You can also [interrupt them](#restart-while-an-agent-is-busy).

A workspace with [your own image](guide.md#your-own-image) keeps that one. Build it again from the new version's image,
push it under a new tag, and start the workspace with `--image`.

## T3 Code in a workspace

Each roamspace version starts new workspaces with the T3 Code release that it was tested with. To choose another one, or
to update an existing workspace:

```sh
roamspace start demo --t3 0.1.18
```

Run it on the machine that has the workspace, when no agent is busy, or [with
`--interrupt`](#restart-while-an-agent-is-busy). It restarts the workspace, and afterwards you cannot
go back to an older release. T3 Code's own **Update** skips a workspace, and says "needs a manual update". This is that
update.

## Restart while an agent is busy

`roamspace restart demo` refuses while an agent is busy. Then choose:

```sh
roamspace restart demo --wait       # as soon as no agent is busy. Ctrl-C changes nothing
roamspace restart demo --interrupt  # now
```

**Work in the background counts too,** also after the turn that started it: a test or a subagent that an agent waits for, and a
long job that it runs with `systemd-run --user`. The message says which of the two, and how to stop it. A server that an agent
started in its thread and does not wait for, or that it enabled as a service, does not count.

**With `--interrupt`,** T3 Code continues the turn by itself, and tells the agent that it was cut short. This was tested with T3 Code 0.1.18.
**Commands that run are cut off**, such as a long test, and so are subagents. The agent has to start them again.

- **Does an agent wait for your answer or approval?** Then it still refuses, because that turn would not continue.
- **What you have to resume yourself:** messages that wait in a queue, and threads that you snoozed or settled. Also a turn
  that asked for approval in the last moment before the stop: tell the agent to continue.
- **Keep the setting on** in T3 Code, also for each project: **Settings → Maintenance → Continue threads after restarts**.
- **Not for a move:** `roamspace move` and `roamspace release` refuse while an agent is busy. They have `--wait` too.

## To 0.21.0

Update all machines at the same time: a move, and a command for a workspace on another machine, need the same version on both.

- **`--restart` does not work for this update itself,** because your old version does it. Run `roamspace update --all`, and then
  once more `roamspace update --all --restart`, on the machine where you added the others.
- **A server that an agent started with `systemd-run` holds up a restart,** until someone stops it. The message says which one, and how. An
  agent can put a unit in `~/.config/systemd/user` instead: that server starts again with the workspace.

## Notes for each version

| From | What changes |
| --- | --- |
| **0.22.0** | **After the update, run `roamspace doctor` on each machine that has workspaces.** Is their disk a file, as `roamspace setup --disk` makes? Then it gives [one command that makes that faster](guide.md#a-disk-with-btrfs), so that workspaces do not stop for a minute when agents read a lot. **[A second copy](guide.md#a-second-copy) of all saves:** `roamspace storage copy --to <folder> --nightly` keeps one on another disk or machine, or in a bucket with `--storage <file>`. `roamspace status` says until when it has all. **You can [move the storage](guide.md#move-the-storage)** with `roamspace storage move`, to another machine, to a bucket or back. First update all machines, and start `relay.sh` again after a move. **[What broke?](what-broke.md)** says what to do after you lost a machine, the storage or everything, or after a theft. **`roamspace status` says in one look whether all is well,** also who uses the machines that lend, and what is wrong with the second copy. `roamspace save demo` now saves at once. So leave out `--now`: it still works, but a later version refuses it. **A workspace that comes back to a machine downloads only what differs** from the old copy there. `roamspace delete demo --old-copies` still makes room, but then a return downloads everything. **For agents:** the note about their workspace is half as long, and the docs of their version are in `/opt/roamspace/docs`. `sudo service postgresql start` works. New pages: [all commands](commands.md), and [known problems](known-problems.md) by their message. **From before 0.14.0?** [First update to 0.21.0](#roamspace-itself) |
| **0.21.0** | [What to know for the update](#to-0210). **Restarts wait for your agents:** `roamspace update --all --restart` also restarts each workspace, as soon as its agents are done, and `restart`, `release` and `move` have [`--wait`](#restart-while-an-agent-is-busy). What an agent still runs in the background after its turn now counts as work, so a restart no longer ends it without a word. Agents can ask for a restart with `workspace-restart`. **You can [take a whole workspace back to an older save](guide.md#go-back-to-an-older-save)**, also if it does not start anymore: `roamspace start demo --save <id>`, or `--before "<time>"`. It first saves how the workspace is now, so you can return. Agents can give a save a name with `workspace-save --note`. **[`roamspace move`](guide.md#add-a-machine-move-a-workspace) first checks whether the other machine can run the workspace**, and shows each step. `move`, `save --now`, `restart` and `burst` now work from any of your machines that reaches the one with the workspace. **For a new machine,** `roamspace setup --disk 100G` makes [the disk with btrfs](guide.md#a-disk-with-btrfs), and `roamspace doctor` says what it needs before you set it up. The commands of agents work after a restart of the workspace |

<a id="to-0200"></a><a id="to-0190"></a><a id="to-0180"></a>**From before 0.20.0?** Read [the notes for older versions](older-versions.md) too.
