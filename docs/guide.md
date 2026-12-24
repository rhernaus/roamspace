# Guide

| I want to | Go to |
| --- | --- |
| Start | [Set up](#set-up-the-first-machine) · [Reach a workspace](#reach-a-workspace) |
| Work faster | [Commands on other machines](#run-commands-on-other-machines) · [Lend](#lend-your-own-machines) · [Rent](#rent-a-machine) |
| Change machines | [Move](#add-a-machine-move-a-workspace) · [From a laptop](#threads-on-a-laptop) · [After a breakdown](#when-a-machine-is-lost) |
| Work elsewhere | [Commands where only you can log in](#run-commands-where-only-you-can-log-in) |
| Change a workspace | [Agents](#other-agents-and-accounts) · [Docker](#docker-in-a-workspace) · [Your own image](#your-own-image) |
| Look after it | [Update](updates.md) · [Delete](#delete) · [Remove roamspace](#remove-roamspace) |

## Set up the first machine

![Four steps: a private S3 bucket, roamspace setup, roamspace create, and roamspace connect.](images/setup.svg)

**You need** Linux x64 with Docker or Podman, a systemd user session, `libatomic1`, and 10 GB of free disk. The first
start builds the workspace image of about 6 GB, which takes several minutes.

**1. The bucket.** Use a private S3 bucket that supports conditional writes, such as Cloudflare R2, and a key that can
only reach this bucket. Put them in `bucket.json`:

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

**2 and 3. Set up and create.** With API keys, put them in `agents.env`, one per line, such as `ANTHROPIC_API_KEY=…`.
All workspaces on this machine get them. With a subscription, leave out `--login agents.env`.

```sh
roamspace setup --storage bucket.json --login agents.env
roamspace create demo
```

**Keep the save key that setup shows.** Nobody can recover it. If you ever lose every machine, set up a new one with
`--save-key <file>`. You can delete the two files afterwards: roamspace has its own copies in `~/.roamspace`.

**4. [Reach your workspace](#reach-a-workspace).** With a subscription, then sign in there, under **Settings →
Providers**, and again after each move. roamspace does not copy or save that sign-in of Claude Code and Codex
([why](#subscriptions-and-terms)). This is [different for a second account](#other-agents-and-accounts).

## Reach a workspace

| | T3 Connect | Tailscale |
| --- | --- | --- |
| Works | From anywhere | From your own tailnet, without a T3 account |
| Run | `roamspace connect demo --for you@example.com` | `roamspace connect demo --tailscale` |
| Then | In T3 Code: **Settings → your account picture → Manage account → T3 Connect**. Check the code and add it | Sign in with the first link, or pass `--auth-key <file>`. Then open the second link, to pair T3 Code |
| Know | Uses one of your T3 Connect tunnels | Needs [MagicDNS and HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates). Not with an *ephemeral* key. If its key expires, run the command again |

The address belongs to the workspace, and stays the same after a move. One workspace can hold many projects. You only
need another one to keep projects, sign-ins or budgets apart.

## Add a machine, move a workspace

```sh
roamspace machine add my-server   # once, over SSH
roamspace move demo my-server
```

- `my-server` is a host from your SSH config, with its own hostname, that asks for no password. `machine add` shows the
  name to use with `move`.
- **The new machine can read and change all your workspaces**, because it gets the bucket's keys and the save key.
  With `--share-login`, it also gets your agents' API keys. Only a workspace that runs there needs those, and lending does
  not.
- A move is refused while an agent works or waits for your answer. Running programs stop.
- No SSH between the machines? Set the other one up with `roamspace setup --storage bucket.json --save-key <file>`. Then
  run `roamspace release demo` on the first, and `roamspace start demo` on the other.

![Threads, code, agent memory, tools and the address move from machine A to machine B as a whole. The sign-in of Claude Code and Codex, caches, Docker's images and running programs stay behind. On machine B, you sign in to Claude Code and Codex again.](images/moving.svg)

## Threads on a laptop

roamspace runs on Linux, so it cannot move threads from a Mac. You can:

- **start long work in a workspace**, and use the laptop as the screen, or
- **move a thread** to a workspace with T3 Code's own [Continue on another
  machine](https://github.com/pingdotgg/t3code/blob/main/docs/user/remote-access.md#continue-a-thread-on-another-machine).
  The code and the recent conversation go along. `.env` files and running programs stay behind.

## Saves

![roamspace saves a workspace when its agents are done, and about every five minutes. When machine A breaks, you continue from the last save on machine B. Work after that save stays on machine A.](images/saves.svg)

A save usually stops the workspace for less than a second, or for a few seconds above 1 GB. `roamspace list` shows the last save and any problem. If the bucket cannot be
reached, work goes on and saves resume later. Old saves stay in the bucket until you delete the workspace.

## When a machine is lost

![You continue from the last save on machine B and give the new copy an address. If machine A returns, its service sees that it lost ownership and stops the old copy, keeping its files.](images/lost-machine.svg)

Nothing takes over by itself, because a silent machine may still be working. If it is really gone:

1. On another machine, run `roamspace start demo --continue-from-last-save`.
2. Remove the old address. T3 Connect: **Settings → your account picture → Manage account → T3 Connect → Deregister**.
   Tailscale: remove the device under [Machines](https://login.tailscale.com/admin/machines).
3. Run `roamspace connect demo` again, with the option you used before. If a device still shows the workspace as
   offline, press **Reconnect**.

If the lost machine returns, it stops its copy and keeps the files. `roamspace list` there shows where. **Was it
stolen?** Then also replace the bucket's keys, the key of your cloud provider and your agents' sign-in, and revoke its
devices under **Settings → Sharing & access**.

## Run commands on other machines

Agents put `away` in front of heavy commands. You can do the same in a T3 Code terminal of the workspace.

| Command | What it does |
| --- | --- |
| `away pnpm test` | Runs on the machine that this project used last. Without an extra machine, it runs at home |
| `away --on my-server pnpm test` | Runs there, and gets that machine first if needed. Several can run at the same time |
| `away --status` | Shows CPU, load over 1, 5 and 15 minutes, and memory of all machines, and which are free |
| `away --back dist pnpm build` | Also brings back what changed in `dist` |
| `away --send data python train.py` | Also sends `data`, which Git ignores |
| `away 'pnpm build && pnpm test'` | Use quotes for more than one command |

Agents can use several machines at the same time, and several workspaces can use the same machine:

![Two workspaces on your machine. Agents in demo run a part of the tests on my-server, a part on old-pc and a build on a rented machine, all at the same time. Agents in site use my-server too. Each workspace has its own container there.](images/machines.svg)

This is what happens with one command:

![Six steps: away makes a Git commit of your files as they are now, sends only what is not there yet over SSH, sets a new copy up once, runs the command, streams its output back, and brings back the files that you named.](images/command.svg)

### What goes along

![Tracked files, new files and the Git history go along by themselves. What Git ignores, and new files with names such as .env, go only if you name them with --send. Nothing outside the project goes. The output comes back, and files that you name with --back.](images/files.svg)

- **The first command** in a project sends its whole Git history. After that, only changes go.
- **A new copy sets itself up, once.** It gets the project's tools through `mise`, and runs the Setup action from
  [`t3.json`](https://github.com/pingdotgg/t3code/blob/main/docs/user/t3-json.md) (`runOnWorktreeCreate`). If there is
  none, run the install with `away`. Do that again when packages change.
- **Each machine has its own copy**, with what was installed there. So a project stays on one machine, unless `--on`
  says otherwise.
- **Every command starts with your files as they are at home.** Commands in one project wait for each other only if
  files changed in between, or with `--back` or `--send`.
- **A file that also changed at home stays as it is**, and nothing at home is ever removed.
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
overloaded, `away` gets the best free one by itself, for the next commands. It never rents by itself.

| | |
| --- | --- |
| **Your own work goes first** | Your programs keep about half of the CPUs or more. If you do nothing there, the containers get all |
| **Memory** | A container gets at most half, and only what is free. If it runs out, the system normally ends programs in the containers first |
| **Not lent** | While it is overloaded, has less than 3 GB of memory to give, or less than 20 GB of free disk |
| **It ends** | For agents: after an hour without a command, and after 12 hours at the latest. For your own `burst`: [as if rented](#rent-a-machine). Also if less than 5 GB of disk is free, or with `away --stop-renting my-server`. After that last one, `away` gets none by itself for 12 hours |
| **They must reach each other** | Through Tailscale, or an address that you name with `--address` |

All machines need the same roamspace version. `roamspace list` shows who uses a machine. Lending costs about 300,000
small reads and 45,000 small writes in the bucket each month.

### Rent a machine

This needs a key of a cloud provider. For now that is [Boat](https://boat.dev), where the key preset `ci` is enough. The
key stays on this machine, so run this on each one that may rent:

```sh
roamspace cloud add boat --key boat.key
```

**You can rent one for a workspace:**

```sh
roamspace burst demo --size large --hours 2   # or --on my-server instead of --size, for one of your own
roamspace burst demo --stop                   # or --stop --on rented-large
```

**Agents can rent only within a budget:**

```sh
roamspace cloud budget boat --month 5 --sizes small,default --hours 2 --for demo
```

Agents rent with `away --rent default`, and use it with `away --on rented-default <command>`. Asking again for the same
size gives the same machine, unless they add `--another`. [How that works](how-it-works.md#how-an-agent-gets-one)

| | You, with `burst` | Agents, with `--rent` |
| --- | --- | --- |
| Ends after this time without a command | 30 minutes, or `--idle` | 15 minutes |
| Ends at the latest after | 4 hours, or `--hours` | 1 hour, or `--hours` within the budget |
| Counts for the budget | No | Yes: the price of all hours is set aside first |
| Spending limit | None | The budget per calendar month, and ten machines a day |

- **`--for demo,site`** gives each workspace this budget for itself. Without options, `roamspace cloud budget boat`
  shows what agents rented and what it cost.
- **To stop it,** use `roamspace cloud budget boat --off`, or add `--for demo` for one workspace. What agents rented is
  then deleted, also during a command.
- **The provider sees the projects that go there**, with their Git history. Agents with a budget send them without
  asking you. So keep a project that must stay on your machines in a workspace for which nobody rents.
- **The budget is no limit on your bill.** It counts the price per hour of what agents rent, not taxes, the plan, or
  your own `burst`. Check the provider's dashboard now and then. Agents only rent at Boat while it cannot charge for
  extra starts. Boat's own tool turns that off: `boat billing extra-starts fail`.
- **If the machine at home is off,** the provider still ends a rented one when its hours are over.

## Run commands where only you can log in

For a machine that your workspace cannot reach, such as a server behind a jump host. Agents ask for one command at a
time, and you approve each one there.

![Seven steps: the agent asks roamspace for one command. roamspace uploads it to your S3 bucket, with the risk score of a second AI. relay.sh, which you started on the other machine, fetches it. You allow it, or not. relay.sh sends the output, if you say so. roamspace reads the answer, and tells the agent.](images/relay.svg)

**Ask whoever manages that network first.** Commands come from outside, and what you send goes to your bucket and to the
provider of your agent. Show them [`relay.sh`](../relay.sh): one file of about 200 lines, without installation or root.

1. **Start** on the machine that runs the workspace, in your own words, without accents:

   ```sh
   roamspace relay demo "Find out why the disk is full. Change nothing yet."
   ```

2. **Copy** `relay.sh` of the same roamspace version to the other machine, and run it. Then **paste** the text that you
   just got. It works for 8 hours, on one machine. Keep it secret.

   ```sh
   bash relay.sh
   https_proxy=http://proxy:3128 bash relay.sh   # behind a web proxy
   ```

3. **Tell** an agent in `demo` what you want done there. It knows `away --relay`.

You then see each command on that machine:

```text
Agent says: free up space
Risk:       *** HIGH *** This is not what you asked for. This empties the log.
Command:    truncate -s 0 /var/log/shop/debug.log
[yes] run   [n] refuse   [q] stop >
```

| Key | What it does |
| --- | --- |
| `y`, or `yes` if the risk is high or unknown | Runs it, and shows you the output |
| `n` | Refuses it. You can tell the agent why |
| `s` | Sends the output. Look for passwords and personal data first |
| `x` | Keeps the output. The agent only hears the exit code |
| Ctrl-C | Ends the command |
| `q` | Ends the session |

`roamspace relay demo` shows what was asked, the scores, and what you decided.

- **The risk score is advice.** It comes from Claude Code in the workspace, with your sign-in, and can be wrong. It
  never sees output. Without a sign-in, the risk is unknown.
- **A command has no terminal**, so `sudo` works only without a password. It ends after 120 seconds, or what you set
  with `RELAY_LIMIT=600 bash relay.sh`. The first 50,000 bytes of output are kept.
- **If your connection breaks**, your login on the jump host can go on, and so do `relay.sh` and the command. Look there
  first.
- **The session ends** when you start another one, and when the workspace stops, starts again or moves.
- **The other machine** needs HTTPS to your bucket, bash 4.4, curl and openssl 1.1.1. It is tested on Rocky Linux 8 and
  Debian 12. It keeps a log in `~/relay.log`, or where `RELAY_LOG` says, without the output.

[How it keeps that safe](how-it-works.md#commands-where-only-you-can-log-in)

## Other agents and accounts

Claude Code and Codex are in the image. Enable T3 Code's other providers under **Settings → Providers**, and [install
them](https://github.com/pingdotgg/t3code/blob/main/docs/user/install.md#providers) in a T3 Code terminal if T3 Code
does not do that itself. roamspace's own tests only cover Claude Code.

| Sign-in | In the saves, and moves along |
| --- | --- |
| Claude Code and Codex, the normal one | No |
| **A second Claude or Codex account**, or a ChatGPT account in T3 Code | **Yes** |
| **Any other provider** | **Yes** |
| `gh`, `glab` and other tools | Yes. Sign in once, in a T3 Code terminal |

So do not add a second Claude account to a workspace, and do not sign another agent in with a Claude subscription. For
other providers, check that their terms allow it, or use an API key.

### Subscriptions and terms

roamspace is made so that other machines can help without your subscription:

- **Your agents stay in the workspace**, on a machine of yours, with a sign-in that you did there.
- **`away` sends a command and a copy of the project**, and not that sign-in. It does not stop you from running an agent
  with it, so do not do that. The same goes for a sign-in file in the project, or with `--send`.
- **The normal sign-in of Claude Code and Codex is not saved, and does not move along.** You sign in again after a move.
  [Anthropic writes](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) that
  "developers may not collect, store, or intermediate Claude.ai credentials or session tokens". `setup` also refuses the
  token of a Claude subscription.
- **Other sign-ins are saved and do move along**, as the table shows. Every machine that you add can open the saves.

**This is no promise that your use is allowed.** No provider has checked roamspace. Terms differ and change, and can also
limit automated use. So read those of your provider, or use an API key.

### Tools

Agents install languages and tools without root, with [mise](https://mise.jdx.dev), `uv` and `npm`. Those move along. A
[short note](../image/agents.md) tells them how a workspace works.

**Very large projects** can need more file watchers on each machine:

```sh
echo fs.inotify.max_user_watches=524288 | sudo tee /etc/sysctl.d/60-watches.conf && sudo sysctl --system
```

## Docker in a workspace

```sh
roamspace start demo --docker      # it restarts. With --no-docker, it is off again
```

Agents can then use `docker` and `docker compose`. They get a [rootless
Docker](https://docs.docker.com/engine/security/rootless/) of their own, in a second container, and cannot reach the one
of your machine. Published ports are on the workspace's `localhost`.

**Images, containers and volumes do not move, and are not saved.** So do not keep a database in one that you care about.
The Postgres in the image does move along. Files in your project that a container wrote as another user, and that you
cannot read, are not saved either. `roamspace list` warns you about them.

It needs `/dev/net/tun` and unprivileged user namespaces, which roamspace checks. The second container is [less locked
down](how-it-works.md#security) than the workspace, so turn it on only where you need it.

## Your own image

To add a system library, start from the image that roamspace built (`docker images localhost/roamspace`):

```dockerfile
FROM localhost/roamspace:<tag>
RUN apt-get update && apt-get install -y texlive
```

Push it to a registry that all your machines can reach, and use it:

```sh
roamspace start demo --image registry.example.com/my-workspace:1
```

## Delete

```sh
roamspace delete demo
```

This deletes its threads, its code and all its saves, and cannot be undone. Run it on the machine that has the
workspace, or on any if it is released. With `--force`, it also works if that machine is lost. Its entry in T3 Connect
or Tailscale stays, and so do old files on other machines that ran it: run the same command there.

## Remove roamspace

**This also deletes the workspaces on this machine and its copy of the save key.** So first copy that key, end what you
rented, and run `roamspace release` for each workspace here. That saves it, and `roamspace list` shows any problem.

```sh
systemctl --user disable --now roamspace
rm -r ~/.roamspace ~/.local/bin/roamspace ~/.config/systemd/user/roamspace.service
```

Your bucket is not touched.
