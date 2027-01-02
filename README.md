# roamspace

**Let your [T3 Code](https://github.com/pingdotgg/t3code) agents use the free compute on your other machines, and move
whole workspaces between them.**

![Your devices reach each workspace through T3 Connect or Tailscale. Agents in a workspace run builds and tests on another machine of yours, my-server, which has free compute. roamspace runs the workspaces on each machine and keeps ownership and encrypted saves in your storage.](docs/images/overview.svg)

A **workspace** is a container with T3 Code, your agents, their tools and your projects. It is not tied to one machine.

> **Unofficial**, and not affiliated with T3 Tools, Inc. This is an early version for Linux x64, so keep pushing work you
> care about to Git.

## What you can do

[Your other machines](#use-your-other-machines-for-free) · [Rented machines](#rent-a-machine-when-you-need-more) ·
[Move](#move-a-workspace-to-another-machine) · [Restore](#restore-a-workspace-when-its-machine-dies) · [Go
back](#go-back-when-something-went-wrong) · [Several on one machine](#run-several-workspaces-on-one-machine) · [Own
screens](#give-each-agent-its-own-screen) · [Sign-ins](#let-agents-sign-in-for-you) ·
[Docker](#use-docker-in-each-workspace) · [Links](#open-what-an-agent-makes-on-your-phone) ·
[Where only you can log in](#run-commands-where-only-you-can-log-in) · **[Set it up](#set-it-up)**

### Use your other machines for free

![The workspace demo runs on your machine, which is busy. Its agents choose to run the tests on my-server and a build on old-pc, two other machines of yours that have room for it.](docs/images/feature-lend.svg)

Every workspace has the command `away`. With it, agents see how busy each machine is, and choose where a heavy command
runs: `away --on my-server pnpm test`. That machine gets a copy of the project, and your own work there goes first.

**Only commands go to the other machine. Your agents and their sign-ins stay in the workspace.**

```sh
# Once, over SSH
roamspace machine add my-server
# On my-server. Without Tailscale, name its IPv4 address with --address
roamspace machine lend
```

A machine that you add can read all your workspaces, so add only machines you trust.

[Lend your machines](docs/guide.md#lend-your-own-machines) · [What goes to the other
machine](docs/guide.md#what-goes-along) · [Long commands in the background](docs/guide.md#a-long-command-in-the-background)

### Rent a machine when you need more

![An agent in the workspace demo asks roamspace for a machine. If it fits in the budget that you gave the agents, such as $5 per month, roamspace rents one from a cloud provider, by the hour. The agent runs a build there, and the machine ends by itself.](docs/images/feature-rent.svg)

This works in the same way: `away --on rented-large pnpm test`. Agents can rent only after you give them a budget. The
provider sees the projects that go there, and nothing goes there without that name. Agents can rent from
[Boat](https://boat.dev), AWS and Google Cloud. You can also rent from Hetzner and DigitalOcean yourself. Without an S3 bucket, your
storage first needs [an address on the internet](docs/guide.md#an-address-on-the-internet).

```sh
# Once
roamspace cloud add boat --key boat.key

# Let agents in demo rent: at most $5 per calendar month, and two hours at a time. For more, they ask you in the chat
roamspace cloud budget boat --month 5 --sizes small,default --hours 2 --for demo

# Or rent one for them yourself. This does not count for the budget
roamspace burst demo --size large --hours 2
```

[Rent a machine, and what a budget covers](docs/guide.md#rent-a-machine)

### Move a workspace to another machine

![The workspace demo moves from machine A to machine B, with its threads and code. Your phone opened it on machine A, and now opens it on machine B, at the same address.](docs/images/feature-move.svg)

You move it between two turns, and carry on in the same thread. In our tests, a small workspace is offline for about 12
seconds.

```sh
# Once. Add --share-login to copy your API keys
roamspace machine add my-server
roamspace move demo my-server
```

[How to move, and what goes along](docs/guide.md#add-a-machine-move-a-workspace)

### Restore a workspace when its machine dies

![Machine A saved the workspace demo in your storage, and then died. Machine B restores it from the last save.](docs/images/feature-restore.svg)

roamspace saves a workspace when its agents are done, about every five minutes while they work, and every half hour while they do not.
You decide when to continue elsewhere: nothing takes over by itself. Work after the last save is missing.

The saves are on one of your machines. For when that one dies, [keep a copy](docs/guide.md#a-second-copy) or use
an S3 bucket.

```sh
# On another machine that you added
roamspace start demo --continue-from-last-save
# First remove the old address. Instead of --for, you can use --tailscale
roamspace connect demo --for you@example.com
```

[What to do when a machine is lost or stolen](docs/what-broke.md) · [Delete old saves](docs/guide.md#delete-old-saves)

### Go back when something went wrong

![While agents work, a workspace is saved about every five minutes. After something goes wrong, an agent brings back one file or all that is gone, or you take the whole workspace back to that save.](docs/images/feature-back.svg)

Ask an agent: "Put back what was deleted by accident." If the whole workspace is broken, take it back yourself. roamspace
first saves how it is now, so you can return.

```sh
roamspace restore demo                 # shows its saves
roamspace start demo --save 1a2b3c4d
```

[Get a file or folder back](docs/guide.md#get-a-file-or-folder-back) · [Go back to an older
save](docs/guide.md#go-back-to-an-older-save)

### Run several workspaces on one machine

![Three workspaces run on one machine: work, home and lab. Each has its own projects, sign-ins and budget for renting. Your devices open each one at its own address.](docs/images/feature-several.svg)

One workspace can hold many projects. Make another one to keep projects, sign-ins or budgets apart. Only the API keys
that you gave to `setup` are for all workspaces on a machine.

```sh
roamspace create work
# Or with --tailscale
roamspace connect work --for you@example.com
```

[Give a workspace an address](docs/guide.md#reach-a-workspace)

### Give each agent its own screen

![Two agents in the workspace demo each use a screen of their own, with a mouse, a keyboard and a browser. You watch the second screen in T3 Code, and can take control.](docs/images/feature-screens.svg)

Agents can test desktop apps and use websites without getting in each other's way. Claude Code, Codex and OpenCode
have the tools for it. You watch in T3 Code, beside the chat, and take control when you want, such as to sign in somewhere.

![The main screen is a page with the screens of all agents in the workspace demo, live. You press Screen 2, and it opens in full.](docs/images/feature-watch.svg)

**To watch all agents at once,** open the main screen of the workspace. Press a screen there to open it.

```sh
# Shows the address of the main screen. Whoever has it can open all screens
roamspace screens demo
```

[Watch a screen, and what agents can do there](docs/guide.md#screens-for-agents)

### Let agents sign in for you

![You save a login once. An agent in the workspace demo asks roamspace to sign in. roamspace fills the login in, in the browser on the agent's screen, and only on the right website. The agent does not see the password.](docs/images/feature-sign-in.svg)

Say "Save my login for shop.example" in the chat, and fill in the card. From then on, agents sign in there by themselves, also at night.
API keys work in a similar way: a key goes to one command, and is in no `.env`.

[Save a login, or use a passkey](docs/guide.md#let-agents-sign-in-for-you) · [A key for one
command](docs/guide.md#give-agents-a-key-for-one-command)

### Use Docker in each workspace

![The workspace demo moves from machine A to machine B, and the volume with its database moves along. Images and containers stay behind, and docker compose up makes them again.](docs/images/feature-docker.svg)

Agents can use `docker` and `docker compose`, in a Docker that only their workspace has. Its volumes are saved too.

[What goes along, and what a machine needs for it](docs/guide.md#docker-in-a-workspace)

### Open what an agent makes, on your phone

![An agent in the workspace demo made a website that runs on port 3000. It sends you a link in the chat, and you open the website on your phone, over your own tailnet.](docs/images/feature-links.svg)

Ask an agent for a link. This needs a workspace on Tailscale, and only your own devices can open it.

[Links to a dev server](docs/guide.md#links-to-a-dev-server)

### Run commands where only you can log in

![The workspace demo cannot connect to a machine where only you can log in. Its agent asks for a command, which waits encrypted in your storage. The relay program, which you started on that machine, fetches it. It runs if you asked for it in the chat, or if you allow it.](docs/images/feature-relay.svg)

For a server behind a jump host, for example. Log in there as you always do, paste one line, and type a short code. You
approve each command, or only those that do not follow from what you asked in the chat.

```sh
roamspace relay demo "Find out why the disk is full. Change nothing yet."
```

[Commands where only you can log in](docs/guide.md#run-commands-where-only-you-can-log-in)

## Set it up

**With a prompt:** paste this in a T3 Code thread on your Linux machine, or **[open it in T3 Code](https://app.t3.codes/new?prompt=Set%20up%20roamspace%20on%20this%20machine%20by%20following%20https%3A%2F%2Fraw.githubusercontent.com%2Frhernaus%2Froamspace%2Fmain%2Fdocs%2Fagent-setup.md.%20It%20lets%20my%20T3%20Code%20agents%20use%20the%20free%20compute%20on%20my%20other%20Linux%20machines%2C%20and%20moves%20whole%20workspaces%20between%20them.%20Explain%20what%20you%20will%20install%20and%20wait%20for%20my%20OK%20first.%20Never%20ask%20me%20to%20paste%20a%20key%20or%20password%20in%20chat.)**.

```text
Set up roamspace on this machine by following https://raw.githubusercontent.com/rhernaus/roamspace/main/docs/agent-setup.md. It lets my T3 Code agents use the free compute on my other Linux machines, and moves whole workspaces between them. Explain what you will install and wait for my OK first. Never ask me to paste a key or password in chat.
```

It follows [these instructions](docs/agent-setup.md). Your existing T3 Code and its threads stay as they are.

**By hand:** you need Podman 4.3 or newer with `crun`, and `btrfs-progs`. A machine that only lends can have Docker instead. The first
machine keeps the saves of all your workspaces, so nothing leaves your machines. You can also [use an S3 bucket](docs/guide.md#your-own-storage).

```sh
# The program does not start without it
sudo apt-get update && sudo apt-get install -y libatomic1
```

```sh
base=https://github.com/rhernaus/roamspace/releases/latest/download
mkdir -p ~/.local/bin && new=$(mktemp -d) && cd "$new" &&
  curl -fsSL --fail-early -O $base/roamspace-linux-x64 -O $base/SHA256SUMS &&
  sha256sum --check SHA256SUMS && install -m 755 roamspace-linux-x64 ~/.local/bin/roamspace &&
  export PATH="$HOME/.local/bin:$PATH"
```

```sh
# What this machine still needs, with the command for each
roamspace doctor
```

```sh
# Makes a disk for your workspaces, in a file of this size. 15 GB more has to be free: the doctor names a size that fits.
# agents.env has your API keys. With a subscription, leave out --login
roamspace setup --disk 100G --login ~/agents.env
```

```sh
roamspace create demo
# Or with --tailscale
roamspace connect demo --for you@example.com
```

**Keep the save key that `setup` shows.** Without it, nobody can open your saves if you lose all your machines. [Every
step in the guide](docs/guide.md#set-up-the-first-machine)

## Try it without code

Agents can do much more than code, such as sort a folder of invoices. Here, it is in `Documents` on your computer, and `demo` runs on `my-server`.

**1. Copy the folder** to the workspace, and add it as a project. On a Mac, put `--no-xattrs --no-mac-metadata` after `tar -c`:

```sh
cd ~/Documents
tar -c invoices | ssh my-server '~/.local/bin/roamspace exec demo -- tar -x -C /state/workspaces'
ssh my-server '~/.local/bin/roamspace exec demo -- t3 project add /state/workspaces/invoices'
```

**2. Ask an agent** in T3 Code, in a new thread of the project `invoices`:

```text
Put these invoices in a folder per year and supplier. Make a list invoices.csv with the date, supplier, number and amount of each. Delete nothing, and tell me which ones you could not read.
```

**3. Get the result back,** in a new folder. Your own copy stays as it was:

```sh
mkdir -p ~/sorted
ssh my-server '~/.local/bin/roamspace exec demo -- tar -c -C /state/workspaces invoices' | tar -x -C ~/sorted
```

Is the folder on `my-server` itself? Then leave out `ssh my-server` and the quotes.

## In a workspace

- **Agents:** Claude Code, Codex and OpenCode are in the image. T3 Code's other providers [work
  too](docs/guide.md#other-agents-and-accounts).
- **Tools:** the basics, such as a C compiler, Python, Node, `git`, `gh`, `glab` and Chrome. Agents are root in it, install
  what your project needs, and [every file stays](docs/guide.md#what-agents-can-change), as on any computer.
- **Very large files:** with `--local`, it gets [a folder of its machine](docs/guide.md#large-files-that-stay-on-one-machine) that is in no save.
- **GPU and Android emulators:** with `--devices`, it can use [the GPU and KVM](docs/guide.md#gpu-and-virtual-machines) of
  its machine.

## Good to know

- **Every machine you add can read and change all your workspaces**, also if it only lends.
- **A provider can see the projects that agents send there**, with their Git history. That only happens with a command
  that names the rented machine, but agents that may rent can do that without asking. Keep a project that must stay on
  your machines in a workspace for which nobody rents.
- **An agent in a workspace** can use what is in it, your sign-ins there, and the network.
- **It is made for one person.** There are no users or permissions.

## Read more

- **[Guide](docs/guide.md):** how to do everything, step by step
- **[All commands](docs/commands.md):** what each does, and where you run it
- **[How it works](docs/how-it-works.md):** what happens inside, the limits and security
- **[Updating](docs/updates.md):** how to do it, and what changes
- **[What broke?](docs/what-broke.md):** a machine or the storage is lost, or a machine is stolen
- **[Known problems](docs/known-problems.md):** what to do about a message
- **[Contributing](CONTRIBUTING.md):** report a problem or an idea, or open a pull request

roamspace depends on a few details inside T3 Code, all in [`src/t3.ts`](src/t3.ts). [A daily
check](.github/workflows/t3-nightly.yml) tests them against the newest T3 Code, and opens an issue when one changes.

[MIT license](LICENSE). Some parts come from T3 Code and t3os.
