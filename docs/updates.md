# Updating

## roamspace itself

All your machines need the same version. One command updates them all.

**From before 0.14.0, first update to 0.21.0,** on all machines. Newer versions cannot read all that such an old one wrote.

1. Follow [this page as it was for 0.21.0](https://github.com/rhernaus/roamspace/blob/v0.21.0/docs/updates.md), with the notes for the versions
   after yours. In its step 3, use `base=https://github.com/rhernaus/roamspace/releases/download/v0.21.0`, because `latest` is newer. Do not run
   `roamspace update` yet, also where that page says so: it gets the newest version too.
2. Restart each workspace once with `roamspace restart demo --wait`, or start it if it was released. Wait until `roamspace list` shows a save from after that.
3. May agents rent? Set each budget again, with `roamspace cloud budget`.
4. Go on below.

**First read the notes of each version after yours,** because some need a step before the update. They are on
[the page of each release](https://github.com/rhernaus/roamspace/releases), and those of the newest versions also [below](#notes-for-each-version). Do you
come from before 0.25.0? Then read [the older ones](older-versions.md) too. After that, run this on any of your machines:

```sh
roamspace update --all --restart
```

**Or tell an agent:** "update roamspace". It runs the same command in its workspace, tells you what changes, and shows a card in the chat. Only your own
yes there starts it.

What happens then:

1. **The machine where it runs gets the new version first.** If that does not start there, nothing is asked of the others.
2. **The others get it by themselves** within some minutes, from the official release and with its checksum. They do not have to reach each other: only
   the version goes through your storage. A machine that is off does this when it is back. If a download fails, it tries again every ten minutes.
3. **Workspaces that run get it within a minute,** and go on with their work: `away`, the screens of agents, the docs and all else of roamspace.
4. **A workspace restarts only if this version needs that,** which is rare, as soon as no agent in it is busy. Until then, it keeps all of its older
   version. If none has to, the command says so.

**Is there a new image too?** Each machine makes it in the background for the workspaces that run there, which can take minutes. A workspace gets the newer
programs in it, such as Tailscale, at its next start, whenever that is. It works with the older ones until then.

The command tells how it goes. With Ctrl-C you only stop looking, and `roamspace status` shows how far it is. A second run does no harm: it
only tries again what failed. Without `--restart`, it names the workspaces that still have to restart, and you can do that later with the same command. In a script,
add `--yes`.

**Commands on [a machine that lends](guide.md#lend-your-own-machines)** go on during the update. What a workspace borrowed before it stays in use, also after
a restart, and keeps the older programs until it ends. For newer ones at once: `roamspace burst demo --stop`.

### From 0.26.1 or older

These cannot hear it through the storage yet. So this is needed once:

- **From 0.21.0 on:** run `roamspace update --all --restart` on the machine where you added the others. It reaches them over SSH. **Is one missing there?** Run
  `roamspace update` on that machine, and then the command above on one of them.
- **From 0.17.0 to 0.20.0:** `roamspace update --all` there does step 1 below on all of them.
- **Older:** do both steps on each machine.

1. Install the new version. Your workspaces keep running.

   ```sh
   base=https://github.com/rhernaus/roamspace/releases/latest/download
   mkdir -p ~/.local/bin && new=$(mktemp -d) && cd "$new" &&
     curl -fsSL --fail-early -O $base/roamspace-linux-x64 -O $base/SHA256SUMS &&
     sha256sum --check SHA256SUMS && install -m 755 roamspace-linux-x64 ~/.local/bin/roamspace &&
     ~/.local/bin/roamspace refresh
   ```

2. Restart each workspace once: `roamspace restart demo --wait`. That gives it the new image, with the newest `away`. It waits
   until no agent is busy. You can also [interrupt them](#restart-while-an-agent-is-busy).

A workspace with [your own image](guide.md#your-own-image) gets the scripts and docs of the new version too. Only T3 Code and the other programs in
that image stay as they are. For newer ones, build it again from the new version's image, push it under a new tag, and start the workspace with `--image`.

## T3 Code in a workspace

Each roamspace version starts new workspaces with the T3 Code release that it was tested with. To choose another one, or
to update an existing workspace:

```sh
roamspace start demo --t3 0.1.18
```

Run it on the machine that has the workspace. [Only T3 Code restarts](#what-restarts), so it is away for some seconds and all else goes on. Is an
agent busy? Then add [`--wait` or `--interrupt`](#restart-while-an-agent-is-busy). Afterwards you cannot go back to an older release. T3 Code's own
**Update** skips a workspace, and says "needs a manual update". This is that update.

## What restarts

| | Only T3 Code | The whole workspace |
| --- | --- | --- |
| **With** | `roamspace start demo --t3 0.1.18`, or `workspace-restart` in the workspace | `roamspace restart demo`, or `workspace-restart --all` in the workspace |
| **You need it for** | Another T3 Code, or a setting that it only reads at its start | New API keys of `roamspace setup --login`, a change in `/state/startup.sh`, or a version of roamspace that needs it. `start` does it by itself for `--devices`, `--docker` and `--time-zone` |
| **It is away for** | Some seconds | About half a minute |
| **Ends** | T3 Code, its agents and terminals, and what those started, also with `&` or `nohup` | All that runs. `/tmp` is empty after it |
| **Goes on** | Services, jobs of `systemd-run`, Docker, screens, Tailscale and `/tmp` | Nothing. Services that you enabled start again |

- **T3 Code ended by itself?** Then it starts again in the same way. If it ends within a minute, the whole workspace starts again.
- **Did roamspace 0.27.0 or older start this workspace,** or does the new image set other variables? Then the whole workspace restarts, also for `--t3`.

## Restart while an agent is busy

`roamspace restart demo` refuses while an agent is busy. Then choose:

```sh
roamspace restart demo --wait       # as soon as no agent is busy. Ctrl-C changes nothing
roamspace restart demo --interrupt  # now
```

`roamspace start demo --t3 0.1.18` has the same two.

**What does it wait for?** After `roamspace update --all --restart`, or if an agent asked for it, the restart waits by itself, which can take
hours. `roamspace status` then names the threads that hold it up, those that wait for your answer first:

```text
It restarts once no agent is busy. Now: 1 thread waits for your answer ("Fix the login"), and 2 are at work ("Update the docs", "Run the tests").
```

For [only T3 Code](#what-restarts), it begins with `T3 Code in it restarts once no agent is busy`. `--wait` says the same. On your other machines, and in other workspaces, `status` only says how many there are, and that number can be some minutes old.

**To take such a restart back:** `roamspace restart demo --cancel`, or `workspace-restart --cancel` in the workspace. It goes on as it is, until
you restart it or run `roamspace update --all --restart` again. One with `--wait` ends with Ctrl-C, where it runs.

**Work in the background counts too,** also after the turn that started it: a test or a subagent that an agent waits for, and a
long job that it runs with `systemd-run --user`. The message says which of the two, and how to stop a job. Only T3 Code does not wait for such a job, because that goes on. A server that an agent
started in its thread and does not wait for, or that it enabled as a service, does not count.

**With `--interrupt`,** T3 Code continues the turn by itself, and tells the agent that it was cut short. This was tested with T3 Code 0.1.18.
**Commands that run are cut off**, such as a long test, and so are subagents. The agent has to start them again.

- **Does an agent wait for your answer or approval?** Then it still refuses, because that turn would not continue.
- **What you have to resume yourself:** messages that wait in a queue, and threads that you snoozed or settled. Also a turn
  that asked for approval in the last moment before the stop: tell the agent to continue.
- **Keep the setting on** in T3 Code, also for each project: **Settings → Maintenance → Continue threads after restarts**.
- **Not for a move:** `roamspace move` and `roamspace release` refuse while an agent is busy. They have `--wait` too.

## Notes for each version

Only the newest versions are here. [The page of each release](https://github.com/rhernaus/roamspace/releases) has its own notes.

<a id="to-0210"></a><a id="to-0200"></a><a id="to-0190"></a><a id="to-0180"></a>**From before 0.25.0?** Read [the notes for older versions](older-versions.md) too.

### 0.28.0

**You have to do**

- **Let each workspace restart one last time:** `roamspace update --all --restart` does that, each one as soon as no agent in it is busy. Until then, a workspace
  keeps all of its older version. After that, most updates need no restart anymore.
- **Do you use `workspace-restart` for more than T3 Code,** such as after a change in `/state/startup.sh`? Then add `--all`. Without that, it now only
  restarts T3 Code.

**New**

- **[An update goes into the workspaces that run](#roamspace-itself),** within a minute, and nothing in them stops. A workspace only restarts if a version cannot
  work without that, which is rare.
- **[T3 Code restarts alone](#what-restarts),** for another version of it, for a setting that it only reads at its start, or if it crashed. It is away for some
  seconds. Your services, jobs of `systemd-run`, Docker, screens, Tailscale, the relay and `/tmp` go on.
- **`roamspace start demo --t3 <version>` has `--wait`,** and then does it as soon as no agent is busy.
- **[Hear on your phone that an agent waits](guide.md#hear-on-your-phone-that-an-agent-waits),** also if your workspace is only on Tailscale. The guide says how.
- **A new image is made in the background** after an update, so a start after a reboot does not wait for it. That takes some minutes of the CPUs, and about 1.5 GB more
  on the disk until the workspaces have restarted.
- **If the disk is almost full, what is old in all of `/tmp` goes,** and not only in `/tmp/cache`.

### 0.27.0

**You have to do**

- **Run this update the old way, once more:** `roamspace update --all --restart` on the machine where you added the others. A machine that it does not
  reach over SSH needs `roamspace update` there, and after that the first command once more. [More about it](#from-0261-or-older). Later updates need
  only one command, on any machine.
- **Let each workspace restart once.** The command above does that as soon as no agent in it is busy. Most of what is new only works after that.
- **Do you have [your own image](guide.md#your-own-image)?** After the update, build it again from the image of this version, push it under a new tag,
  and run `roamspace start demo --image` with that tag for each workspace that uses it. After that, you only have to do so for something new in the
  system.
- **Does this machine keep the storage, and do you have no second copy?** Then `roamspace status` says that not all is well, until you [make
  one](guide.md#a-second-copy).
- **Did you write your own rules for Codex inside the note of roamspace,** in `/state/codex/AGENTS.md`? Put them below it: each start now replaces the
  whole note.
- **Does a project use Playwright without `channel: "chrome"`?** Run `npx playwright install chromium` in it, and again after each restart. A
  workspace no longer downloads that browser by itself.

**New**

- **[One `roamspace status` for all your machines.](guide.md#check-your-machines)** It says what is wrong on each one, and which one is silent. It
  also works in a workspace, so you can ask an agent: "is all well with roamspace?"
- **[One command updates all machines](#roamspace-itself),** without SSH between them. Or ask an agent, and say yes in the chat. Most later versions
  need no new image, and only restart the workspaces that need it.
- **[A message on your phone](guide.md#a-message-on-your-phone)** when a workspace was not saved for 45 minutes, and when all are saved again. Turn it
  on with `roamspace notify`, once all machines have this version.
- **[You see which threads a restart waits for](#restart-while-an-agent-is-busy),** and can take it back with `--cancel`.
- **[`away`](guide.md#run-commands-on-other-machines) fails if a program in a pipe fails,** so `away 'pnpm test | tail -20'` no longer hides a failed
  test. A search that finds nothing now counts as failed too: `away 'grep x file | wc -l || true'` prevents that. Is the filter behind `away`, and
  does the command fail on another machine? Then the last line names a file with all its output.
- **[A machine lends the memory that is really free](guide.md#lend-your-own-machines),** so more workspaces can use it. If very large builds fill it
  together, one can end with exit code 137.
- **A borrowed machine stays ready for 12 hours,** also if nothing runs there, and `away --status` answers at once.
- **[Codex can judge the commands of the relay too](guide.md#run-commands-where-only-you-can-log-in),** so that needs no sign-in for Claude anymore.
  Did you choose a model of Claude Code or Codex for text generation in T3 Code? Then that one judges them now.
- **Several threads can use one relay session.** Each one waits for its turn, and only gets its own answers.
- **News and warnings come once,** in the thread that you read, and not in the one of a subagent. Codex always has the current note about its
  workspace.
- **`roamspace doctor` and `setup` say what is missing before the long steps,** such as a newer Podman, and name a disk size that fits.
- **The log of the service only has roamspace's own lines.** What a workspace prints is in `podman logs`.
- **Do you use an S3 bucket?** A machine with one workspace makes about 100,000 small reads and 4,500 small writes more in it each month.
