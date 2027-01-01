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
| **You need it for** | Another T3 Code, or a setting that it only reads at its start | New API keys of `roamspace setup --login`, a change in `/state/startup.sh`, or a version of roamspace that needs it. `start` does it by itself for `--devices`, `--docker`, `--local` and `--time-zone` |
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

### 0.31.0

**You have to do**

- **Update all your machines soon, most of all if your storage is a bucket at a provider.** This version closes security holes. Nobody reported that someone used them.
- **Commands on [a machine that lends](guide.md#lend-your-own-machines) are cut off once by this update.** So let long ones end first. The next command gets a new container by itself.
- **Do you use [your own image](guide.md#your-own-image), and is such a workspace released now?** Another machine then asks you to name the image once more, when it starts there. All
  others need nothing.
- **Could someone else have the key of your bucket?** Make a new one at your provider, and give it to your machines with `roamspace setup --storage <file>`.

**New**

- **Who can write in your bucket cannot choose what runs on your machines.** Before, they could name another image for a workspace, which then had all its files and sign-ins at the next start. Or they could
  let `away` send a project to a machine of theirs. Now an image needs a code that only your save key makes, and the list of machines that lend is encrypted. [What is still
  open there](how-it-works.md#security)
- **An agent cannot stop the service for your other workspaces.** With a strange thread database, it could keep the service busy for days, and then nothing was saved.
- **You approve it when an agent changes a login or key that another workspace uses too.** You get a card in the chat.
- **The relay shows a script without colors if it cannot be sure what is a comment or a text.** Before, a command could look like one of those.
- **`roamspace doctor` and `roamspace screens` leave out signs that your terminal would act on,** because an agent can change what a workspace prints.
- **[The screens of agents](guide.md#screens-for-agents) have the name of their thread.**
- **Signing in works on more websites,** such as the one of Red Hat, where the field for the user name counted as one for a code.

### 0.30.0

**You have to do**

- Nothing, if your workspaces restarted for 0.28.0. One that still waits for that gets what is new after it: `roamspace status` shows that.
- **Do you have an open relay session?** It goes on, with one command at a time. Start a new one with `roamspace relay` to run more at once.
- **Update all your machines before you use `--local`,** because an older version drops that setting.

**New**

- **[The relay runs up to 4 commands at the same time](guide.md#run-commands-where-only-you-can-log-in),** from one thread or several. A long command, or a question that
  waits for you, no longer holds up the rest. You still get one question at a time, and the bar at the top says what runs in the meantime. Two threads can now
  change the same thing at the same moment, as in two terminals.
- **Ctrl-C in the relay ends the command that you chose in the list,** if more than one runs. `q` does not end the session while something runs or has output for you.
- **[A folder for large files](guide.md#large-files-that-stay-on-one-machine),** such as video or simulation data: `roamspace start demo --local ~/demo-local` puts it at `/state/local`, and restarts the workspace for
  that. The folder stays after a restart, and is in no save. It does not move along: another machine has a folder of its own there.
