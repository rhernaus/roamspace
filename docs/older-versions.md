# Notes for older versions

For an update from before 0.24.0. First read [how to update](updates.md), which also has the notes for newer versions.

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
| **0.24.0** | **Programs with a window open at once on [the screen of an agent](guide.md#screens-for-agents),** also after an agent installed a package such as `nautilus`, `flatpak` or `libwebkit2gtk-4.1-dev`. Some then took 26 to 100 seconds. For that, restart each workspace once. **A full disk no longer keeps [a rented machine](guide.md#rent-a-machine):** it is deleted at its end, also if roamspace cannot write that down. `roamspace status` and `roamspace burst demo` now say when one is still there after its end. **`roamspace save demo --now` is refused now.** Leave out `--now`, also in your scripts: without it, the command does the same |
| **0.23.0** | **[Relay](guide.md#run-commands-where-only-you-can-log-in) is easier to use.** It has a full screen with a timer and colors, and the agent tells you in the chat when a question there waits for you. `y` runs a command, shows you the output and asks whether to send it. `s` runs it and sends the output without asking. `h` hides lines, `n` and `x` can say why, and only `q` ends the session. A command that is older than 15 minutes runs after a typed `yes`. `p` goes to the plain view. The line to paste gets `relay.sh` from your own storage instead of from GitHub. **Does a session run during the update? Start it again after it,** with a new line from `roamspace relay`. **To report a problem or an idea,** GitHub now has a form, and a private one for a security problem: see [known problems](known-problems.md) |
| **0.22.0** | **After the update, run `roamspace doctor` on each machine that has workspaces.** Is their disk a file, as `roamspace setup --disk` makes? Then it gives [one command that makes that faster](guide.md#a-disk-with-btrfs), so that workspaces do not stop for a minute when agents read a lot. **[A second copy](guide.md#a-second-copy) of all saves:** `roamspace storage copy --to <folder> --nightly` keeps one on another disk or machine, or in a bucket with `--storage <file>`. `roamspace status` says until when it has all. **You can [move the storage](guide.md#move-the-storage)** with `roamspace storage move`, to another machine, to a bucket or back. First update all machines, and start `relay.sh` again after a move. **[What broke?](what-broke.md)** says what to do after you lost a machine, the storage or everything, or after a theft. **`roamspace status` says in one look whether all is well,** also who uses the machines that lend, and what is wrong with the second copy. `roamspace save demo` now saves at once. So leave out `--now`: it still works, but a later version refuses it. **A workspace that comes back to a machine downloads only what differs** from the old copy there. `roamspace delete demo --old-copies` still makes room, but then a return downloads everything. **For agents:** the note about their workspace is half as long, and the docs of their version are in `/opt/roamspace/docs`. `sudo service postgresql start` works. New pages: [all commands](commands.md), and [known problems](known-problems.md) by their message. **From before 0.14.0?** [First update to 0.21.0](updates.md#roamspace-itself) |
| **0.21.0** | [What to know for the update](#to-0210). **Restarts wait for your agents:** `roamspace update --all --restart` also restarts each workspace, as soon as its agents are done, and `restart`, `release` and `move` have [`--wait`](updates.md#restart-while-an-agent-is-busy). What an agent still runs in the background after its turn now counts as work, so a restart no longer ends it without a word. Agents can ask for a restart with `workspace-restart`. **You can [take a whole workspace back to an older save](guide.md#go-back-to-an-older-save)**, also if it does not start anymore: `roamspace start demo --save <id>`, or `--before "<time>"`. It first saves how the workspace is now, so you can return. Agents can give a save a name with `workspace-save --note`. **[`roamspace move`](guide.md#add-a-machine-move-a-workspace) first checks whether the other machine can run the workspace**, and shows each step. `move`, `save --now`, `restart` and `burst` now work from any of your machines that reaches the one with the workspace. **For a new machine,** `roamspace setup --disk 100G` makes [the disk with btrfs](guide.md#a-disk-with-btrfs), and `roamspace doctor` says what it needs before you set it up. The commands of agents work after a restart of the workspace |
| **0.20.0** | [What changes for your workspaces](#to-0200). **Each workspace has [Docker](guide.md#docker-in-a-workspace) by default, and its volumes are saved and move along.** It works after a restart of the workspace, which also brings the version of `docker` that fits. Each start of Docker left two empty volumes without a name on your machine. New ones no longer stay. **[The screen of an agent](guide.md#screens-for-agents) waits up to 30 minutes** after the agent stops, with its programs, so you can take your time to sign in. An agent's shells find its screen, and links open there. **Agents give you [links to a dev server](guide.md#reach-a-workspace) that open on your phone**, if the workspace is on Tailscale. There, `tailscale serve` no longer takes the address of T3 Code by mistake, and Tailscale starts again if it stopped. An agent hears it when the memory was full or the machine is overloaded, and tells you two weeks before Tailscale wants a new sign-in. New: [`roamspace machine list` and `roamspace machine remove`](guide.md#when-a-machine-is-lost), which takes away the access of a lost or sold machine to your saves. Agents can let a long command go on with [`away --detach`](guide.md#run-commands-on-other-machines), and get the result later. **[Moving the storage to a new machine](guide.md#move-the-storage):** without the save key, `setup` now stops, and no longer makes a new key that cannot open your saves. **On a phone, [an agent's screen](guide.md#screens-for-agents) has a bar** with the keyboard, a right click, zoom and the keys that a phone does not have. What you copy on a screen can go to your own device, a temporary sign-in says that it is one, and the main screen is a page with all screens, live. **OpenCode gets what Claude Code and Codex have:** the note about the workspace, its news, and a screen for each session. **Saves are checked once a week,** and `roamspace list` and your agent say so [if something is damaged](guide.md#damaged-saves). A new setup [deletes old saves by itself](guide.md#delete-old-saves); yours does not change. `workspace-restore` and `roamspace restore` can [take a save by its date](guide.md#get-a-file-or-folder-back), with `--before`. **Images of older versions [go by themselves](guide.md#make-room-on-a-machine),** except the one before, and `roamspace delete <workspace> --old-copies` deletes what a move left on a machine. All workspaces on a machine together can use 90% of its memory, from their next restart. **After something was deleted by accident, [`workspace-restore --missing`](guide.md#get-a-file-or-folder-back) finds all that is gone, and puts it back.** That also works if Node is gone. With a [new mount option](#to-0200), a save no longer has empty files in place of ones that were just written. |
| **0.19.0** | **New workspaces are smaller, and agents install what a project needs.** [What that changes for yours](#to-0190). What was installed in a workspace with `apt-get`, [the other machines get too](guide.md#what-goes-along). Of the system, only security fixes and Google Chrome [are updated by themselves](guide.md#automatic-updates), besides the agents. An agent hears once a day what else waits. A command that is not there says how to get it, and nothing installs itself anymore. **Your agent now tells you what is wrong** at the start of a session: if saves fail, or the disk has less than 10 GB left. Then old caches in `/tmp/cache` also go by themselves. **`away` only uses [a rented machine](guide.md#rent-a-machine) if you name it**, and the last line of each command says what came of it. New: `away --env` gives a command a key or token without showing it. The time of a save is now that of the work in it, so it can look older than before. `roamspace doctor` sees a full disk of the workspaces. `roamspace connect --tailscale` only shows links in a terminal. With `--docker`, tests that start their own containers with Testcontainers work again, after a restart of the workspace |
| **0.18.1** | The first start of an older workspace takes `/state/cache` along. 0.18.0 left it behind. On [the screens of agents](guide.md#screens-for-agents), you can now paste from a Mac and type characters with Option, and Command+D no longer hides all windows. The memory limit of a screen now counts for its browser too |
| **0.18.0** | **A workspace is now like a computer: every file stays, wherever it is, except in `/tmp`.** It needs [some steps on each machine](#to-0180). [Files and folders come back from old saves](guide.md#get-a-file-or-folder-back): agents do it with `workspace-restore`, and you with `roamspace restore`. Agents can also make a save with `workspace-save`. [`roamspace thin`](guide.md#delete-old-saves) deletes old saves in all workspaces, if you choose that. The sign-in of Claude Code and Codex moves along too, and [the browser on the screens of agents stays signed in](guide.md#screens-for-agents). After a restart, an agent's own services run again, and it hears that all else has stopped. You need no S3 bucket anymore: the first machine that you set up can keep [the storage of all workspaces](guide.md#your-own-storage) itself. That is now the default of `roamspace setup` on a new machine. Nothing changes if you have a bucket, and you cannot change from one to the other |
| **0.17.0** | The image is Ubuntu 26.04 instead of Debian 12, with Google Chrome instead of Chromium. Some things need a step from you. **Postgres** is version 18: write out a database in `/state` with `pg_dumpall` before the restart, and read it into a new one after. **Python** is 3.14: make virtual environments again that were made with the system's Python, and install `pip` packages again. The same goes for tools that `uv` installed with it: `uv tool upgrade --all --reinstall`. **The MySQL client** is that of MySQL, and not of MariaDB. **Your own image** must be made again. New: a workspace [updates itself](guide.md#automatic-updates), `roamspace update`, `roamspace doctor`, `roamspace status`, `roamspace screens` with a main screen, and `roamspace connect --ssh`. The screens of agents have a bar with a menu. `/tmp` is on the disk instead of in memory |
| **0.16.0** | [Agents are root in their workspace](guide.md#what-agents-can-change), with `sudo`, and what they change in the system stays. Before, they could only install Debian packages. Read [what that means for your machine](how-it-works.md#root-and-screens) first. New: `--devices` for [the GPU and KVM](guide.md#gpu-and-virtual-machines). A machine with an older version drops that setting. Go, Bun and OpenCode are in the image, and a missing command says how to get it. Browsers use their own sandbox. All of this works after a restart of the workspace. [Your own image](guide.md#your-own-image) must be made again from the new one. `away --install` is gone: use `apt-get install`. |
| **0.15.0** | You can [watch an agent's screen in T3 Code](guide.md#screens-for-agents), and take control there, without a VNC viewer. For that, restart each workspace once |
