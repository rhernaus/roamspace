# Updating

## roamspace itself

Do this on all machines at the same time. They all need the same version.

**From 0.21.0 on,** read the notes, do step 2, and run this on the machine where you added the others. It does steps 3 and 4 on
all of them:

```sh
roamspace update --all --restart
```

Each workspace restarts as soon as no agent in it is busy. At the end, it says which ones restarted, and what to do about the others. The
machines restart them by themselves, so you can stop looking with Ctrl-C. In a script, add `--yes`.

From 0.17.0 to 0.20.0, `roamspace update --all` does step 3 on all of them.

1. Read [the notes](#notes-for-each-version) between your version and the new one. Some need a step before the update.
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

## To 0.20.0

Do this once on each machine, and update all of them at the same time. Then restart each workspace: with that, it gets [a Docker of its
own](guide.md#docker-in-a-workspace), and Docker's volumes are saved and move along from then on.

- **Did you turn it off before, with `--no-docker`?** An older version did not write that down, so it comes on once. Turn it off
  again with `roamspace start demo --no-docker`, also before that restart. From now on, that stays, also after a move.
- **Restart it before you move it.** At that restart, Docker takes along the volumes that it already has. That can take minutes for large
  ones: the workspace works meanwhile, and `docker` waits. If you move it before, they wait on the old machine, and come along when the
  workspace starts there again.
- **That needs room** on the disk of the workspaces. If a volume does not fit, Docker does not start, `roamspace list` says which one, and
  nothing is lost.
- **Did it run on several machines?** Each takes its own volumes along when the workspace starts there. If the workspace has one with the
  same name already, the older one stays behind on that machine.
- **Update all machines at the same time.** An older version starts the workspace without Docker, and forgets `--no-docker`. The volumes
  stay on its disk.
- **A machine that misses something for Docker** starts the workspace without it, and `roamspace list` says what to do.
- **Add a mount option for the disk of the workspaces,** on each machine that runs them. Without it, a file that is written just when a
  save begins can be empty in that save, such as a new commit in Git. Workspaces go on meanwhile:

  ```sh
  sudo sed -i '\|/workspaces btrfs |s|user_subvol_rm_allowed|&,flushoncommit|' /etc/fstab
  sudo mount -o remount,flushoncommit ~/.roamspace/workspaces
  ```

## To 0.19.0

New workspaces have [only the basics](guide.md#what-agents-can-change), and agents install what a project needs.

- **Your existing workspaces keep all their software.** Only one from before 0.18.0 gets a new system at its first start, which is
  such a small one. Its agents hear what is gone and how to install it.
- **Restart each workspace after the update.** An older `away` sends no packages along, so commands on other machines can miss a
  program that they had before.
- **Commands only go to a rented machine if you name it,** as in `away --on rented-large pnpm test`. That also goes for one that you
  rented yourself. An older `away` still goes there by itself, so restart each workspace before you rent.
- **Only security fixes, Google Chrome, and Claude Code, Codex and OpenCode are updated by themselves now.** For [all else](guide.md#automatic-updates), agents hear
  what waits.

## To 0.18.0

Workspaces now need Podman and [a disk with btrfs](guide.md#a-disk-with-btrfs), with 5 GB of room for each. A machine that only lends
can keep Docker, and needs no btrfs. So first look what each machine with workspaces has:

| It has | What to do |
| --- | --- |
| **Podman and btrfs** | Update, and restart each workspace once |
| **No btrfs** | Release its workspaces, update, [make the disk](guide.md#a-disk-with-btrfs), and start them |
| **Docker** | Release its workspaces **before the update**: the new version cannot start them there again if that fails. Then run `sudo apt-get install podman crun btrfs-progs`, update, run `roamspace setup --disk 100G`, or without `--disk` if it has btrfs, and start them. Images and volumes of [Docker in a workspace](guide.md#docker-in-a-workspace) do not come along |

- **Does `roamspace release` name files that you cannot read?** A container in the workspace made them. They are in no save. Do you need
  them? Then give them to you with `sudo chown`, start the workspace, and release it again. Did you update already? Then only release it again.
- **Update all machines at the same time.** After its first start, an older version cannot read a workspace anymore, and there is no
  way back.
- **The first start** takes a minute longer. It makes a disk with a new system, and copies all of `/state` to it.
  Packages that agents installed with `apt-get` are installed once more, and an agent hears which ones do not exist anymore.
- **The old files stay** until the first save has the new disk. That save is some GB larger, once.
- **[Your own image](guide.md#your-own-image)** has to be made again from the new one, before the first start.
- **Caches are in `/tmp` now,** and empty after each restart. `/state/cache` stays as an ordinary folder, which is saved from now on.
  Nothing uses the old caches in it anymore, so an agent can delete those. If you move a workspace to another machine or make a
  new disk for it **before** its first start with 0.18, that folder stays behind, because no save has it. So first look what is in it.
- **Does the first start stop at a file that it cannot copy,** with "Permission denied" or "Invalid argument"? A container in the workspace made it. Nothing is lost: give it to you with
  `sudo chown`, and start again.
- **Not to 0.18.0 itself:** it left `/state/cache` behind, and agents can have work in there. Use 0.18.1.

## Notes for each version

| From | What changes |
| --- | --- |
| **0.21.0** | [What to know for the update](#to-0210). **Restarts wait for your agents:** `roamspace update --all --restart` also restarts each workspace, as soon as its agents are done, and `restart`, `release` and `move` have [`--wait`](#restart-while-an-agent-is-busy). What an agent still runs in the background after its turn now counts as work, so a restart no longer ends it without a word. Agents can ask for a restart with `workspace-restart`. **You can [take a whole workspace back to an older save](guide.md#go-back-to-an-older-save)**, also if it does not start anymore: `roamspace start demo --save <id>`, or `--before "<time>"`. It first saves how the workspace is now, so you can return. Agents can give a save a name with `workspace-save --note`. **[`roamspace move`](guide.md#add-a-machine-move-a-workspace) first checks whether the other machine can run the workspace**, and shows each step. `move`, `save --now`, `restart` and `burst` now work from any of your machines that reaches the one with the workspace. **For a new machine,** `roamspace setup --disk 100G` makes [the disk with btrfs](guide.md#a-disk-with-btrfs), and `roamspace doctor` says what it needs before you set it up. The commands of agents work after a restart of the workspace |
| **0.20.0** | [What changes for your workspaces](#to-0200). **Each workspace has [Docker](guide.md#docker-in-a-workspace) by default, and its volumes are saved and move along.** It works after a restart of the workspace, which also brings the version of `docker` that fits. Each start of Docker left two empty volumes without a name on your machine. New ones no longer stay. **[The screen of an agent](guide.md#screens-for-agents) waits up to 30 minutes** after the agent stops, with its programs, so you can take your time to sign in. An agent's shells find its screen, and links open there. **Agents give you [links to a dev server](guide.md#reach-a-workspace) that open on your phone**, if the workspace is on Tailscale. There, `tailscale serve` no longer takes the address of T3 Code by mistake, and Tailscale starts again if it stopped. An agent hears it when the memory was full or the machine is overloaded, and tells you two weeks before Tailscale wants a new sign-in. New: [`roamspace machine list` and `roamspace machine remove`](guide.md#when-a-machine-is-lost), which takes away the access of a lost or sold machine to your saves. Agents can let a long command go on with [`away --detach`](guide.md#run-commands-on-other-machines), and get the result later. **[Moving the storage to a new machine](guide.md#another-machine-for-the-storage):** without the save key, `setup` now stops, and no longer makes a new key that cannot open your saves. **On a phone, [an agent's screen](guide.md#screens-for-agents) has a bar** with the keyboard, a right click, zoom and the keys that a phone does not have. What you copy on a screen can go to your own device, a temporary sign-in says that it is one, and the main screen is a page with all screens, live. **OpenCode gets what Claude Code and Codex have:** the note about the workspace, its news, and a screen for each session. **Saves are checked once a week,** and `roamspace list` and your agent say so [if something is damaged](guide.md#damaged-saves). A new setup [deletes old saves by itself](guide.md#delete-old-saves); yours does not change. `workspace-restore` and `roamspace restore` can [take a save by its date](guide.md#get-a-file-or-folder-back), with `--before`. **Images of older versions [go by themselves](guide.md#make-room-on-a-machine),** except the one before, and `roamspace delete <workspace> --old-copies` deletes what a move left on a machine. All workspaces on a machine together can use 90% of its memory, from their next restart. **After something was deleted by accident, [`workspace-restore --missing`](guide.md#get-a-file-or-folder-back) finds all that is gone, and puts it back.** That also works if Node is gone. With a [new mount option](#to-0200), a save no longer has empty files in place of ones that were just written. |
| **0.19.0** | **New workspaces are smaller, and agents install what a project needs.** [What that changes for yours](#to-0190). What was installed in a workspace with `apt-get`, [the other machines get too](guide.md#what-goes-along). Of the system, only security fixes and Google Chrome [are updated by themselves](guide.md#automatic-updates), besides the agents. An agent hears once a day what else waits. A command that is not there says how to get it, and nothing installs itself anymore. **Your agent now tells you what is wrong** at the start of a session: if saves fail, or the disk has less than 10 GB left. Then old caches in `/tmp/cache` also go by themselves. **`away` only uses [a rented machine](guide.md#rent-a-machine) if you name it**, and the last line of each command says what came of it. New: `away --env` gives a command a key or token without showing it. The time of a save is now that of the work in it, so it can look older than before. `roamspace doctor` sees a full disk of the workspaces. `roamspace connect --tailscale` only shows links in a terminal. With `--docker`, tests that start their own containers with Testcontainers work again, after a restart of the workspace |
| **0.18.1** | The first start of an older workspace takes `/state/cache` along. 0.18.0 left it behind. On [the screens of agents](guide.md#screens-for-agents), you can now paste from a Mac and type characters with Option, and Command+D no longer hides all windows. The memory limit of a screen now counts for its browser too |
| **0.18.0** | **A workspace is now like a computer: every file stays, wherever it is, except in `/tmp`.** It needs [some steps on each machine](#to-0180). [Files and folders come back from old saves](guide.md#get-a-file-or-folder-back): agents do it with `workspace-restore`, and you with `roamspace restore`. Agents can also make a save with `workspace-save`. [`roamspace thin`](guide.md#delete-old-saves) deletes old saves in all workspaces, if you choose that. The sign-in of Claude Code and Codex moves along too, and [the browser on the screens of agents stays signed in](guide.md#screens-for-agents). After a restart, an agent's own services run again, and it hears that all else has stopped. You need no S3 bucket anymore: the first machine that you set up can keep [the storage of all workspaces](guide.md#your-own-storage) itself. That is now the default of `roamspace setup` on a new machine. Nothing changes if you have a bucket, and you cannot change from one to the other |
| **0.17.0** | The image is Ubuntu 26.04 instead of Debian 12, with Google Chrome instead of Chromium. Some things need a step from you. **Postgres** is version 18: write out a database in `/state` with `pg_dumpall` before the restart, and read it into a new one after. **Python** is 3.14: make virtual environments again that were made with the system's Python, and install `pip` packages again. The same goes for tools that `uv` installed with it: `uv tool upgrade --all --reinstall`. **The MySQL client** is that of MySQL, and not of MariaDB. **Your own image** must be made again. New: a workspace [updates itself](guide.md#automatic-updates), `roamspace update`, `roamspace doctor`, `roamspace status`, `roamspace screens` with a main screen, and `roamspace connect --ssh`. The screens of agents have a bar with a menu. `/tmp` is on the disk instead of in memory |
| **0.16.0** | [Agents are root in their workspace](guide.md#what-agents-can-change), with `sudo`, and what they change in the system stays. Before, they could only install Debian packages. Read [what that means for your machine](how-it-works.md#root-and-screens) first. New: `--devices` for [the GPU and KVM](guide.md#gpu-and-virtual-machines). A machine with an older version drops that setting. Go, Bun and OpenCode are in the image, and a missing command says how to get it. Browsers use their own sandbox. All of this works after a restart of the workspace. [Your own image](guide.md#your-own-image) must be made again from the new one. `away --install` is gone: use `apt-get install`. |
| **0.15.0** | You can [watch an agent's screen in T3 Code](guide.md#screens-for-agents), and take control there, without a VNC viewer. For that, restart each workspace once |
| **0.14.0** | Agents can have [a budget at each provider](guide.md#rent-a-machine), and `--total` sets a maximum for all of them together. They see all providers and sizes in `away --status`. If a rental goes over the budget, they ask you with a card in the chat. For that, restart each workspace once. A machine with an older version ignores the maximum, so first update them all. `roamspace relay` now also counts your answer on a question card, and no longer takes the question on it for your words |
| **0.13.1** | [Agents can rent](guide.md#rent-a-machine) from AWS too, within a budget. The smallest size there is now `c7i-flex.large` instead of `c7i.large`. It costs less, and also works on AWS's free plan |
| **0.13.0** | [Each agent gets a screen of its own](guide.md#screens-for-agents), and [`apt-get install` works](guide.md#what-agents-can-change). Both after a restart of the workspace. The image is about 440 MB larger. With Docker before version 28, there are no screens. `roamspace burst` can also rent from AWS, Google Cloud, Hetzner and DigitalOcean, after `roamspace cloud add`. [Agents can rent](guide.md#rent-a-machine) from Google Cloud within a budget. The other three are only for you. AWS has not been tried with a real account yet. Nothing changes if you use only Boat. New: `roamspace exec demo -- <command>` [runs a command in a workspace](guide.md#bring-projects-and-threads-along) and waits out a save, and `roamspace save demo --now` saves at once and waits for it. A workspace can have [its own time zone](guide.md#time-zone), with `roamspace start demo --time-zone Europe/Amsterdam`. Until then, existing ones stay in UTC. A machine with an older version drops that setting. A save of a very large workspace can now hold it still for up to two minutes. Before, it failed after 30 seconds. With [btrfs](guide.md#a-disk-with-btrfs), which you set up once per machine, a save stops the workspace for a moment only. That avoids that T3 Code says "is reconnecting" during a save. A workspace whose files are gone, such as with a disk that is not mounted, does not start empty anymore. There is also a page about [bringing a large project along](import.md) |
| **0.12.3** | Restart each workspace once. Until then, another machine that runs a command with `away --back` can write and delete files outside the project. A command that you refused in a `roamspace relay` session also needs your approval in later ones. A file that you cannot read no longer stops saves and moves. Two commands at the same time in one project: `away` could stop the second one with `ENOENT` |
| **0.12.2** | T3 Code can update Claude Code and Codex in a workspace, after a restart. Before, that failed with `EACCES`. They are now in `/state/home/.local`, which makes saves about 320 MB larger. From then on, update them in T3 Code: a new roamspace version no longer does |
| **0.12.1** | New workspaces start with T3 Code 0.1.18. An existing one keeps its release until you [update it](#t3-code-in-a-workspace) |
| **0.12.0** | `roamspace relay` shows one line to paste, and a short code to type. On the other machine, you choose what needs your approval: every command, or only what you [did not ask for in the chat](guide.md#run-commands-where-only-you-can-log-in). Commands can be longer than one line. Restart each workspace once, and start open sessions again. An older `relay.sh` does not work with this version |
| **0.11.0** | `roamspace burst demo` shows the extra machines of the workspace, and which ones it can get, with prices. Before, it rented one. That now needs `--size`. New: `roamspace restart demo`, and `roamspace save demo`, which shows the last save. `roamspace list` shows the workspaces of all your machines. In a workspace, `away --stop` is the new name of `away --stop-renting`, after a restart |
| **0.10.0** | A copy on another machine gets the tools that you installed in the workspace with `mise use -g`. For that, first end what is in use on other machines, and restart the workspace |
| **0.9.1** | Projects with a `rust-toolchain.toml` build on your other machines without extra steps. With `--docker`, tests that start their own containers find them. Both work after a restart of the workspace. Rust's `target` folders are not saved anymore, and do not move. Did you add rules to `/state/codex/AGENTS.md` before? Then replace the part above them once with `/etc/claude-code/CLAUDE.md`. From then on, it stays current |
| **0.9.0** | Agents can ask for [commands where only you can log in](guide.md#run-commands-where-only-you-can-log-in), with `away --relay`. That works after a restart of the workspace |
| **0.8.0** | A workspace can use several extra machines, and one that lends can help several workspaces. Machines with an older version do not see the new ones. `away` finds no extra machine until its workspace was restarted |
| **0.7.0** | Each workspace has its own budget. Before you update, run `roamspace cloud budget boat --off`, and set the budget again when all machines are updated. `away` gets a machine that lends by itself if the workspace's own one is overloaded, and runs the project's Setup action in a new copy. What `--send` sends now stays there |
| **0.6.1** | A machine that an agent rented is for all projects of the workspace. So first move a project that must not go to a provider to a workspace for which nobody rents |
| **0.6.0** | Workspaces can use your other machines |
| **0.5.0** | Agents can rent within a budget |
| **0.4.0** | `burst` runs single commands on a rented machine, and does not move the workspace anymore. End rentals of 0.3.0 with 0.3.0. If `agents.env` has the token of a Claude subscription, replace it with an API key, or sign in inside the workspace |
| **0.3.0** | Each workspace has its own place for saves, so the first save uploads everything once. Wait for that before you move a large workspace. After it, 0.2.0 can no longer save, start or fully delete the workspace |
