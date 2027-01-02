# Guide

| I want to | Go to |
| --- | --- |
| Start | [Set up](#set-up-the-first-machine) · [Your own storage](#your-own-storage) · [Reach a workspace](#reach-a-workspace) · [An example without code](https://github.com/rhernaus/roamspace#try-it-without-code) |
| Find a command | [All commands](commands.md), and where you run them |
| Work faster | [Commands on other machines](#run-commands-on-other-machines) · [Lend](#lend-your-own-machines) · [Rent](#rent-a-machine) |
| Change machines | [Move](#add-a-machine-move-a-workspace) · [Bring projects and threads](#bring-projects-and-threads-along) · [Bring a large project](import.md) |
| Work elsewhere | [Commands where only you can log in](#run-commands-where-only-you-can-log-in) |
| Change a workspace | [Agents](#other-agents-and-accounts) · [Screens](#screens-for-agents) · [What agents can change](#what-agents-can-change) · [GPU](#gpu-and-virtual-machines) · [Automatic updates](#automatic-updates) · [Docker](#docker-in-a-workspace) · [Your own image](#your-own-image) |
| After a breakdown | [What broke?](what-broke.md) A machine or the storage is lost, or a machine is stolen |
| Look after it | [Update](updates.md) · [Check](#check-your-machines) · [Messages](#a-message-on-your-phone) · [Known problems](known-problems.md) · [Make room](#make-room-on-a-machine) · [Delete](#delete) · [Remove roamspace](#remove-roamspace) |

## Set up the first machine

![Three steps: roamspace setup, roamspace create, and roamspace connect.](images/setup.svg)

**You need** Linux x64 with Podman 4.3 or newer and `crun`, `btrfs-progs`, a systemd user session, `libatomic1`, and 15 GB of free disk beside what
your workspaces take. **`roamspace doctor` says what is missing,** with the command for it. The first start builds the workspace image of
about 4.5 GB, which takes several minutes. A machine that only [lends](#run-commands-on-other-machines) needs no btrfs, and can have
Docker instead.

**1 and 2. Set up and create:**

```sh
roamspace setup --disk 100G --login agents.env
```

```sh
roamspace create demo
```

- **`--disk 100G`** makes [the disk with btrfs](#a-disk-with-btrfs) for your workspaces, in a file of that size. Is your home folder on
  btrfs already? Then leave it out.
- **With API keys,** put them in `agents.env`, one per line, such as `ANTHROPIC_API_KEY=…`. All workspaces on this
  machine get them. With a subscription, leave out `--login agents.env`.
- **This machine now keeps the saves of all your workspaces.** So choose one that is always on, and
  [keep a copy](#a-second-copy). Or [use an S3 bucket](#an-s3-bucket-instead).
- **Is this machine on your tailnet,** and do your agents or projects use addresses that only exist there? Then add
  `--dns 100.100.100.100 --dns 1.1.1.1` to `setup`.

**Keep the save key that setup shows.** Nobody can recover it, and you need it if you ever [lose every
machine](what-broke.md#everything-is-lost). You can delete `agents.env` afterwards: roamspace has its own copy in `~/.roamspace`.

**3. [Reach your workspace](#reach-a-workspace).** With a subscription, then sign in there, under **Settings →
Providers**. The sign-in moves along.

## Your own storage

roamspace keeps the saves of all workspaces in one place, which also decides which machine runs what. By default, that is
the first machine that you set up. It runs [versitygw](https://github.com/versity/versitygw), a small S3 server, and keeps
everything in `~/.roamspace/storage`. The saves in it are encrypted.

| | On your machine | [In an S3 bucket](#an-s3-bucket-instead) |
| --- | --- | --- |
| **You need** | Nothing else for one machine. For more, Tailscale on all of them, with [HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates) | An account with a provider, or your own S3 server |
| **While it is off** | Running work goes on. Saves, starts and moves wait | The same |
| **If that machine breaks** | You need [a copy](#a-second-copy), or all saves are gone | The saves are safe |
| **Rented machines** | Only [with an address on the internet](#an-address-on-the-internet) | They work |
| **`roamspace relay`** | Only with that address, or if the other machine is on your tailnet | It works |

How large is it? Look with `du -sh ~/.roamspace/storage`. [Which old saves stay](#delete-old-saves) is your choice.

The first `roamspace machine add` gives the storage an address on your tailnet, with `tailscale serve`. If Tailscale does
not allow that, roamspace shows the command to run.

### A second copy

![Your workspaces were saved in your storage on my-server. All of it was copied each night to nas, and only the workspace demo each hour to usb. When my-server breaks, the copy nas becomes the storage.](images/feature-copy.svg)

A copy can be on another disk, or better on another machine or in a bucket. Run this on the machine that has to make it, and give each copy a name:

```sh
roamspace storage add nas --to /mnt/disk/roamspace          # all, now and then every night at 3:00
roamspace storage add cloud --storage bucket.json           # one more, in an empty S3 bucket
roamspace storage copy cloud --every hour --only demo       # what and when from now on, and make it now
```

| | |
| --- | --- |
| **Where is everything?** | `roamspace storage`, on any machine |
| **When** | `--every hour`, `night` or `never`. With `never`, only when you run `roamspace storage copy nas` |
| **What** | `--only demo --only site`, or `--only all`. Settings and saved logins always go along |
| **End it** | `roamspace storage remove nas`. The files stay |
| **Another machine makes it,** or the bucket has a new key | The same `add` again, with the same name and place |

- **It gets everything from the storage,** wherever that is, and after that only what is new. Work and saves go on meanwhile. Was the machine off? Then it
  makes the copy once it is back.
- **`roamspace status` shows on each machine** until when each copy has the work of each workspace, and why there is no newer one. If one is
  late or fails, your agents tell you too.
- **The disk needs ext4 or btrfs.** Most USB sticks have exFAT or FAT, which cannot keep it.
- **It follows the storage, a week later.** What you delete, or someone else with the key of your bucket, stays in the copy for a week. So use
  another key for a copy in a bucket. After that week, it is gone there too, and so is a workspace that you leave out with `--only`.

You need [the save key](#set-up-the-first-machine) to use the copy, and it is not in it. So keep that somewhere else too.

### Use the second copy

Is the storage lost? Then this makes a copy the storage, on the machine that makes that copy:

```sh
roamspace storage primary nas --lost
```

It first says until when the copy has the work of each workspace, and then asks. What runs goes on with all its work. [All that you have to
do](what-broke.md#the-storage-is-lost).

### Move the storage

![Your workspaces save in my-server, which is the storage. Its copy is nas. After one command, they save in nas, and my-server is the copy. The workspaces go on meanwhile.](images/feature-primary.svg)

First [make a copy](#a-second-copy) at the new place: in a folder on any of your machines, or in a bucket. Then make that the storage, on the same machine:

```sh
roamspace storage add nas --to /mnt/disk/roamspace
roamspace storage primary nas
```

- **Nothing stops.** It asks you, and copies what is new. Then saves, starts and moves wait for a moment, mostly less than some minutes, and your workspaces go on.
- **Your other machines follow by themselves** within some minutes. One that is off does so when it is back. They all need the same version of
  roamspace first, and the command says which ones do not have it.
- **What was the storage becomes a copy,** made each night. So you can go back in the same way. Do you not want it? Then run `roamspace storage remove <name>`
  where it is made, and delete the files. But leave them for your machines that are off: those find the new place there. In a folder, they can do that for a week.
- **A folder stays where it is.** The machine with that disk keeps the storage from then on, so leave it on. Your other machines need
  [Tailscale](#your-own-storage) for that.
- **A session of `roamspace relay`** has to be started again.

### Another storage for one workspace

![Your workspaces demo and site. demo saves in r2, the storage, which also has who runs what, your logins and settings. site saves in nas, another bucket. Each night, demo is copied to nas and site to r2.](images/feature-places.svg)

One workspace can save in another bucket than all others, such as one with more room, or close to the machine that runs it. First [make a copy](#a-second-copy) in that
bucket. Then, on the same machine:

```sh
roamspace storage add nas --storage nas.json --only site    # without --only, it also has a copy of all others
roamspace storage primary nas site                          # site saves in nas from now on. More than one name is fine
```

- **Nothing stops.** It copies the saves first. Did a new save come meanwhile? Then it copies that too.
- **The two keep copies of each other.** When this machine makes the copy `nas`, it also copies the saves of `site` to your storage. `roamspace status` shows until when.
- **All else stays in your storage:** who runs which workspace, logins, settings and images. So that has to answer too before a workspace can start or move.
- **It has to be a bucket,** because each of your machines has to reach it, also when the others are off. They get its key by themselves. All need the same version of roamspace.
- **To go back,** name your storage: `roamspace storage primary r2 site`. `roamspace storage` shows its name.
- **Is that bucket lost?** [Go on with the copy](what-broke.md#the-storage-of-one-workspace-is-lost).

### An address on the internet

Machines that are not on your tailnet can only reach the storage with this, on the machine that keeps it:

```sh
sudo tailscale funnel --bg --https=8443 http://127.0.0.1:7171
```

If your ports are others, `roamspace burst` and `roamspace relay` show the right command. Everyone can then reach the
address, but only your machines have the keys. Your tailnet must
[allow Funnel](https://tailscale.com/docs/features/tailscale-funnel).

### An S3 bucket instead

Choose this at the first `setup`, or [move there](#move-the-storage) later. Use a private bucket, such as one of Cloudflare R2,
and a key that can only reach this bucket. Put them in `bucket.json`:

```json
{
  "endpoint": "https://<account>.r2.cloudflarestorage.com",
  "bucket": "my-workspaces",
  "prefix": "home",
  "region": "auto",
  "accessKeyId": "…",
  "secretAccessKey": "…"
}
```

Is the bucket in R2's EU region? Then the endpoint is `https://<account>.eu.r2.cloudflarestorage.com`. With the other one, R2 refuses the key.

```sh
roamspace setup --storage bucket.json --login agents.env
```

It must support conditional writes, and `setup` checks that. RustFS and SeaweedFS do too, if you host S3 yourself. Garage
does not.

## Reach a workspace

| | T3 Connect | Tailscale |
| --- | --- | --- |
| Works | From anywhere | From your own tailnet, without a T3 account |
| Notifications on your phone | Yes | After [one more step](#hear-on-your-phone-that-an-agent-waits), with a T3 account |
| Run | `roamspace connect demo --for you@example.com` | `roamspace connect demo --tailscale` |
| Then | In T3 Code: **Settings → your account picture → Manage account → T3 Connect**. Check the code and add it | Sign in with the first link, or pass `--auth-key <file>`. Then open the second link, to pair T3 Code. It only shows links in a terminal, so that they do not end up in the chat of an agent |
| Know | Each workspace counts as one machine in your T3 Connect plan | Needs [MagicDNS and HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates). Not with an *ephemeral* key. If its key expires, run the command again |

**From T3 Connect to Tailscale:** run the Tailscale command as well. Then open **Settings → Environments → demo → Add
route** in T3 Code, and paste the second link there. You can keep both. To leave T3 Connect, run `t3 connect logout` in
a T3 Code terminal of the workspace, and deregister it in your T3 account.

**With SSH:** `roamspace connect demo --ssh` lets your tailnet log in with `ssh t3@demo`, as far as the [rules of your
tailnet](https://tailscale.com/kb/1193/tailscale-ssh) allow. Start `tmux` there if work has to go on after you leave.
`--no-ssh` turns it off.

The address belongs to the workspace, and stays the same after a move. One workspace can hold many projects. You only
need another one to keep projects, sign-ins or budgets apart.

### Hear on your phone that an agent waits

T3 Code's app can tell you that an agent has a question, or is done. Is a workspace only on Tailscale? Then run this once in a T3 Code terminal of it:

```sh
t3 connect link --publish-only --headless
workspace-restart
```

1. **Open the link that it shows** within 10 minutes, and approve it with the T3 account that you use in the app.
2. **Wait until T3 Code restarts.** That comes once no agent is busy, and [all else goes on](updates.md#what-restarts). After that, `t3 connect status` says `publish-only` and `provisioned`.
3. **On your phone,** turn on **Settings → Notifications → Device Notifications**. With **Only when a thread needs you**, you hear nothing about work
   that is done.

- **Your devices still reach the workspace only over Tailscale.** This makes no tunnel.
- **T3 gets** the names of the workspace, your projects and your threads, the model, and whether an agent works, waits, failed or is done. A new thread
  is first named after the start of your first message, so T3 gets that too, up to 50 characters. It does not get the rest of your messages, or
  what an agent asks.
- **On an iPhone with Live Activity Updates,** a question shows in the live activity, on the lock screen or at the top of the screen, and not as a
  message of its own.
- **To end it:** `t3 connect logout`.

For a message when a workspace is no longer saved, see [A message on your phone](#a-message-on-your-phone).

### Links to a dev server

![An agent in the workspace demo made a website that runs on port 3000. It sends you a link in the chat, and you open the website on your phone, over your own tailnet.](images/feature-links.svg)

To open a dev server on your phone or another computer, ask the agent for a link. Each workspace on Tailscale has a name
of its own, and all its ports can be reached there, only from your tailnet:

| Link | For |
| --- | --- |
| `http://demo.<your tailnet>.ts.net:3000` | Whatever runs on port 3000. Nothing to set up |
| `https://demo.<your tailnet>.ts.net:8443` | What a browser only allows with HTTPS, such as the camera. The agent runs `tailscale serve --bg --https=8443 3000` |
| `https://demo.<your tailnet>.ts.net` | T3 Code itself. In a workspace, `tailscale serve` refuses to give this address to something else |

- **No name yet?** Then the workspace is not on Tailscale: run the command above.
- **Before `--https=8443`,** the agent looks with `tailscale serve status` if something else has that port. `tailscale serve --https=8443 off` ends it.
- **A link for the whole internet,** with `tailscale funnel`, is only made after your yes.

## Add a machine, move a workspace

```sh
# Once, over SSH
roamspace machine add my-server
roamspace move demo my-server
```

- `my-server` is a host from your SSH config, with its own hostname, that asks for no password. `machine add` shows the
  name to use with `move`. If the machine can only lend, it says what is missing.
- **The new machine can read and change all your workspaces**, because it gets the storage's keys and the save key. With
  `--share-login`, it also gets your agents' API keys.
- **Before anything stops,** `move` asks the new machine whether it can run the workspace: Podman, btrfs, room on the disk, the
  storage, and the same version of roamspace. If something is missing, it says what to do, and the workspace goes on where it is.
- **Was it on that machine before?** Then only what differs from [the old copy there](#make-room-on-a-machine) is downloaded. It first
  compares the two, which can take minutes for a large workspace, and the workspace is off meanwhile.
- **You can type it on any machine that reaches both** with `machine add`. To bring a workspace to the machine where you are, use
  that one's own name. `save`, `restart` and `burst` also run on the machine that has the workspace, if this one reaches it.
- A move is refused while an agent works or waits for your answer, or while [its work in the background](updates.md#restart-while-an-agent-is-busy) runs.
  With `--wait`, it begins as soon as that is over. Running programs stop.
- No SSH between the machines, and an S3 bucket? Set the other one up with
  `roamspace setup --storage bucket.json --save-key <file>`. Then
  run `roamspace release demo` on the first, and `roamspace start demo` on the other.

![Threads, code, agent memory, tools and the address move from machine A to machine B as a whole. Caches, Docker's images and containers, and running programs stay behind.](images/moving.svg)

## Bring projects and threads along

**A project:** first push the work that is only on your old machine. Then, in a T3 Code terminal of the workspace:

```sh
gh auth login      # or glab auth login
git clone https://github.com/me/my-project /state/workspaces/my-project
t3 project add /state/workspaces/my-project
```

Files that Git ignores, such as `.env`, do not come along. Copy those yourself.

**A large project**, with many repositories, worktrees or work that you did not push: [copy the whole folder](import.md).

**A thread:** move it to the workspace with T3 Code's own [Continue on another
machine](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md#continue-a-thread-on-another-machine).
The code and the recent conversation go along. Files that Git ignores and running programs stay behind.

This also works from a Mac. roamspace itself runs on Linux, so your laptop is then only the screen.

**A command from outside:** on the machine that runs the workspace, `roamspace exec demo -- <command>` runs it inside,
with your input and output. If you stop it halfway, the command inside can go on. Over SSH, name the program in full,
because `~/.local/bin` is often not in the `PATH` there:

```bash
tar -c notes | ssh my-server '~/.local/bin/roamspace exec demo -- tar -x -C /state/workspaces'
```

## Saves

![While agents work, roamspace saves a workspace about every five minutes, and when they are done. When machine A breaks, you continue from the last save on machine B. Work after that save stays on machine A.](images/saves.svg)

**When?** When its agents are done, about every five minutes while they work, and every half hour while they do not. So if you worked
yourself, such as in a terminal, up to half an hour of that can be missing. `roamspace save demo` saves it at once.

Work goes on during a save: roamspace takes a snapshot of the workspace's disk, and uploads what changed.

`roamspace status` shows until when the last save of each workspace has your work, and any problem. If the storage cannot be reached, work goes
on and saves resume later. From older saves, you can [get a file back](#get-a-file-or-folder-back), or [take the whole workspace
back](#go-back-to-an-older-save) to one. [Which of them stay](#delete-old-saves) is your choice.

**Every file is saved and moves,** wherever it is in the workspace, also sign-ins. Only `/tmp` is not. Most caches are there, so
downloads and builds can take longer after a restart. For very large files, you can add [a folder that is in no save](#large-files-that-stay-on-one-machine).

**To save it now,** such as after a large copy, run `roamspace save demo`. It waits until a save that has all work is done.

### Get a file or folder back

![While agents work, a workspace is saved about every five minutes. After something goes wrong, an agent brings back one file or all that is gone, or you take the whole workspace back to that save.](images/feature-back.svg)

**Ask an agent in the workspace.** Agents have two commands for this, which never replace what is there now:

| In the workspace | What it does |
| --- | --- |
| `workspace-restore docs` | Puts the folder `docs` back from the newest save that has it. Is it still there? Then the older one comes beside it, as `docs.from-1a2b3c4d` |
| `workspace-restore --list notes.md` | Shows the versions of a file, or saves that can have a folder |
| `workspace-restore --save 1a2b3c4d notes.md` | Gets the version of that save |
| `workspace-restore --before "2026-12-20 15:00" notes.md` | Gets it from the newest save before that time that has it, in the time zone of the workspace. `yesterday` and `"3 hours ago"` work too |
| `workspace-restore --missing` | After something was deleted by accident: lists all that the last save has and the workspace has not. With `--apply`, it puts that back, and nothing else. Add a path for only a part, and `--before "1 hour ago"` if a save was made since the accident |
| `workspace-save` | Makes a save now, such as before something risky. With `--note "before the upgrade"`, it is easy to find |

**Or do it yourself,** on any machine that you added. This also works if the workspace runs elsewhere, or not at all:

```sh
roamspace restore demo workspaces/site/notes.md                 # shows its versions
roamspace restore demo workspaces/site/notes.md --to ~/restored # add --save <id> for an older one
roamspace restore demo workspaces/site/notes.md --to ~/restored --before "2026-12-20 15:00" # in the time zone of this machine
```

`yesterday` is this time yesterday. The output says which save it took.

**Does no agent start anymore?** Then run the first two on the machine that has the workspace. They work as long as it runs, also if
`/usr/local` is gone. If it does not run either, the last two put your projects in a new workspace:

```sh
roamspace exec demo -- workspace-restore --missing         # look at the list
roamspace exec demo -- workspace-restore --missing --apply # put it back
roamspace restore demo workspaces --to ~/restored
tar -c -C ~/restored workspaces | roamspace exec new -- tar -x -C /state
```

It can be any file, such as `/etc/hosts`. For `roamspace restore`, a path without a slash at the start is in `/state`. What came and
went between two saves is in none. A save from before 0.18.0 only has `/state`.

### Go back to an older save

**Is more broken than a few files?** Then take the whole workspace back, on its machine. This also works if it does not start anymore:

```sh
roamspace restore demo                            # shows its saves, with their notes
roamspace start demo --save 1a2b3c4d              # takes all of it back to that one
roamspace start demo --before "2026-12-20 15:00"  # or to the newest save before that time
```

It says what changes, and asks. In a script, add `--yes`. **It first saves how the workspace is now**, and gives the ID of that save. Was it a
mistake? Then the same command with that ID brings all of it back.

| | After going back |
| --- | --- |
| **System, files, databases, volumes of Docker** | As in the save |
| **Threads and messages** | As in the save. Newer ones are only in the save of how it was until now |
| **A turn that ran during the save** | Does not go on by itself. Tell the agent what to do |
| **Containers and images of Docker** | Gone. `docker compose up -d` gets them again |
| **Sign-ins** | As in the save. Agents often have to sign in again, because theirs was renewed since |
| **Devices, and the address** | The address stays. If you paired a device or ran `roamspace connect` after the save, do that again |
| **What agents did elsewhere**, such as pushed commits | Stays |

- **Is an agent busy?** Then it refuses. With `--interrupt`, it goes on, also if an agent waits for your answer.
- **Is the workspace released?** Then it works on any of your machines. If its machine is lost, first [continue it there](what-broke.md#a-machine-is-lost), and then go back.
- **Does something go wrong,** such as a full disk? Then the workspace goes on as it was.
- **Agents cannot do this,** because it stops their workspace. Before something risky, they can run
  `workspace-save --note "before the upgrade"`, which prints the command for you.
- **A save from before 0.20.0** has no volumes of Docker. One from before 0.18.0 only has `/state`, and gets a new system. The save of how
  it was until now has the volumes: `roamspace restore demo /images/volumes/<volume> --save <id> --to <folder>`

### Delete old saves

**A new setup deletes old saves by itself.** Did you set up before 0.20.0? Then all saves stay, until you choose what to keep. This is one
choice, for all your workspaces and on all your machines. A new setup begins with this one:

```sh
roamspace thin --days 2 --daily 30 --monthly 12
```

It keeps all saves of the last 2 days, then the last one of each day for 30 days, and then the last one of each month for
12 months. The newest save of a workspace always stays, and so does the last one from before those 2 days. A save with a note
stays as long as the oldest of the others, here 12 months. If you run it, it first says how many saves
this deletes, and asks.

**roamspace then does it every day,** on the machine that has the workspace. `roamspace thin` shows your choice, and
counts in the storage how many saves still have to go. If deleting fails, `roamspace list` says why, and it is tried again
every hour. `roamspace thin --off` keeps all saves again.

- **New saves wait meanwhile,** mostly for some seconds, and sometimes for minutes.
- **A workspace that you released** loses its old saves too, from a day later. The machine that had it last does that.
- **Each machine needs roamspace 0.18.0 or newer.** One that is off, or lost, deletes nothing.

### Damaged saves

**Once a week, roamspace checks the saves of each workspace,** on the machine that has it, while no agent works. New saves do not wait for
that. It looks if everything is there, and reads a 26th of the data, so all of it in half a year. With 100 GB of saves, that is about 4 GB each week,
and the lists of all files. Does your provider ask money for reading? At $0.09 per GB, those 4 GB cost about $0.35.

**Is something damaged?** Then `roamspace list` says so, and agents tell you. The workspace itself still works, but it may not start on
another machine. So leave it where it is, and make new saves:

1. Do you still need something from an older save? [Get it back](#get-a-file-or-folder-back) first. Most of it mostly still works.
2. On the machine that has the workspace, stop the service. Work goes on: `systemctl --user stop roamspace`
3. Set the damaged saves aside. The message names their folder, such as `saves-1a2b…`. If one of your machines keeps the storage, do this there:

   ```sh
   mv ~/.roamspace/storage/data/*/*/saves-1a2b… ~/damaged-saves
   ```

   In an S3 bucket, rename or delete that folder with the tools of your provider.
4. Start the service again, and make a save. It uploads everything once:

   ```sh
   systemctl --user start roamspace
   roamspace save demo
   ```

About ten minutes after its start, the service checks again as soon as no agent works, and the message goes. You can then delete the damaged saves. Damage often comes from a disk
that is failing, so look at that too.

### A disk with btrfs

Each workspace has a disk of its own, with a system of about 4.5 GB. For that, `~/.roamspace/workspaces` has to be on btrfs. An extra
disk is not needed: roamspace makes one in a file on the disk that you have, once per machine.

```sh
roamspace setup --disk 100G
```

Choose a size that fits all workspaces, and leaves 15 GB free for images. It is taken from your disk at once. This shows its commands,
and asks once before it uses `sudo`. It never formats something that exists already. It also works on a machine that is set up already, or
that you added to another one: all else there stays as it is.

**Does this machine have workspaces already,** from before 0.18.0?

1. Release each: `roamspace release demo`. That saves it. Go on when `roamspace list` shows no problem.
2. Make the disk, and start them again: `roamspace start demo`. Each comes back from its last save, as after a move.
3. Delete `~/.roamspace/workspaces.old` when all works. It still has what no save holds: `/state/cache` of workspaces from before 0.18, in which
   agents can have work (it is in `workspaces.old/<name>/states/*/cache`), files that `roamspace release` could not read, and old copies that `roamspace list` showed. So first look if you
   need any of that.

**What is slower than on other disks:** programs that wait for the disk at each change, such as Postgres. In a test, that took 12 to
14 ms instead of 2. T3 Code itself was as fast as before. With a disk or partition of its own, btrfs should lose less. For that, let
`roamspace setup --disk 100G` show its commands, and answer no. Run `roamspace setup` and then those commands yourself, without `fallocate`,
with your partition instead of the file, `sudo` before `mkfs.btrfs`, and without `loop,`. **`mkfs.btrfs` erases that partition.**

**Do workspaces stop for a minute when agents read a lot?** Then the file may have no direct I/O: reads wait for each other, and all that
writes waits for them. Newer versions turn it on when they make the disk, with a rule in `/etc/udev/rules.d/60-roamspace.rules`. For a disk
from before that, `roamspace doctor` gives the command. Run it once on each machine. Workspaces go on meanwhile.

**After a restart of the machine,** `sudo mount ~/.roamspace/workspaces` helps if `roamspace start` says `permission
denied`. Then btrfs was not mounted. Until it is, workspaces that belong here do not run.

**Is your home folder on btrfs already?** Then you only need two mount options for it: `user_subvol_rm_allowed`, so that roamspace can
delete its snapshots, and `flushoncommit`, so that no save has an empty file in place of one that was just written.

## When a machine is lost

[What broke?](what-broke.md) says what to do: a machine or the storage is lost, or all of it, or a machine is stolen or sold. Do you not use a
machine anymore? [`roamspace machine remove my-server`](what-broke.md#a-machine-is-stolen-or-sold) takes its access to your saves away.

## Run commands on other machines

Agents put `away` in front of heavy commands. You can do the same in a T3 Code terminal of the workspace.

| Command | What it does |
| --- | --- |
| `away pnpm test` | Runs on the machine of yours that this project used last. If the workspace uses none, it runs at home |
| `away --on my-server pnpm test` | Runs there, and gets that machine first if needed. Several can run at the same time |
| `away --on rented-large pnpm test` | Runs on a rented machine. Commands only go there by name |
| `away --status` | Shows CPU, load over 1, 5 and 15 minutes, and memory of all machines, which are free, and what is left to rent for |
| `away --back dist pnpm build` | Also brings back what changed in `dist` |
| `away --send data python train.py` | Also sends `data`, which Git ignores |
| `away --env NPM_TOKEN pnpm publish` | Gives the command this variable from home. Nobody sees its value in a list of processes or a log |
| `away 'pnpm build && pnpm test'` | Use quotes for more than one command |
| `away --detach pnpm build` | Shows an ID, and goes on when whoever started it stops waiting. For commands that take longer than an agent's own time limit |
| `away --wait 3f9a1c2e` | Waits for that command, and gives all its output and its exit code. `--status` shows these commands too |
| `away --stop 3f9a1c2e` | Stops that command, and leaves the machine |

Agents can use several machines at the same time, and several workspaces can use the same machine:

![Two workspaces on your machine. Agents in demo run a part of the tests on my-server, a part on old-pc and a build on a rented machine, all at the same time. Agents in site use my-server too. Each workspace has its own container there.](images/machines.svg)

**The last line of `away` says what came of it**, and whether to run it again. Only a command that ran at home and worked has
no such line. The exit code alone does not say it:

| Exit code | What the last line says |
| --- | --- |
| 0 | It worked |
| 75 | Nothing ran, or nobody knows how far it got, or it worked and not all files came back as asked. With `--wait`, also: it still runs |
| Any, also 75 | The command itself ended with it |

### A long command in the background

![An agent starts the tests on my-server in the background. They go on there for 40 minutes, also after the agent's turn is over. Later, the agent gets all the output.](images/feature-detach.svg)

An agent has a time limit for its own commands. `away --detach` starts one that goes on without it, and shows its ID.
`away --wait <id>` gives all output and the exit code. While it runs, the workspace does not move, and does not restart
unless you [interrupt it](updates.md#restart-while-an-agent-is-busy).

### What happens with one command

![Six steps: away makes a Git commit of your files as they are now, sends only what is not there yet over SSH, sets a new copy up once, runs the command, streams its output back, and brings back the files that you named.](images/command.svg)

- **A pipe fails if one of its programs fails,** there and at home. So `away 'pnpm test | tail -20'` fails when the tests fail.
  With `| head`, the exit code can be 141: `head` had enough, and the program before it was cut off. The last line says that.
- **With a filter behind `away`,** such as `away pnpm test 2>&1 | tail -20`, nothing is lost if the command fails on another
  machine: the last line names a file at home with all its output. It stays for a day.

### What goes along

![Tracked files, new files and the Git history go along by themselves. What Git ignores, and new files with names such as .env, go only if you name them with --send. Nothing outside the project goes. The output comes back, and files that you name with --back.](images/files.svg)

- **The first command** in a project sends its whole Git history. After that, only changes go.
- **The machine gets the same software:** what was installed in the workspace with `apt-get` and `mise use -g`, before the
  first command there. A copy also gets the tools that the project asks for, in files such as `rust-toolchain.toml` and `.nvmrc`.
- **`away` names what it could not install,** such as a package that Ubuntu does not have. What npm, pip or uv installed in the
  system does not go along. A workspace that was made with an older version has more software than other machines: `away` names
  that when a command fails.
- **A new copy sets itself up, once.** It runs the Setup action from
  [`t3.json`](https://github.com/pingdotgg/t3code/blob/main/docs/user/t3-json.md) (`runOnWorktreeCreate`). If there is
  none, `away` says so once: then run the install with `away`. Do that again when packages change.
- **Each machine has its own copy**, with what was installed there. So a project stays on one machine, unless `--on`
  says otherwise.
- **Every command starts with your files as they are at home.** Commands in one project can wait for each other if
  files or the branch changed in between, or with `--back` or `--send`.
- **A file that also changed at home stays as it is**, and nothing at home is ever removed. With `--back`, the one of
  the command comes beside it, such as `report.pdf.from-my-server`. That is a new file of the project, so it also goes
  along with the next command until you remove it. Files that can start programs or hold secrets do not come beside
  another one.
- **Variables do not go along**, unless you name them with `--env`.
- **When a machine ends, its copies are deleted**, with everything that you did not get with `--back`.
- **`away` looks at names, not at contents.** It keeps new files such as `.env` or `*.pem` at home. A password in any
  other file goes along, and so does what was committed once.
- **A folder without Git** in `/state/workspaces` works too, with what you name: `away --send . python train.py`.
- **For files from outside the project**, copy them to a folder in it that Git ignores, and `--send` that.

**It cannot do:** Git submodules, files that a Git filter changes, such as with Git LFS, programs that ask for input,
and Docker over there. Threads without full access cannot use it either.

### Lend your own machines

[Add the machine](#add-a-machine-move-a-workspace) first, if you did not yet. Then run this on it:

```sh
roamspace machine lend
roamspace machine lend --off   # to stop, also during a command
```

Agents in all your workspaces can then use it, for free. If a workspace has no extra machine and its own one is
overloaded, `away` gets the best free one by itself, for the next commands. It never rents by itself, and never uses a
rented machine by itself.

| | |
| --- | --- |
| **Your own work goes first** | Your programs keep about half of the CPUs or more. If you do nothing there, the containers get all |
| **Memory** | A container gets at most half, and at most what is free when it starts. Together, they can want more than there is. If it runs out, the system normally ends programs in the containers first, and `away` says that the command was killed |
| **Not lent** | While it is overloaded, has less than 3 GB of free memory, or less than 20 GB of free disk |
| **It ends** | For agents: after 12 hours. Until then it stays ready, also if nothing runs there. They can end it earlier with `away --stop my-server`, and then `away` gets none by itself for 12 hours. For your own `burst`: [as if rented](#rent-a-machine). For both, also if less than 5 GB of disk is free |
| **They must reach each other** | Through Tailscale, or an address that you name with `--address` |

All machines need the same roamspace version. `roamspace status` shows who uses a machine. Lending costs about 300,000
small reads and 45,000 small writes in your bucket each month, if you use one.

### Rent a machine

This needs a key of a cloud provider. Is [your storage](#your-own-storage) on your own machine, and not in a bucket? Then it also needs
[an address on the internet](#an-address-on-the-internet), because a rented machine reports there. The key stays on this machine, so run this on
each one that may rent:

```sh
roamspace cloud add boat --key boat.key
roamspace cloud add hetzner --key hetzner.key --region fsn1   # or another one
```

| Provider | What is in the key file | `--region` | Who can rent |
| --- | --- | --- | --- |
| [Boat](https://boat.dev): `boat` | A key with the preset `ci` | None | You and agents |
| AWS: `aws` | [An access key](#a-key-for-aws) | Such as `eu-central-1` | You and agents |
| Google Cloud: `google` | [The JSON key of a service account](#a-key-for-google-cloud) | A zone, such as `europe-west4-a` | You and agents |
| Hetzner: `hetzner` | An API token of a project, with **Read & Write** | Such as `fsn1` | Only you |
| DigitalOcean: `digitalocean` | A token with the scopes `droplet:create` and `droplet:delete`, and what DigitalOcean adds to those | Such as `fra1` | Only you |

**Why only you?** Hetzner and DigitalOcean do not end a machine by themselves: your machine at home deletes it. If that
one is off, the rented one costs money until it is back. An agent's budget would then be no limit.

**You can rent one for a workspace:**

```sh
roamspace burst demo                          # shows the machines it has and can get, with prices
roamspace burst demo --size large --hours 2   # or --on my-server instead of --size, for one of your own
roamspace burst demo --stop                   # or --stop --on rented-large
```

Then tell your agent to use it, such as "run the tests on rented-large". It runs `away --on rented-large pnpm test`. Agents
also see it in `away --status`, and when a command runs at home while it is there.

**Agents can rent only within a budget:**

```sh
roamspace cloud budget boat --month 5 --sizes small,default --hours 2 --for demo
roamspace cloud budget aws --month 5 --sizes c7i-flex.large,c7i.xlarge --for demo   # a second provider, if you want
roamspace cloud budget --total 8 --for demo   # at most, for all providers together. To end that: --total none
```

Agents see sizes and prices with `away --rent`, rent with `away --rent default`, and use it with
`away --on rented-default <command>`. Asking again for the same size gives the same machine, unless they add `--another`.
[How that works](how-it-works.md#how-an-agent-gets-one)

| | You, with `burst` | Agents, with `--rent` |
| --- | --- | --- |
| Ends after this time without a command | 30 minutes, or `--idle` | 15 minutes |
| Ends at the latest after | 4 hours, or `--hours` | 1 hour, or `--hours` within the budget |
| Counts for the budget | No | Yes: the price of all hours is set aside first |
| Spending limit | None | The budget per calendar month, and ten machines a day at each provider |

- **If it goes over the budget or the maximum,** the agent asks you with a card in the chat, such as **Approve $0.41 for
  c7i.xlarge at aws, 2 h (K7QF)**. That is for this one machine. If you see no card, type `approve $0.41 K7QF`. A size or number
  of hours that you did not allow needs another budget. Did your agent delegate the work to another thread? Then you can
  answer in both. [How that works](how-it-works.md#how-an-agent-gets-one)
- **`--for demo,site`** gives each workspace this budget for itself. `roamspace cloud budget` shows all budgets, what
  agents rented and what it cost. Months are in UTC, and a rental that goes past the end of one counts in full in both.
- **To stop it,** use `roamspace cloud budget --off`, or name a provider, or add `--for demo` for one workspace. What
  agents rented is then deleted, also during a command.
- **The provider sees the projects that go there**, with their Git history. A project only goes there if a command names
  the rented machine, with `--on`. But agents can do that without asking you. So keep a project that must stay on your
  machines in a workspace for which nobody rents.
- **The budget is no limit on your bill.** It counts the price per hour of what agents rent, not taxes, the plan, or
  your own `burst`. At AWS and Google, data that leaves the machine can cost extra. Check the provider's dashboard
  now and then. Agents only rent at Boat while it cannot charge for extra starts. Boat's own tool turns that off:
  `boat billing extra-starts fail`.
- **If the machine at home is off,** Boat and Google still delete a rented one when its hours are over. At AWS, it
  shuts itself down, and AWS then deletes it, unless it never got as far as setting its timer. At Hetzner and
  DigitalOcean, it stays until your machine is back.
- **Did you add more providers?** Then name one for `burst`: `roamspace burst demo --cloud hetzner --size cpx32`. Agents only
  name the size, because each provider has its own.
- **To use another key or region,** run `roamspace cloud add` again. While something is rented there, the new key has to
  be of the same project or account, or nothing would end that machine.

#### A key for AWS

Make a user under **IAM** with this policy, and an access key for it:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": [
      "ec2:RunInstances", "ec2:CreateTags", "ec2:DescribeInstances", "ec2:TerminateInstances",
      "ec2:DescribeSecurityGroups", "ec2:CreateSecurityGroup", "ec2:AuthorizeSecurityGroupIngress",
      "ssm:GetParameters", "pricing:GetProducts"
    ],
    "Resource": "*"
  }]
}
```

The key file has two lines:

```ini
aws_access_key_id = AKIA...
aws_secret_access_key = ...
```

The region needs its default VPC. The first rental makes a security group `roamspace` there, which lets in SSH from
everywhere. If you make it stricter, it stays like that, but your machine at home still has to get in.

**A new account** can have limits. The free plan only allows the size `c7i-flex.large`. Others need a paid plan, and maybe
a higher limit for **Running On-Demand Standard instances** under **Service Quotas**.

#### A key for Google Cloud

1. Make a project only for this, because machines in one project can reach each other. Link a billing account, and turn on the **Compute Engine API** and the **Cloud Billing API** in the project. It needs its `default` network.
2. Make a service account with the roles **Compute Instance Admin (v1)** and **Compute Security Admin**.
3. Make a JSON key for it. That file is the key file. Some organizations do not allow such keys. Then an administrator
   has to allow them for this project.

The first rental makes a firewall rule `roamspace-ssh`, which lets in SSH from everywhere, but only to rented machines.
If you make it stricter, it stays like that. Google's own rule `default-allow-ssh` may then still let everyone in.

## Run commands where only you can log in

For a machine that your workspace cannot reach, such as a server behind a jump host. Agents ask for commands, and up
to 4 run at the same time. A second AI compares each with what you asked in the chat.

![Seven steps: the agent asks roamspace for one command. roamspace uploads it to your storage, with what a second AI says about it. The relay program, which you started on the other machine, fetches it. It runs if you asked for it, or if you allow it. The relay program sends the output, by itself or if you say so. roamspace reads the answer, and tells the agent.](images/relay.svg)

Is the network not yours? Then first [show whoever manages it](#for-whoever-manages-that-network) what runs there. What you send goes to your
storage and to the provider of your agent.

1. **Start** on the machine that runs the workspace, in your own words, without accents:

   ```sh
   roamspace relay demo "Find out why the disk is full. Change nothing yet."
   ```

2. **Paste** the line that this shows on the other machine. It gets a program of 1.3 MB from your storage, checks it, and starts it. Then **type**
   the code, such as `ABCDE-FGHJK`. It works once, within 30 minutes. The first machine then says that you are connected.

3. **Choose** the permissions there, with Up, Down and Enter. The names are those of T3 Code:

   | Permissions | What the relay does |
   | --- | --- |
   | **Supervised** | Asks before each command, and before its output is sent |
   | **Auto** | Runs what you asked for. Sends its output if no secret is seen in it. Asks otherwise |
   | **Full access** | Runs every command and sends its output, without asking |

   Shift+Tab goes to the next one, at any time. The new permissions count once you have not pressed it for 1.5 seconds. `p` shows this list again
   while it waits.

4. **Tell** an agent in `demo` what you want done there. It knows `away --relay`.

While it waits or runs something, you see one line for each command, with a timer if it runs, and the chosen one below it. A `!` is at output that can hold a
secret, and a red or yellow number is a command with a high or medium risk:

```text
box01  ● runs #4 0:05                                                Auto, until 19:33
You asked  Find out why the disk is full. Change nothing yet.
  ✓ #1   11:40   0 s   see which disk is full
  ✗ #2   11:41   2 s   look for large logs                                    exit 1
-- since you last pressed a key, 11:41 --
  ✓ #3   11:52   1 s   read the settings of the shop                        ! 1 line
> ● #4   11:53         count the old logs                                  runs 0:05
```

**What you did not ask for needs your approval**, unless you gave Full access. The other machine then beeps, and shows this:

```text
  box01   #8 needs you  0:24                                          until 19:33

  ╭─ #8  Agent request ─────────────────────────────────────────────────── 11:58 ─╮
  │ free up space                                                                 │
  ╰───────────────────────────────────────────────────────────────────────────────╯
  ╭─ Risk / classification: HIGH ─────────────────────────────────────────────────╮
  │ This is not what you asked for. This empties the log.                         │
  ╰───────────────────────────────────────────────────────────────────────────────╯
  ╭─ Command, 1 line ─────────────────────────────────────────────────────────────╮
  │     1  truncate -s 0 /var/log/shop/debug.log                                  │
  ╰─────────────────────────────────────────────────────────── you saw all of it ─╯

  ╭─ Do you want to run this? ────────────────────────────────────────────────────╮
  │ This needs your approval, because it may not be what you asked for.           │
  │                                                                               │
  │ yes    Run it, and then I look at the output                                  │
  │ n      Refuse it. Write why behind it, and the agent hears that               │
  │                                                                               │
  │ > n first make a copy                                                         │
  ╰───────────────────────────────────────────────────────────────────────────────╯
  ● Auto (shift+tab changes the permissions)
```

In a window of less than 34 rows or 80 columns, there are no boxes, so that a script has more room.

**You get one question at a time.** The bar at the top says how many more wait, and what runs in the meantime.

You do not have to watch it. If a question there is open for 20 seconds, the agent tells you in the chat, also when it
is about output.

| Type, and press Enter | What it does |
| --- | --- |
| `y`, or `yes` if the risk is high or unknown, or if it waited for more than 15 minutes | Runs it, and shows you the output. Only once you have seen all of the command |
| `s`, at a command | Runs it, and sends the output before you look |
| `s`, at the output | Sends it. Look for passwords and personal data first |
| `h`, `h password`, `h !` or `h 81-100` | Hides the chosen line or shows it again, or hides each line with that text, with a `!`, or with those numbers. `u` undoes it |
| `x`, or `x only the last 20 lines please` | Keeps the output. The agent only hears the exit code, and why |
| `n`, or `n first make a copy` | Refuses it. The agent hears why |
| `/disk` | Searches in what is there. In the list, it searches all commands and their output |
| `q`, while it waits, or at the question about a command | Ends the session, if nothing else runs or has output for you |

| Press | What it does |
| --- | --- |
| Space | Shows the next page. Only Enter does that too, and it never runs or sends anything |
| Up, Down, Page Up, Page Down, Home and End | Choose a line, or look around |
| Tab, at output | Goes to the next line with a `!`. The first one on the screen is already chosen |
| Enter, in the list | Opens a command, with all its output. Left and Right go to the one before and after it |
| Esc | Goes back. At a question, you can look at the list first, and go back to the question |
| Shift+Tab | Goes to the next permissions, for the next commands. A question that is there stays |
| `p`, in the list while it waits | Shows all permissions |
| Ctrl-C, while a command runs | Ends it. Do more run? Then it ends the one that you chose in the list. From then on, the permissions are Supervised |
| `?` | Shows all keys |

`roamspace relay demo` shows what was asked, what the second AI said, and what you decided.

- **What you asked for** is what you wrote until then in the thread, or in the one that delegated the work to it, and
  what you gave to `roamspace relay`. The last words count most. "Yes" agrees to what the agent proposed right before
  it, once, and to no more. Your answer on a question card counts too, and the question on it counts as the agent's
  words.
- **A command that you asked for also runs by itself if its risk is high.** Is that not what you want? Choose **Supervised**.
- **With Full access, nobody looks before a command runs.** An agent that makes a mistake, or that a text misled, can do all that your account can do there, and
  what it prints goes to the agent. The second AI still says what it thinks of each command, but stops none.
- **The second AI can be wrong**, and it never sees output. It is Claude Code or Codex in the workspace, with your sign-in.
  Without a sign-in for one of them, everything needs your approval, except with Full access.
- **You choose its model in T3 Code,** in the settings of the workspace: it is the model for text generation, which also writes titles and commit
  messages. Did you choose none, or one of another provider? Or does it give no answer? Then it is Claude Sonnet, and without Claude Code the model that Codex
  takes by itself.
- **With Auto, output with a `!` waits for you.** That mark is a guess: it misses some secrets, and those go to the agent. With Full access, all output goes.
- **All threads of the workspace share it**, for up to 4 commands at a time. A fifth waits for its turn, and each
  thread only gets the answers to its own commands. They do share your account there, with its files and settings. So two threads can
  change the same thing at the same moment, as in two terminals.
- **A command has no terminal**, so `sudo` works only without a password. It ends after 120 seconds. For more, first run
  `export RELAY_LIMIT=600` there. Of more than 50,000 bytes of output, only the first 20,000 and the last 30,000 are kept.
- **Behind a web proxy**, first run `export https_proxy=http://proxy:3128` there. The
  line gets the program from your storage, so that machine needs to reach nothing else.
- **"Permission denied"** after you paste the line means that programs may not start in that folder. Go to another one, and paste it again.
- **If your connection breaks**, your login on the jump host can go on, and so do the session and the command. Look there
  first. Is `tmux` on the other machine? Start it before you paste the line. Then you can always come back, with `tmux attach`.
- **The session ends** after 8 hours, when you start another one, and when the workspace stops, starts again or moves.
- **The other machine** needs HTTPS to your [storage](#your-own-storage), an x64 processor, bash and curl. It is tested on Rocky Linux 8 and
  Debian 12. It keeps a log in `~/relay.log`, or where `RELAY_LOG` says: every command, why it ran, and who allowed it.
  The output is not in it.

[How it keeps that safe](how-it-works.md#commands-where-only-you-can-log-in)

### For whoever manages that network

- **What it is:** one program, `roamspace-relay`, that a user starts in a terminal. It installs nothing, needs no root, and ends with the terminal.
- **What it does:** it reads commands from one HTTPS address, which it shows first, and writes the answers there, with the `curl` of that machine.
  The commands run with `bash`, with the rights of that user. Its log has each command, and who allowed it.
- **Its source** is in [`relay/`](https://github.com/rhernaus/roamspace/tree/main/relay): about 2,900 lines of Go, and one module of the Go project itself for the terminal.
- **To check it,** build it from the source of the same version, with [Go](https://go.dev/doc/install). The checksum has to be the one in the line that the user pastes:

  ```sh
  git clone --branch v<version> https://github.com/rhernaus/roamspace && cd roamspace/relay
  CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags="-s -w" -o roamspace-relay . && sha256sum roamspace-relay
  ```

## Other agents and accounts

Claude Code, Codex and OpenCode are in the image. A workspace gets its own copy, which T3 Code can update. For OpenCode, that is at the first start after you used it. Enable
OpenCode and T3 Code's other providers under **Settings → Providers**, and [install
them](https://github.com/pingdotgg/t3code/blob/main/docs/user/install.md#providers) in a T3 Code terminal if T3 Code
does not do that itself. roamspace's own tests only start threads with Claude Code.

**All sign-ins are in the saves, and move along,** also those of `gh` and `glab`. If you continue from an older save, an
agent can ask you to sign in again, because its sign-in was renewed since.

Agents install languages and tools with [mise](https://mise.jdx.dev), `uv`, `npm` and `apt-get`. Those move along. A
[short note](https://github.com/rhernaus/roamspace/blob/main/image/agents.md) tells them how a workspace works, and `/opt/roamspace/docs` has
these docs, for the version that they work in. Your own rules for Claude Code go in `/state/claude/CLAUDE.md`. For Codex,
put them below the note in `/state/codex/AGENTS.md`: each start brings the current note, and leaves the rest of the file as it is. For OpenCode, they go in `~/.config/opencode/AGENTS.md`. OpenCode gets the note, news about the workspace and the tools for a screen from a plugin.
To turn that off, put `"plugins": ["-roamspace"]` in `~/.config/opencode/opencode.json`.

**Very large projects**, and several dev servers at once, can need more file watchers on each machine:

```sh
printf 'fs.inotify.max_user_watches=524288\nfs.inotify.max_user_instances=1024\n' | sudo tee /etc/sysctl.d/60-watches.conf && sudo sysctl --system
```

## Screens for agents

![Two agents in the workspace demo each use a screen of their own. You watch the second screen in T3 Code, and can take control.](images/feature-screens.svg)

Claude Code, Codex and OpenCode have tools to look at a screen, click and type. Each session gets a screen of its own at its
first use, with a browser.

**When the agent stops, its screen stays** for up to 30 minutes, with all programs on it. So you can take your time to sign in,
and the agent goes on there when you tell it to. While you use the screen, it stays longer. At most three screens wait like this:
with a fourth, the oldest one goes.

**The browser stays signed in,** for all agents of the workspace, and also after a move. T3 Code's own browser has other sign-ins, so sign in on
an agent's screen. While one agent uses it, a second
one gets a copy, with the sign-ins of that moment. What you sign in to in a copy is gone with that screen, and the
page says so above the screen. A screen that waits gives the browser up if another agent needs it, but not in the five minutes after
your last click or key there.

**Ask for it in your own words:**

- "Open this site on your screen. I'll sign in, then you continue."
- "Sign in to this site. Ask me for the password and the code." You fill in a card in the chat, also on your phone, and the agent has it typed.
  Or [save the login](#let-agents-sign-in-for-you), and nobody has to ask.
- "Start the app on your screen, and click through the new flow while I watch."
- "Install LibreOffice, and check how this document looks." It can [install what it needs](#what-agents-can-change).

**To watch:** the agent opens its screen in T3 Code's preview, beside the chat. If it does not, ask: "Show me your screen."

**To take control:** press **Take control** above it, as for any page in the preview, and use the screen. The agent waits.
The bar at the bottom shows all windows, and has a menu with a browser and a terminal. Give control back when you are done. If the agent stopped meanwhile, tell it to go on.

**On a phone or a tablet,** a bar below the screen opens the keyboard, and has a right click and the keys that a phone does not
have. **Zoom** makes text large enough to read. Swipe to move over the screen, and to scroll at its edge. In the browser of
the phone itself, you can also pinch to zoom, hold for a right click, and hold and move to drag.

**To copy from the screen:** copy there as usual, or select text in a terminal. Then press the message that appears, and you have
it on your own device. In T3 Code, press Ctrl+C once more instead. That needs a real keyboard, so on a phone, open the address in its browser.

**To watch several agents:** `roamspace screens demo` shows the address of the main screen, a page with all screens of the
workspace, live. Each has the name of its thread, and new ones appear by themselves. Press one to open it. The command also shows the address of each screen.

| | |
| --- | --- |
| **Outside T3 Code** | Ask the agent for the address of its screen. It opens in any browser on your tailnet. This needs a workspace [on Tailscale](#reach-a-workspace). There is also one for a VNC viewer, where you and the agent share one mouse |
| **Who can see it** | Whoever has its address, which has a password in it. It is only for that screen, but that of the main screen opens all. Agents in one workspace are not shielded from each other |
| **Memory** | About 100 MB for each screen, and what runs on it, up to 6 GB. Also for one that waits for its agent |
| **With [`--devices`](#gpu-and-virtual-machines)** | They draw with the GPU of AMD and Intel. With NVIDIA, headless browsers, Vulkan and CUDA use it, but the processor draws OpenGL in windows |
| **Your own background** | Save it as `~/.config/roamspace/wallpaper.png` in the workspace |
| **A workspace from before 0.15.0** | Restart it once: `roamspace restart demo` |
| **You do not want the tools** | For Claude Code: `claude mcp remove --scope user screen`. For Codex, `enabled = false` below `[mcp_servers.screen]` in `/state/codex/config.toml`. For OpenCode, `"mcp": { "servers": { "screen": { "type": "local", "command": [], "disabled": true } } }` in `~/.config/opencode/opencode.json` |

## Let agents sign in for you

Save a login once, and agents sign in to that website by themselves, also at night. They never see the password.

![You save a login once. An agent in the workspace demo asks roamspace to sign in. roamspace fills the login in, in the browser on the agent's screen, and only on the right website. The agent does not see the password.](images/feature-sign-in.svg)

**In the chat,** also on your phone. Say "Save my login for shop.example", and fill in the card: user name, password, and the secret for codes if
the site uses an app for those. That is the text beside the QR code, and not a code of six digits. The login is then for this workspace.

**Or in a terminal,** on any of your machines. It asks for the same:

```sh
roamspace secret add shop --site shop.example --for demo
```

From then on, an agent that finds the page to sign in runs `workspace-sign-in`. Does the next page want a code? roamspace makes that too.
[All steps, and where the login is kept](how-it-works.md#logins-and-keys-for-agents)

| | |
| --- | --- |
| **Approve each sign-in** | Add `--ask`, or tell the agent when you save it. You then get a card each time, such as for a site with money |
| **See and change** | `roamspace secret list` shows all, without passwords. `roamspace secret change shop` asks for a new password, and `--for demo,site` or `--no-ask` change only that. An agent can also save a new password that you give it. If another workspace uses that login too, you approve it on a card |
| **End it** | `roamspace secret remove shop`. Agents that are signed in stay so, until you sign out all devices at the website |
| **A third field** | For AWS, add `--account` with the ID or alias of the account |
| **You still do it yourself** | Codes by SMS, a tap on your phone and "I am not a robot". Do it once on the agent's screen, and the browser [stays signed in](#screens-for-agents) |
| **Google, and your main mail** | Do not save those: with your mail, someone can reset all other passwords. Sign in once on the screen |

**Does the website have passkeys? Then that is better than a password.** Ask an agent that is signed in there: "Add a passkey for yourself." You approve it on
a card, and the website then has a passkey for agents beside your own. They sign in with it, on most websites without a password or a code. Some, such as AWS, want it after the
password, in place of the code. Its key
stays on your machines, so nobody in the workspace can take it. To end it, delete that passkey at the website, and run `roamspace secret change shop --no-passkey`. The
passkeys on your own phone and computer cannot be used: those do not leave there.

**What it keeps from agents:** the password is in no chat, and agents do not see it. Another website cannot get the login. The secret for codes stays on
your machine, which only gives each code. If you use a card, what you typed is in files in the workspace until the login is saved, some seconds later. But agents are root there, so one that sets out to steal a password can, at the moment that it is filled in. And once signed in, all
agents of the workspace can use that account. An account with few rights is the best protection.

## Give agents a key for one command

For an API key, a token or a small file that commands need, such as `stripe`, `git push` or a test.

![An agent in the workspace demo runs a command. roamspace gives the key to that one command. What it prints goes back to the agent, with the key hidden. The key is in none of the files of your project.](images/feature-key.svg)

Save it once, in the chat with "Save my key for Stripe", or in a terminal on any of your machines:

```sh
roamspace secret add stripe --env STRIPE_API_KEY --for demo
roamspace secret add cloud --env GOOGLE_APPLICATION_CREDENTIALS --file key.json --for demo
```

An agent then gives it to one command at a time:

```sh
workspace-secret stripe -- stripe customers list
```

- **A bad package that searches your files does not find it.** It is also in no save and no chat.
- **To replace it,** `roamspace secret change stripe`, or `roamspace secret change cloud --file key.json` for a file. That is once, for all workspaces that have it. If an agent does it for
  you, and another workspace uses it too, you approve that on a card.
- **It does not stop an agent that was misled:** a command can send the key somewhere else. So make a key that can do little, such as a restricted key of
  Stripe, or a token for one repository.
- **`gh`, `glab`, `aws` and `gcloud`** can also sign in by themselves, on the screen of the agent. For AWS and Google Cloud, that is better: those
  sign-ins end by themselves.

## What agents can change

Agents have a workspace for themselves. They are root in it, with `sudo` and without a password. They install
packages, change files in `/etc` and start services, as on a computer of their own. They are not root on your machine.

| | After a restart or a move |
| --- | --- |
| **Every file**, wherever it is: packages, settings, databases, users | As it was |
| **`/tmp`**, with most caches | Empty |
| **`/state/local`**, if you [turned it on](#large-files-that-stay-on-one-machine) | As it was after a restart. It does not move along |
| **An agent's own services**, with `systemctl --user enable` | Run again |
| **`/state/startup.sh`**, for all else | Runs as root at each start |
| **Other running programs** | Gone. An agent hears that when you go on with its thread |
| **Long jobs** with `systemd-run --user` or `away --detach` | Gone too, but what they printed is in `/state/logs` |

- **The image has only the basics.** Agents install what your project needs, such as Go, `cmake` or Postgres, and it stays. A
  command that is not there says how to get it.
- **It has a system of its own,** which gets [security fixes by itself](#automatic-updates). A new roamspace version brings new versions of roamspace's own
  programs and T3 Code, and changes nothing else in it.
- **Agents do not stop each other by mistake.** All of them are the same user, so `pkill node` would also end the programs of other agents. In a workspace, `pkill` and
  `killall` only stop what the same thread started, and what belongs to no thread, to no service and not to T3 Code or roamspace. They say what they left alone. In a terminal of your own, add `--all` for all that fits. `kill` with a number works as always.
- **Did an agent break the system?** Then [take the workspace back](#go-back-to-an-older-save) to a save of before that, or only [get some
  files back](#get-a-file-or-folder-back).
- **Other machines get the packages too,** when [a command goes there](#what-goes-along), but not other changes.

## Docker in a workspace

![The workspace demo moves from machine A to machine B, and the volume with its database moves along. Images and containers stay behind, and docker compose up makes them again.](images/feature-docker.svg)

Agents can use `docker` and `docker compose`. Each workspace has a [rootless
Docker](https://docs.docker.com/engine/security/rootless/) of its own, in a second container, and cannot reach the one
of your machine. Published ports are on the workspace's `localhost`. Mount only folders in `/state`.

| | In saves, and after a move |
| --- | --- |
| **Volumes with a name** | Yes, with their labels, users and rights. A database continues as after a loss of power |
| **Volumes without a name** | Yes, but a new container does not use them. So give each volume with data a name, as `db:` in a Compose file |
| **Images and containers** | No. `docker compose up` gets and makes them again, with the same named volumes |

- **After a move, no container uses the volumes without a name**, and `docker volume prune` then deletes them. First look with
  `docker volume ls` if you need one. Before a move, it deletes what containers no longer use, which makes saves smaller.
- **A volume as it was before:** `roamspace restore demo /images/volumes/<volume> --to <folder>`. An agent can do that with
  `workspace-restore /images/volumes/<volume>`. That puts the files in the workspace, and not in Docker.
- **"Permission denied" in a mounted folder?** In a container, your files belong to root. So run it as root, without `--user` or with
  `--user 0:0`, or `user: "0:0"` in a Compose file. What it writes there is yours.
- **T3 Code does not wait for it.** Docker is ready a few seconds after a start, and `docker` waits for that.
- **`docker run --privileged` does not work**, because that would need more rights on your machine. `--cap-add` does.
- **It costs** about 120 MB of memory for each workspace, and 400 MB of disk once per machine.

**To turn it off:** `roamspace start demo --no-docker`, which restarts it. That moves along. The volumes stay, for when you turn it on
again with `--docker`. The second container is [less locked down](how-it-works.md#security) than the workspace.

**Does a machine miss something for it?** Then a workspace starts there without Docker, and says what to do. So does
`roamspace list`. When you did that, Docker starts by itself within five minutes:

| It needs | What to do |
| --- | --- |
| **`crun`** | `sudo apt-get install crun` |
| **`/dev/net/tun`** | `sudo modprobe tun`, and for after a restart `echo tun \| sudo tee /etc/modules-load.d/tun.conf` |
| **User namespaces** without rights | Look if `sysctl kernel.unprivileged_userns_clone user.max_user_namespaces` shows a 0, and set that higher |

## Large files that stay on one machine

For video, renders or data that are too large for your saves. Give the workspace a folder of the machine:

```sh
roamspace start demo --local ~/demo-local     # it restarts. With --no-local, it is off again
```

Agents then have it at `/state/local`. `create` has the same option.

| | `/state/local` |
| --- | --- |
| **After a restart or an update** | As it was |
| **In saves** | No. Is the disk of this machine lost? Then these files are too |
| **After a move** | It stays behind. The other machine has a folder of its own there, which is empty the first time. Back on this machine, the files are there again |
| **Room** | Only on the disk of that folder, which can be another one than that of the workspaces, and needs no btrfs |
| **With `roamspace delete`** | It asks about this folder apart. With `--yes`, the folder stays |

- **Put there only what you can lose or make again.** Code and notes go in `/state/workspaces`, as always.
- **How large is it?** `roamspace status` says that, and so do `release` and `move` before they begin.
- **On another machine,** the folder is beside the workspaces, in `~/.roamspace/workspaces/demo/local`. For another place, run
  `roamspace start demo --local <folder>` there too.
- **Another folder** with the same command does not take the files along. Move them yourself.
- **Only you can turn it on,** on the machine. Agents can do anything with what is in that folder, so choose one with nothing else in it.

## GPU and virtual machines

```sh
roamspace start demo --devices     # it restarts. With --no-devices, it is off again
```

Agents can then use KVM, for Android emulators and virtual machines, and the GPU, as far as the machine has them. This
moves along: each machine gives what it has, and without any, the workspace works as before. The command shows what
it got, and what you can do about the rest:

| | |
| --- | --- |
| **With Podman** | Your user needs the groups: `sudo usermod -aG kvm,render "$USER"`. Then restart the machine |
| **With an NVIDIA GPU** | Install [NVIDIA's container toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html), and run `sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml`, again after each update of the driver |
| **Commands with `away`** | They run without these devices |

A bug in KVM or in the driver of the GPU is [easier to reach](how-it-works.md#security) from such a workspace, so turn it
on only where you need it.

## Automatic updates

A workspace updates itself while it runs, so that you do not have to:

| What | When |
| --- | --- |
| **Security fixes of Ubuntu**, and Google Chrome while it is not open | Each day |
| **Claude Code, Codex and OpenCode** | Each hour, but not while that agent runs |
| **roamspace** | Never by itself. An agent tells you about a new version. If you say yes in the chat, [all your machines get it](updates.md) |
| **All other packages and tools** | Never by themselves. Once a day, an agent hears which updates wait for Node and for what someone installed. It can install them or tell you. `workspace-doctor` shows all that wait |
| **T3 Code** | [When you choose](updates.md#t3-code-in-a-workspace) |

To turn this off for a workspace, run `touch /state/no-updates` in it.

**An agent can restart T3 Code** with `workspace-restart`, or the whole workspace with `workspace-restart --all`: [see what each is
for](updates.md#what-restarts). That happens once all turns are done, its own turn too. The [log of the service](#check-your-machines) says that an
agent asked for it. You can [see what it waits for, and take it back](updates.md#restart-while-an-agent-is-busy).

## Check your machines

```sh
roamspace status    # all in one look, and if it is well. The same as `roamspace list`
roamspace machine list    # what each machine can do, who uses it, and which workspaces it has
roamspace doctor
```

`status` shows where each workspace runs, its last save and any problem. If you have them, it also shows which machines lend and who uses them, and
what agents may rent and spent this month. Then it says whether all is well, and how large the storage is. That last line can take some seconds
with a lot of saves. For one workspace only, use `roamspace status demo`.

**One look is enough for all your machines.** Each one says in the storage what is wrong with its workspaces, within about a minute. `status` shows that below the
workspace, and names the machine where `roamspace status` has the details. It does not say that all is well if:

- **a machine was silent for 25 minutes**, and it has a workspace, lends, or keeps the storage. It can be off, or its service does not run;
- **a machine has an older roamspace** that does not say how it is. Update it, or look there;
- **all saves are only on one of your machines**, without [a copy](#a-second-copy).

**Or ask an agent:** "is all well with roamspace?" In a workspace, `roamspace status` shows the same of all workspaces and machines, without folders and
costs. So you can look from your phone. `roamspace update --all` works there too, [with your yes](updates.md). All other commands of `roamspace` only work on the machine
itself.

`doctor` checks this machine, each disk that roamspace uses, and the workspaces on it. Before `setup`, it says what the machine still needs. It changes nothing, and says what to do
about each problem. Agents can run `workspace-doctor`. If saves or a copy fail, the last save is more than 45 minutes old, or the disk has less than
10 GB left, each agent hears that at the start of a session, and one of them tells you. After 4 hours you hear it again, or sooner if
it gets worse. The same goes for the last two weeks before Tailscale wants a new sign-in.
If the memory was full or the machine is overloaded, an agent hears that after its next command, and that heavy work
can go [to another machine](#run-commands-on-other-machines). See also the [known problems](known-problems.md).

The service `roamspace` on each machine runs `roamspace run`, which keeps the workspaces running and saves them. Its log is in
`journalctl --user -u roamspace`. If a workspace or its Docker stops by itself, the last lines that it printed are in there too. All that a
workspace printed since its last start is in `podman logs roamspace-<id>`, and for its Docker in `podman logs roamspace-<id>-docker`. The
`id` is in `~/.roamspace/workspaces/demo/lease.json`.

**When memory is full:** all workspaces on a machine together can use 90% of its memory, with their Docker and [what the machine
lends](#lend-your-own-machines). The rest is for the machine itself. At that limit, the system ends the program that takes the most,
such as a build. The workspace and T3 Code go on.

### A message on your phone

When a workspace was not saved for 45 minutes, your machines can tell you. Set it up once, on one of them:

1. Install the app [ntfy](https://docs.ntfy.sh/subscribe/phone/) on your phone. You need no account.
2. Run `roamspace notify`. It makes up a topic with a long random name. Subscribe to that in the app.
3. Run the command that it shows, such as `roamspace notify https://ntfy.sh/<topic>`. You get a first message at once.

After that you only get two messages: one when a workspace is no longer saved, and one when all are saved again. That second one comes once, however many
messages came before it. `roamspace status` says what is wrong.

- **Each machine tells about its own workspaces.** Does the storage not answer for 45 minutes? Then nothing is saved, and each machine sends one, also those
  without a workspace.
- **Is a machine with a workspace off, or without internet, for 45 minutes?** Then another one tells you. So with only one machine, nobody does. Do you
  turn a machine off on purpose? First [release or move](#add-a-machine-move-a-workspace) its workspaces, and you get no message.
- **Whoever knows the topic can read the messages and send some too.** So use the long random name. The messages never say which workspace or machine it is.
- **Another service** works too, if it takes a message as the body of a POST. The address has to begin with `https`, or can have `http` on your tailnet or local network.
- `roamspace notify --off` ends it for all machines.

## Make room on a machine

**Old copies of workspaces** stay when one moves away or is [continued elsewhere](what-broke.md#a-machine-is-lost). `roamspace list` shows
them. On that machine:

```sh
roamspace delete demo --old-copies
```

It says how much room that gives and whether the saves have all the work, and asks. The workspace itself and its saves stay. But without
the old copy, a return downloads everything, and not only what differs. In a script, add `--yes`, and also `--force` for a copy with work
that can be in no save.
What [its Docker](#docker-in-a-workspace) has on the machine stays until you delete the workspace: images, and volumes from before
0.20.0 that did not come along yet.

**Images of older versions,** of 4 to 6 GB each, go by themselves within an hour. roamspace keeps the ones that it needs and the
version before, so that you can go back to that. It never deletes images that you made or downloaded yourself.

## Time zone

A new workspace has the time zone of the machine where you created it. For a server, that is often UTC. An older one stays
in UTC until you choose another. T3 Code uses it for
scheduled tasks, and commands for local times. To choose another one:

```bash
roamspace start demo --time-zone Europe/Amsterdam      # it restarts
```

It moves along. `create` has the same option. A task for 09:00 then runs at 09:00 in the new time zone. Only its first run
after the change is still at the old moment, because T3 Code planned that one already.

## Your own image

For what is not in Ubuntu, or takes long to install on each other machine, start from the image that roamspace built (`podman images localhost/roamspace`):

```dockerfile
FROM localhost/roamspace:<tag>
RUN apt-get update && apt-get install -y texlive
```

Push it to a registry that all your machines can reach, and use it for a new workspace:

```sh
roamspace create demo --image registry.example.com/my-workspace:1
```

Only you can choose another image: the storage has a code with it that needs your save key. A workspace from before 0.31.0 gets that at its first save. Was it released before the
update, and does another machine start it? Then name the image once more: `roamspace start demo --image registry.example.com/my-workspace:1`.

A workspace that exists has a system of its own. From another image, `roamspace start demo --image` only takes T3 Code and the other programs in
`/opt/roamspace`. In one that runs, T3 Code [restarts from it at once](updates.md#what-restarts), and the others come at the next start. The scripts and docs of roamspace there are always those of the version on the machine. So you only have to build your image again for
what is new in the image of roamspace itself, such as a newer T3 Code.

## Tests in a browser

The image has Google Chrome, as `google-chrome` and `chromium`. A project that asks Playwright for `channel: "chrome"` gets
that one. Playwright's own browser belongs to its version. If a project needs that one, run `npx playwright install chromium` in
it, and again after a restart or a move, or if the disk was almost full: then old caches go.

The browser of T3 Code's preview is another one. T3 Code gets it by itself.

## Delete

```sh
roamspace delete demo
```

This deletes its threads, its code and all its saves, and cannot be undone. Run it on the machine that has the
workspace, or on any if it is released. With `--force`, it also works if that machine is lost. Its entry in T3 Connect
or Tailscale stays, and so do old files on other machines that ran it: run the same command there. To delete only those, and keep the
workspace, use [`--old-copies`](#make-room-on-a-machine).

## Remove roamspace

**Does this machine keep the storage?** Then this deletes the saves of all your workspaces, on all machines. To keep them, first
[move the storage](#move-the-storage). An S3 bucket is not touched.

**This also deletes the workspaces on this machine and its copy of the save key.** So first copy that key, end what you
rented, and run `roamspace release` for each workspace here. That saves it, and `roamspace list` shows any problem.

If you made [a file or disk with btrfs](#a-disk-with-btrfs) for them, first unmount it, take its line out of `/etc/fstab`, and
run `sudo rm -f /etc/udev/rules.d/60-roamspace.rules`.
Otherwise, first run `podman unshare rm -rf ~/.roamspace/workspaces`, because its files belong to several users.

If this machine kept the storage, also first run `systemctl --user disable --now roamspace-storage` and
`sudo tailscale serve --https=8443 off`, and remove `~/.config/systemd/user/roamspace-storage.service`.

```sh
systemctl --user disable --now roamspace
rm -r ~/.roamspace ~/.local/bin/roamspace ~/.config/systemd/user/roamspace.{service,slice}
```
