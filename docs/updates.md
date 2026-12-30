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

1. Read [the notes](#notes-for-each-version) between your version and the new one, also [the older ones](older-versions.md) if you come from before 0.24.0.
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

## Notes for each version

| From | What changes |
| --- | --- |
| **0.26.0** | **[Relay](guide.md#run-commands-where-only-you-can-log-in) has a program of its own, with a much clearer screen.** The request of the agent, the risk, the command and its output each have a box, and a list shows all commands. **You choose the permissions there, with the names of T3 Code.** Supervised asks before each command, and before its output is sent. Auto runs what you asked for, and sends its output if no secret is seen in it. Full access is new: it runs every command and sends its output, without asking. Shift+Tab goes to the next one. **Did you choose `2`?** It ran what you asked for, and always showed you the output. It is gone: use Supervised or Auto. Output with a `!` can hold a secret, and `h` hides that line. **Does a session run during the update? Start it again after it,** with a new line from `roamspace relay`. That line now gets a program of 1.3 MB from your storage instead of `relay.sh`. It needs no root and no installation. Does it say "Permission denied"? Then programs may not start in that folder, so go to another one. The plain view and `RELAY_PLAIN` are gone. **To build roamspace yourself, you now also need Go** |
| **0.25.0** | **Saves cost less of your machine.** While no agent works, a workspace is now [saved every half hour](guide.md#saves), and not every five minutes. So work that you do yourself then, such as in a terminal, can wait half an hour for its save: `roamspace save demo` saves it at once. While agents work, and when they are done, nothing changes. A save no longer reads files again that did not change, such as those that pnpm shares between projects, and reads T3 Code's database in far fewer pieces. The warnings about an old save now come after 45 minutes. **The first save after the update can take longer,** because it stores all folders once more. **Restoring is safer,** with restic 0.20.0. Each machine downloads that by itself, about 40 MB. **Less waiting:** when a workspace [moves back](guide.md#add-a-machine-move-a-workspace) to a machine, when you [restore one file](guide.md#get-a-file-or-folder-back), and at the first command on a new machine with [`away`](guide.md#run-commands-on-other-machines). **New workspaces have security fixes for Node,** and newer versions of Claude Code, Codex and cloudflared. In a workspace that you have already, `mise install node@24.24.0 && mise use -g node@24` updates the Node of your projects. Restart it once too: then `workspace-save`, `workspace-restore` and `workspace-restart` use the new one |

<a id="to-0210"></a><a id="to-0200"></a><a id="to-0190"></a><a id="to-0180"></a>**From before 0.24.0?** Read [the notes for older versions](older-versions.md) too.
