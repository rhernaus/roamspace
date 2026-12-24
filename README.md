# roamspace

**Run [T3 Code](https://github.com/pingdotgg/t3code) in containers that move between your own machines.**

Your threads, code, uncommitted changes and agent memory live in a *workspace*. Move it from your
desktop to a server and carry on in the same thread. Your phone keeps the same address. If a machine
dies, continue on another one from the last save.

![Your devices reach each workspace through T3 Connect or Tailscale. roamspace runs the workspaces on each machine and keeps ownership and encrypted saves in your S3 bucket.](docs/images/overview.svg)

> **Unofficial and early.** roamspace is an independent project. It is not made by, endorsed by or
> affiliated with T3 Tools, Inc. It runs the regular T3 Code release, unmodified. This is a preview for
> one owner on Linux x64: keep pushing work you care about to Git.

## What it does

| You want to | How roamspace does it |
| --- | --- |
| [Work from any device](#work-from-any-device) | Each workspace has its own address, through T3 Connect or Tailscale |
| [Change machines](#move-a-workspace) | Your threads, code and agent memory move, and you carry on in the same thread |
| [Survive a broken machine](#continue-when-a-machine-is-lost) | You continue from the last encrypted save, on another machine |
| [Build and test faster](#run-heavy-commands-on-another-machine) | Heavy commands run on another machine of yours, or on a rented one |
| [Let agents arrange that](#let-agents-get-a-machine-themselves) | They see which machines are busy, and get another one within your limits |
| [Work where agents cannot come](#run-commands-on-a-machine-that-only-you-can-reach) | They ask for one command at a time, and you approve each one there |
| [Use containers](#use-docker-in-a-workspace) | A workspace can have its own Docker |

## Set it up with a prompt

Paste this in a T3 Code thread on the Linux machine that should run your workspaces, or
**[open it in T3 Code](https://app.t3.codes/new?prompt=Set%20up%20roamspace%20on%20this%20machine%20by%20following%20https%3A%2F%2Fraw.githubusercontent.com%2Frhernaus%2Froamspace%2Fmain%2Fdocs%2Fagent-setup.md.%20It%20runs%20T3%20Code%20in%20containers%20that%20move%20between%20my%20Linux%20machines.%20Explain%20what%20you%20will%20install%20and%20wait%20for%20my%20OK%20first.%20Never%20ask%20me%20to%20paste%20a%20key%20or%20password%20in%20chat.)**:

```text
Set up roamspace on this machine by following https://raw.githubusercontent.com/rhernaus/roamspace/main/docs/agent-setup.md. It runs T3 Code in containers that move between my Linux machines. Explain what you will install and wait for my OK first. Never ask me to paste a key or password in chat.
```

The agent follows [these instructions](docs/agent-setup.md). Your existing T3 Code install and its
threads stay as they are. The workspace appears next to them as a new environment.

## Or by hand

You need Linux x64 with Docker or Podman, and a private S3 bucket with conditional writes, such as
Cloudflare R2. The [guide](docs/guide.md) has the details.

```sh
mkdir -p ~/.local/bin
curl -fLo ~/.local/bin/roamspace https://github.com/rhernaus/roamspace/releases/latest/download/roamspace-linux-x64
chmod +x ~/.local/bin/roamspace

roamspace setup --storage bucket.json --login agents.env
roamspace create demo
roamspace connect demo --for you@example.com   # T3 Connect
roamspace connect demo --tailscale             # or your own tailnet
```

**Keep the save key that `setup` shows.** Without it, nobody can open your saves if you lose all your machines.

## Architecture

A **workspace** is an ordinary T3 Code server in a container. Everything it must keep is in one folder. roamspace
decides which machine runs that folder, and copies it to your S3 bucket. There is no central server.

![A workspace is a container on one of your machines, with an unmodified T3 Code server and one folder that is saved and moves as a whole: threads, code, agent memory, identity and tools. The normal sign-in of Claude Code and Codex, and caches, stay on the machine. Beside it run an optional Docker helper and the roamspace service, which works with your S3 bucket. Heavy commands can go to an extra machine.](docs/images/parts.svg)

| Part | How many | What it does |
| --- | --- | --- |
| **Workspace** | As many as you like | A container with T3 Code, your agents and their tools. It can hold many projects |
| **roamspace service** | One per machine | Starts, saves and restarts the workspaces there, and stops a copy that it no longer owns |
| **S3 bucket** | One | Keeps the saves, and the records that your machines work from |
| **Docker helper** | One per workspace, if you turn it on | A second container with its own Docker, for the agents in that workspace |
| **Extra machine** | As many as needed | Runs heavy commands, on a copy of the project. One of yours can help several workspaces |

**In the bucket** are the saves, the workspace image, and what goes through `roamspace relay`, all encrypted on your
machine. The rest is small and not encrypted: who runs which workspace, what agents may spend, and which machines lend
themselves out.

**The ownership record decides who runs a workspace.** Before a machine starts one, it must write its name there. The
bucket accepts that only from a machine that saw the latest version of the record, so two can never both win. A machine
that lost a workspace stops its old copy as soon as it sees that.

### What moves, and what stays

T3 Code can already continue one thread on another machine, with its code and most recent messages. roamspace moves the
whole environment instead.

| Moves with the workspace | Stays on the machine |
| --- | --- |
| All threads, with their full history | Your agents' API keys, and the normal sign-in of Claude Code and Codex |
| Your code, with uncommitted and ignored files | Caches, such as downloaded packages |
| The agents' own sessions and memory | Running programs, which stop |
| Its address, so your devices stay paired | Docker's images, containers and volumes |
| Tools that agents installed, and [other sign-ins](#agents-and-their-tools), such as `gh`'s | Files that a container in Docker made and you cannot read |

## Features

Moving a workspace and running heavy commands elsewhere are separate features. You can use one without the other. Both
need the bucket, because every workspace is saved there. An extra machine also needs it: a rented one reports there that it
is ready, and the agents' budget and the list of your own machines that lend are kept there. `away` itself does not use it.

| Command | Who uses it | What it does |
| --- | --- | --- |
| `roamspace move` | You | Moves the whole workspace to another machine |
| `roamspace burst` | You. Agents have `away --rent` | Gets an extra machine for heavy commands. The workspace stays |
| `away` | Agents, or you in a terminal of the workspace | Runs one command on that machine, or in the workspace if there is none |
| `roamspace relay` | You. Agents have `away --relay` | Lets agents ask for commands on a machine that only you can reach |

### Work from any device

Each workspace is one environment in T3 Code, on your phone, the web or your desktop. Its address belongs to the
workspace and not to the machine, so it stays the same after a move.

```sh
roamspace connect demo --for you@example.com   # T3 Connect: from anywhere
roamspace connect demo --tailscale             # Tailscale: from your own tailnet
```

[Reach a workspace](docs/guide.md#reach-a-workspace)

### Move a workspace

```sh
roamspace machine add my-server   # once, over SSH. It shows the name to use below
roamspace move demo my-server
```

![Eight steps: roamspace on machine A stops the workspace, uploads the save and releases ownership, then asks machine B over SSH to start it. Machine B downloads the save, claims ownership and starts it.](docs/images/move.svg)

A small workspace is offline for about 12 seconds in our tests. A larger one takes longer: machine A uploads what
changed, and machine B downloads the whole workspace. A move is refused while an agent works. If machine B cannot start
the workspace, machine A tries to start it again.

Agents need their sign-in on the new machine too. `machine add --share-login` also copies the file with your API keys.
With a subscription, sign in again in the workspace after each move.

[Add a machine, move a workspace](docs/guide.md#add-a-machine-move-a-workspace)

### Continue when a machine is lost

roamspace saves a workspace when its agents finish, and about every five minutes while they work. If the bucket cannot be
reached, work goes on and saves resume later. `roamspace list` shows the last save. If the machine breaks, continue from
that save on another one:

```sh
roamspace start demo --continue-from-last-save
```

![You continue from the last save on machine B and connect the new copy. If machine A returns, its service sees that it lost ownership and stops the old copy, keeping its files.](docs/images/lost-machine.svg)

You decide this yourself, because a silent machine may still be working. Work after the last save is not in the new copy.
If the old machine returns, it stops its copy and keeps those files. The new copy has no address yet: first remove the old
one in T3 Connect or Tailscale, then run `roamspace connect` again. If you have no other machine left, set up a new one with
your save key.

[When a machine is lost](docs/guide.md#when-a-machine-is-lost)

### Run heavy commands on another machine

The workspace, its agents and their sign-in stay where they are. Only a command with `away` in front runs somewhere
else, on a copy of the Git project:

```sh
away pnpm test
away --back pnpm-lock.yaml pnpm install   # and bring back what changed in this file
```

![The workspace with its agents and their sign-in stays on your machine. roamspace gets an empty container on another machine of yours, or on a rented one. A command with away in front runs there on a copy of the project. Its output comes back, and what changed in the files that you name. roamspace ends it when nobody uses it.](docs/images/burst.svg)

`--send data` adds files that Git ignores. In a folder without Git, only what is named that way goes along.

Agents are told to use `away` for builds, tests and installs. If there is no other machine, the same command runs
in the workspace. On a new machine, `away` first runs the project's own Setup action from T3 Code's `t3.json`. There are
two kinds of machines:

| | Another machine of yours | A rented machine |
| --- | --- | --- |
| Costs | Nothing | The provider's price per hour. For now the only provider is [Boat](https://boat.dev) |
| Set up, once | `roamspace machine add my-server`, then `roamspace machine lend` over there. They must reach each other, for example through Tailscale | `roamspace cloud add boat --key boat.key` |
| Use it for a workspace | `roamspace burst demo --on my-server` | `roamspace burst demo` |

On both, the commands run in an empty container with none of your sign-ins. It gets the project **with its Git history**, so
also what was committed once and deleted later. Files that Git ignores stay at home, unless someone sends one with `--send`.
A provider can see that code, and what the commands print.

`burst` ends after 30 minutes without a command, after 4 hours at the latest, or when you say so. `--idle` and `--hours`
change that.

[Rent a machine](docs/guide.md#rent-a-machine) · [Use your own other machines](docs/guide.md#use-your-own-other-machines)

### Let agents get a machine themselves

When this machine is overloaded, `away` gets one of your own machines by itself, because that is free. For everything else,
an agent sees with `away --status` how busy this machine is and what it can use, and asks for one by name:

```sh
away --on my-server pnpm test   # on one of yours, for free
away --rent default --hours 1   # or rent one, by its size
away --on rented-default pnpm build
```

An agent can use several machines at the same time, such as for a part of the tests on each. They belong to the
workspace, so agents in all its projects can use them. Your own machines that lend are always allowed.
Agents can only rent after you set a budget:

```sh
roamspace cloud budget boat --month 5 --sizes small,default --hours 2 --for demo
```

Agents in `demo` can then rent for at most $5 per calendar month, in these two sizes, and two hours at a time. Each
workspace has a budget of its own. This counts the price per hour of what agents rent. Taxes, the provider's plan and your
own `burst` are not in it, so it is no limit on the provider's bill.

![An agent in the workspace asks the roamspace service for a machine. For one of your own, roamspace writes the request in your S3 bucket, where that machine sees it and starts an empty container. For a rented one, roamspace first sets the price of all its hours aside in the budget, and then rents it. The agent gets an SSH key for this use only.](docs/images/agents.svg)

Agents in a workspace never get the provider's key. The service at home has it, and refuses what does not fit in the
budget, wherever the workspace runs. Agents are told to tell you what they use and what it costs at most.

[Let agents rent by themselves](docs/guide.md#let-agents-rent-by-themselves)

### Run commands on a machine that only you can reach

You can log in to some machines yourself, but your workspace cannot reach them, such as a server behind a jump host that
only gets out through a web proxy. An agent can still work there, one command at a time, and you approve each one:

```sh
roamspace relay demo "Find out why the disk is full. Change nothing yet."
```

That shows a text. Log in to the other machine as you always do, run [`relay.sh`](relay.sh) there, and paste it. An agent in
`demo` can then ask for a command with `away --relay --why "<reason>" '<command>'`. You see this on that machine:

```text
Agent says: free up space
Risk:       *** HIGH *** This is not what you asked for. This empties the log, and cannot be undone.
Command:    truncate -s 0 /var/log/shop/debug.log
[yes] run   [n] refuse   [q] stop >
```

![An agent in the workspace asks for one command, and says why. roamspace lets a second AI give it a risk score, and puts it in your S3 bucket, encrypted and signed. relay.sh, which you started on the other machine, gets it there. Nothing connects to that machine. The command runs only if you allow it, and the agent gets the output only if you send it.](docs/images/relay.svg)

Nothing runs before you allow it, and the agent gets the output only if you send it. The risk score comes from a second AI
that knows what you asked for. It is advice, and can be wrong. Nothing gets installed on that machine, no port opens, and
it ends with your login.

**Ask whoever manages that network first.** What you send leaves it, and goes to the provider of your agent.

[Commands on a machine that only you can reach](docs/guide.md#commands-on-a-machine-that-only-you-can-reach)

### Use Docker in a workspace

```sh
roamspace start demo --docker   # the workspace restarts
```

Agents can then use `docker` and `docker compose`. They get a Docker of their own, in a second container beside the
workspace, and cannot reach the Docker of your machine. That container has fewer locks than the workspace, so turn it on
only where you need it. Its images, containers and volumes do not move.

[Docker in a workspace](docs/guide.md#docker-in-a-workspace)

### Agents and their tools

**A workspace runs the normal T3 Code, so you can use its other providers too.** Claude Code and Codex are in the image.
T3 Code sets up Grok Build and Antigravity itself, under **Settings → Providers**. Install OpenCode, Pi, fx, Kiro or Muse Code
in a terminal of the workspace, as [T3 Code's guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/install.md#providers)
says. That needs no root, and what lands in the home folder moves along. roamspace's own tests only cover Claude Code.

**Their sign-ins differ.** The normal sign-in of Claude Code and Codex stays on the machine. That of any other provider, and
of a second Claude or Codex account, is now part of the encrypted saves and moves along.
[Read this before you add one](docs/guide.md#other-agents-and-accounts).

**The image also has** compilers, Postgres, Redis, `git`, `gh`, `glab`, and what T3 Code's built-in browser needs. Agents
install languages and other tools without root, with `mise`, `uv` and `npm`. There is no Linux desktop to control.

[What agents can use](docs/guide.md#what-agents-can-use)

## Good to know

- **Every machine you add can read and change all your workspaces.** Add only machines you trust.
- **A rented machine cannot open your saves.** It gets the projects in which someone uses `away`, and on Cloudflare R2 a
  key that only reads the workspace images, for an hour.
- **Agents that may rent can send every project of their workspace, with its Git history, to the provider without asking
  you.** That is why you name the workspaces. Keep a project that must stay home in one that you do not name.
- **With `roamspace relay`, you are the lock.** A command that you allow runs with all the rights of your account there.
- **A workspace is not a cage for a hostile agent.** It has no extra privileges, but it can use your agent sign-in and
  the network.
- **It is for one owner.** There are no users or permissions.

[All rules, limits and security details](docs/how-it-works.md)

## Learn more

- [Guide](docs/guide.md): set up, move, recover, update, delete
- [How it works](docs/how-it-works.md): the details, the guarantees, the limits and security
- [Agent setup](docs/agent-setup.md): what the prompt makes an agent do

## Working with T3 Code updates

roamspace depends on a few details inside T3 Code, all in [`src/t3.ts`](src/t3.ts).
[A daily check](.github/workflows/t3-nightly.yml) tests them against the newest T3 Code nightly and
opens an issue when one changes. Each roamspace version uses the T3 Code release it was tested with,
unless you choose another with `--t3`.

## License

[MIT](LICENSE). Parts are derived from T3 Code, © T3 Tools Inc., under the same license.
"T3 Code" and "T3 Connect" are names of T3 Tools, Inc., used here only to say what this works with.
