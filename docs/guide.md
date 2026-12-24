# Guide

## What you need

- One or more **Linux x64** machines with Docker or Podman and a systemd user session. For more than
  one machine: SSH access between them, without a password prompt.
- `libatomic1` on each machine. Most have it. On Debian or Ubuntu: `sudo apt install libatomic1`.
- A **private S3 bucket** that supports conditional writes. Setup checks this and refuses a bucket that
  does not. Cloudflare R2 works.
- About 6 GB of disk for the workspace image. Your first machine builds it, which takes several minutes and
  keeps the disk busy. Once you add another machine or a cloud, it puts an encrypted copy of about 1.5 GB in
  your bucket, which the others download instead. The bucket keeps the last three.

## Set up the first machine

Put the bucket's details in `bucket.json`. Use a key that can only reach this bucket.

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

Put your agents' API keys in `agents.env`, one `NAME=value` per line, such as `ANTHROPIC_API_KEY=…`.
They stay on the machine and out of the saves.

To use a **subscription**, sign the agent in inside the workspace, in T3 Code under **Settings → Providers**, and
again after each move. For Claude Code and Codex, roamspace does not copy or save that sign-in:
[Anthropic does not allow it](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use).
This is not so for [other agents and a second account](#other-agents-and-accounts).

```sh
roamspace setup --storage bucket.json --login agents.env
roamspace create demo
```

**Keep the save key that setup shows.** Saves are encrypted with it, and nobody can recover it for you.
If you ever lose every machine, set up a new one with `--save-key <file>`.

You can delete `bucket.json` and `agents.env` afterwards. roamspace keeps its own copies in
`~/.roamspace`, readable only by you.

## Reach a workspace

A workspace keeps its address when it moves, so your devices stay paired.

**T3 Connect** works from anywhere. Each workspace uses one of your T3 Connect tunnels.

```sh
roamspace connect demo --for you@example.com
```

Then open T3 Code, go to **Settings**, click your account picture, choose
**Manage account → T3 Connect**, check the code and add the machine.

**Tailscale** works for devices on your tailnet, and needs no T3 account. Turn on
[MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) first.

```sh
roamspace connect demo --tailscale
```

Sign in with the link it shows, or pass a [Tailscale auth key](https://login.tailscale.com/admin/settings/keys)
in a file with `--auth-key`. Do not use an *ephemeral* key: Tailscale forgets those devices while they
are offline. The workspace joins as its own device, and you get a link to pair T3 Code with. The first
request can take half a minute while Tailscale makes the certificate.

If the device's Tailscale key expires, run the same command again, or turn off key expiry for it.

A workspace can hold many projects, and they share its address. Add projects to one workspace rather
than making a workspace for each.

## Add a machine, move a workspace

```sh
roamspace machine add my-server --share-login
roamspace move demo my-server
```

`my-server` is a host from your SSH config. If the machine calls itself something else, `machine add` shows the name to use
with `move`. It copies roamspace there and gives it the bucket and the save key, so **it can read and change all your workspaces**. `--share-login` also copies the file
with your agents' API keys. Each machine needs its own hostname.

A move is refused while a turn runs or waits for your answer. Commits, uncommitted changes, untracked
files and agent memory move. Running programs, such as a dev server, stop.

Without SSH between the machines, run `roamspace release demo` on one and `roamspace start demo` on the
other.

## Rent a machine

When your own machine is too small or busy, rent one for the heavy work. The workspace stays where it is, with
its agents and their sign-in. Only the commands that agents mark with `away` run on the rented machine:

```sh
away pnpm test
away --back pnpm-lock.yaml pnpm install
away 'pnpm build && pnpm test'
```

This needs an API key of a cloud provider. For now that is [Boat](https://boat.dev), where the key preset `ci`
is enough, and a machine lasts two hours at most in the free trial.

```sh
roamspace cloud add boat --key boat.key
roamspace burst demo --hours 2
```

From then on, agents in `demo` can use it. The workspace tells them about `away`, and you can type it in a
T3 Code terminal too.

- **The rented machine gets a copy** of the Git project: tracked files as they are now, and new files that Git
  does not ignore. New files such as `.env` stay at home in any case.
- **`--send` adds what Git ignores**, such as `--send data` or `--send .env.test`. That goes with `rsync`, which is much
  faster for large files. It stays there until the machine ends, so send it again only when it changed. Nothing there is
  removed, and files in such a folder that tend to hold secrets go along only if they are named themselves.
- **A folder without Git** in `/state/workspaces` works too, with what you name: `away --send . python train.py` sends all
  of it. Without `--send`, the command runs at home.
- **Files outside the project** do not go along. If a command needs some, copy them to a folder in the project that Git
  ignores, and `--send` that. If there is no such folder yet, make one with a `.gitignore` that has only `*`.
- **Only output comes back**, and what the command changed in the files and folders that you name with `--back`.
  Nothing at home is ever removed, and a file that also changed at home stays as it is. What Git ignores comes
  back only if you name it itself, such as `--back dist`.
- **The first command in a project sends its whole Git history**, which takes minutes for a very large one.
  After that, only changes go along.
- **A new copy sets itself up**, once: `away` installs the tools that the project asks for through `mise`, and runs its
  Setup action from [`t3.json`](https://github.com/pingdotgg/t3code/blob/main/docs/user/t3-json.md), the one with
  `runOnWorktreeCreate`. If a project has none, or only one in T3 Code's own settings, run the install with `away`.
- **Installed packages stay there** between commands. When they change, run the install with `away` again.
- **Every command starts with the project as it is at home**, not with what an earlier command changed. Commands
  in one project run at the same time if they can. If files changed in between, and with `--back` or `--send`,
  they wait for each other. Git worktrees have a copy each, so they do not wait.
- **Git, dev servers and small commands** run at home as always.
- **Without an extra machine**, `away` runs the command at home. So agents need no other habits.
- **With several**, `away --on <name>` chooses one, and agents can use more at the same time. Run `burst` again for
  another machine, or let [agents get them](#use-your-own-other-machines). Each machine has its own copy of a project, with
  what commands installed there. So without `--on`, a project stays on the machine that it used last.

`--size` takes the provider's own name for a size. The machine is deleted:

- after 30 minutes without a command there, or what you choose with `--idle <minutes>`
- when you run `roamspace burst demo --stop`, after the commands that still run. With `--on <name>`, only that one ends.
- at the end of `--hours`, whatever happens. New commands run at home for the last two minutes.

The machine that you ran `burst` on does the deleting. If it is off, the provider still ends the rented machine
at the end of `--hours`. `roamspace list` shows what is rented. If the connection breaks for more than a
minute, a command fails and says so, and nothing at home has changed.

You pay the provider for the time. Check its dashboard now and then.

### Use your own other machines

Another machine of yours can do the same for free. On that machine:

```sh
roamspace machine lend
```

Agents in all your workspaces can then use it with `away --on <its name> <command>`, and see in `away --status` how much
of its CPUs and memory is in use, and its load over 1, 5 and 15 minutes. They need no budget for that, and are told to
tell you. If a workspace has no extra machine and its own one is overloaded, `away` also asks for the best free one by
itself. The command that notices it still runs at home, and the next ones go there. It never rents by itself. You can do
it for a workspace too: `roamspace burst demo --on <its name>`.

- **Each workspace gets a container of its own**, and its commands run there on a copy of the project. Several
  workspaces can use a machine at the same time, and a workspace several machines. For an agent the container ends after an
  hour without a command, and after 12 hours at the latest. For your own `burst`, `--idle` and `--hours` work as with a
  rented machine. Then the container and the copy are deleted. The first time takes some minutes, if that machine does
  not have the workspace image yet.
- **Your own work there keeps going.** If both want all processors, your programs still get about half of them or more,
  however many workspaces use the machine. If you do nothing there, the containers get them all. Each gets at most half
  of the memory, and not more than is free when it starts, or than what other containers may still take. If memory runs
  out, the system normally ends their programs first. A machine is not lent while it is overloaded, has less than 3 GB
  of memory to give, or less than 20 GB of free disk. Below 5 GB of disk, it ends.
- **The machines must reach each other.** The container listens on the machine's Tailscale address. Without
  Tailscale, name an address that the others can reach, with `--address`. SSH between them is not needed.
- **All machines need the same roamspace version.**

`roamspace list` on that machine shows who uses it. `roamspace machine lend --off` ends it, also during a command. With
`away --stop-renting <its name>`, one workspace stops using it, and gets none by itself for 12 hours. After
`roamspace burst demo --stop`, it can.
A machine that lends does about 300,000 small reads and 45,000 small writes a month in the bucket. One that does
not lend asks it nothing for this.

### Let agents rent by themselves

Agents see when the machine is overloaded, and what they could rent, with `away --status`. They can only rent
after you set a budget:

```sh
roamspace cloud budget boat --month 5 --sizes small,default --hours 2 --for demo
```

- **`--month`** is what they may spend per calendar month, in the provider's currency, wherever the workspace runs. The
  full price of a rental is set aside first. If it does not fit, the agent gets no machine.
- **`--sizes` and `--hours`** limit each rental. Agents in a workspace can also not rent more than ten times in a day.
- **`--for`** names the workspace whose agents may rent. If you name more, such as `demo,site`, each gets this budget
  for itself. Run it again for one of them to change only that one. **The projects in which these agents use `away` go to
  the provider, with their Git history, without asking you.** Keep a project that must stay home in a workspace that you
  do not name here.

Agents then use `away --rent default --hours 1`, and `away --on rented-default <command>`. They are told to tell you. The machine
belongs to the workspace, so agents in all its projects can use it. Whoever asks for the same size again gets the one that
is there, and a second one only with `--another`. All of them count for the budget. A machine is deleted after 15 minutes
without a command. An agent can end it earlier, for everyone, with `away --stop-renting rented-default`.

Without options, `roamspace cloud budget boat` shows what agents rented and what it cost. With `--off`, they may
not rent anymore, and what they rented is deleted, also during a command. Add `--for demo` to do that for one
workspace. The machine that rented it deletes it, normally within a minute. If that is off, or cannot reach the bucket or
the provider, it takes longer. At the latest, the provider ends it at the end of the hours that the agent asked for.

The budget is about the price per hour of the machines that agents rent. Taxes, the provider's plan and your own
`burst` are not in it. If you want the provider to stop at an amount too, set that at the provider. Boat can also
charge for starting many machines. Agents only rent there while Boat says that it cannot. If it can,
`boat billing extra-starts fail` turns that off.

**What it does not do:** Git submodules, files that a Git filter changes, as with Git LFS or
git-crypt, programs that ask for input, Docker over there, and threads in T3 Code without full access, whose
commands cannot use the network.

**What leaves home** is each project in which someone uses `away`, with its Git history, and whatever the commands
print. Rent only from a provider that may see that. [More on security](how-it-works.md#security).

## Commands on a machine that only you can reach

With `roamspace relay`, agents ask for commands on a machine that you log in to yourself, and that your workspace cannot
reach. You see each command there, and decide. That machine needs:

- to reach your bucket over HTTPS, directly or through a web proxy
- bash 4.4, curl and openssl 1.1.1 or newer. It is tested on Rocky Linux 8 and Debian 12
- [`relay.sh`](../relay.sh) of the same roamspace version. It is one file of about 180 lines, to read before you use it.
  It needs no installation and no root

**Ask whoever manages that network first**, and show them that file. Commands come from outside, and what you send goes to
your bucket and to the provider of your agent.

1. On the machine that runs the workspace, in a terminal of your own:

   ```sh
   roamspace relay demo "Find out why the disk is full. Change nothing yet."
   ```

   Say it in your own words, because the risk score depends on them, and without accents, because the other machine shows
   only plain letters. This shows a text with a secret. It works for 8 hours, on one machine.
2. Log in to the other machine, and run `bash relay.sh`. Behind a proxy: `https_proxy=http://proxy:3128 bash relay.sh`. Paste
   the text there. It shows which address it connects to.
3. Tell an agent in the workspace what you want done there. It knows `away --relay`.

For each command you see the agent's reason, a risk score, and the command itself:

- **`y`** runs it. If the risk is high or unknown, type `yes`. **`n`** refuses it, and you can tell the agent why. **`q`** ends
  the session.
- **You see the output first**, page by page. **`s`** sends it to the agent. **`x`** keeps it, and the agent only hears the exit
  code. Look for passwords and personal data before you send it.
- **Ctrl-C** ends a command. After 120 seconds it ends by itself. `RELAY_LIMIT=600 bash relay.sh` allows ten minutes.

Each command runs in a new shell without a terminal, so `sudo` works only if it asks for no password. At most the first
50,000 bytes of output are kept. If something is missing, you and the agent both see that.

`roamspace relay demo` shows what was asked, the scores, and what you decided. The other machine keeps that too, in
`~/relay.log`, without the output. If your home folder is full there: `RELAY_LOG=/dev/shm/relay.log bash relay.sh`.

**The risk score** comes from Claude Code in the workspace, with your sign-in there. It gets your request, the command, the
reason, and the commands before it with what you decided, but never any output. If Claude Code is not signed in, the risk is
unknown, and you decide without it. It is advice: it can be wrong, and nothing is ever approved because of it.

**If your connection breaks**, your login on the jump host can go on, and so do `relay.sh` and the command. Connect again
and look there first. When the login itself ends, the command ends too, except a program that really wants to stay, such
as a service that it started. For a new session, run `roamspace relay` again. That ends the one before.

The session also ends when the workspace stops, starts again or moves. Start a new one where it runs then.

## Threads on a laptop

roamspace runs on Linux x64 only, so it cannot move the threads of T3 Code on a Mac. Two ways to close the
lid without stopping the work:

- **Start long work in a workspace on a server**, and use the laptop as the screen.
- **Move a thread that is already on the laptop** with T3 Code's own
  [Continue on another machine](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md#continue-a-thread-on-another-machine),
  and pick the workspace. The conversation and the code go along, uncommitted edits included. The agent
  starts a fresh session there with the recent conversation. `.env` files and running programs stay behind.

From then on, `roamspace move` moves the workspace with everything in it, the agent's own memory included.

## Saves

A workspace is saved after each turn, and at least every five minutes while it changes. A save freezes
it briefly, usually for well under a second. Above 1 GB, expect a few seconds. `roamspace list` shows
the last save and any problem. Old saves stay in the bucket. If the bucket cannot be reached, work
continues and saves resume later.

## When a machine is lost

Nothing takes over by itself, because a silent machine may still be working. If it is really gone, run
this on another machine:

```sh
roamspace start demo --continue-from-last-save
```

Work after the last save is not included. If the lost machine returns, it stops its copy and keeps those
files. `roamspace list` there shows where they are.

The new copy has no address yet, because the old machine may still answer there:

1. Remove the old address. For T3 Connect: **Settings → your account picture → Manage account →
   T3 Connect → Deregister**. For Tailscale: remove the device under
   [Machines](https://login.tailscale.com/admin/machines).
2. Run `roamspace connect` again.
3. If a device still shows the workspace as offline, press **Reconnect**.

If a machine was stolen rather than broken, also replace the bucket's keys and your agents' sign-in, and
revoke its devices under **Settings → Sharing & access**.

## Update

T3 Code in a workspace, to the release this roamspace version was tested with or another one:

```sh
roamspace start demo --t3 0.1.17
```

roamspace itself, on all machines at the same time: download the new version, run `systemctl --user restart roamspace`, and run
`roamspace machine add` again for each other machine. Keep all machines on the same version.

From 0.3.0 on, each workspace has its own place for saves in the bucket. The first save after the update
therefore uploads everything once. Wait for it before you move a large workspace, because a move does that
upload while the workspace is stopped. The older saves stay until you delete the workspace. After that first
save, 0.2.0 can no longer save, start or fully delete the workspace. If you did go back, install a newer one
again.

From 0.4.0 on, `burst` runs single commands on a rented machine instead of moving the workspace there. End
rentals that 0.3.0 made with 0.3.0, before you update. If your `agents.env` has the token of a Claude
subscription, replace it with an API key, or sign in inside the workspace instead.

Before you update to 0.5.0, end what is rented: `roamspace burst demo --stop`. From then on, `burst` and agents need
a workspace that was restarted once. If it has [your own image](#your-own-image), first build that again from the
new version's image.

From 0.6.0 on, workspaces can use [your other machines](#use-your-own-other-machines). That needs the new version
on all of them, and a restart of the workspace. If it has your own image, build that again from the new version's.

From 0.6.1 on, a machine that an agent rented is for all projects of the workspace, and not only for the project of that
agent. That starts when the service restarts. So before you update, move a project that must not go to a provider to a
workspace whose agents may not rent.

From 0.7.0 on, each workspace has a budget of its own. If several workspaces shared one, or another one spent some of it,
agents may not rent until you set it again. Otherwise the amount would count for each of them. Before you update, end what
agents rented, with `roamspace cloud budget boat --off`: a machine that still has an older version cannot read the new
budgets. Set the budget again when all machines are updated. `--for demo` then no longer ends it for the others.
From then on, `away` also gets a machine that lends by itself when the workspace's own one is overloaded, and runs the
project's Setup action in a new copy. What `--send` sends now stays there.

From 0.8.0 on, a workspace can use several extra machines, and one that lends can help several workspaces. Machines with an
older version do not see the new ones, and the other way around, so update all of them. End what is in use before that,
with `roamspace burst demo --stop`. `away` finds no extra machine until its workspace was restarted once.

From 0.9.0 on, agents have `away --relay` for [a machine that only you can
reach](#commands-on-a-machine-that-only-you-can-reach). It works after a restart of the workspace.

After each update, restart each workspace once: `roamspace release demo && roamspace start demo`. That gives it the
new image, with the newest `away`. Until then, a rented machine has to build that image itself.

## What agents can use

The image has what cannot be installed without root: compilers and system libraries, Postgres and Redis,
browser libraries, `git`, `gh`, `glab`, and common command line tools. Agents add languages and tools
themselves with [mise](https://mise.jdx.dev), `uv` and `npm`, and those move along with the workspace. A
[short note](../image/agents.md) tells them how this machine works.

The home folder moves along too, so sign `gh` or `glab` in once, inside a T3 Code terminal. That sign-in is
part of the encrypted saves. Caches, such as downloaded packages, stay behind and are fetched again.

### Other agents and accounts

Claude Code and Codex are in the image. T3 Code's other providers work as on any Linux machine: enable them under
**Settings → Providers**, and install them in a T3 Code terminal if T3 Code does not do that itself. What they put in the home
folder moves along.

roamspace only knows where Claude Code and Codex normally keep their sign-in, and leaves that out of the saves. **It does not
leave out the sign-in of another provider, of a second Claude or Codex account, or of a ChatGPT account that you connect in
T3 Code.** Those are in the encrypted saves, and move along. So do not add a second Claude account to a workspace, and do not
sign another agent in with a Claude subscription. For other providers, check that their terms allow it, or use an API key.

For very large projects, raise the file watcher limit on each
machine: `echo fs.inotify.max_user_watches=524288 | sudo tee /etc/sysctl.d/60-watches.conf && sudo sysctl --system`.

## Docker in a workspace

```sh
roamspace create demo --docker     # a new workspace
roamspace start demo --docker      # one that exists; it restarts
```

Agents can then use `docker` and `docker compose`, and published ports are on the workspace's `localhost`.
Turn it off with `--no-docker`.

This starts a second container beside the workspace with
[rootless Docker](https://docs.docker.com/engine/security/rootless/). The workspace itself stays as locked
down as before, and neither can reach the machine's own Docker or Podman. It takes about 140 MB of memory. [What the second container may do](how-it-works.md#security).

Containers stop in a move. Images, containers and volumes stay on the machine and are not in the saves, so
**do not keep a database you care about in one**. The Postgres in the image does move along. A container
that runs as another user can also write files into your project that you cannot read. Those are not saved
either: `roamspace list` names them, and they stay on the machine that has them.

The machine needs `/dev/net/tun` and unprivileged user namespaces. roamspace checks both before it starts or
moves the workspace.

## Your own image

To add a system library or a large toolchain, start from the image roamspace built (`docker images localhost/roamspace`), push yours
to a registry that all your machines can pull from, and use `--image`:

```dockerfile
FROM localhost/roamspace:<tag>
RUN apt-get update && apt-get install -y texlive
```

```sh
roamspace start demo --image registry.example.com/my-workspace:1
```

## Delete

```sh
roamspace delete demo
```

This deletes its threads, its code and all its saves, and cannot be undone. It asks first. Run it on the
machine that has the workspace, or on any of them if it is released. If it is interrupted, run it again.
Add `--force` if the machine that has it is lost.

Two things stay: its entry in T3 Connect or Tailscale, and old files on other machines that ran it. Run
the same command there to remove those.

## Remove roamspace

```sh
systemctl --user disable --now roamspace
rm -r ~/.roamspace ~/.local/bin/roamspace ~/.config/systemd/user/roamspace.service
```

Containers named `roamspace-…` keep running until you remove them. Your bucket is not touched.
