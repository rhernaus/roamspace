# roamspace

**Run [T3 Code](https://github.com/pingdotgg/t3code) in containers that move between your own machines.**

![Your devices reach each workspace through T3 Connect or Tailscale. roamspace runs the workspaces on each machine and keeps ownership and encrypted saves in your S3 bucket.](docs/images/overview.svg)

A **workspace** is a container with T3 Code, your agents, their tools and your projects. With roamspace you can:

- **[Change machines](#move-a-workspace)** and carry on in the same thread. Your phone keeps the same address.
- **[Lose a machine](#when-a-machine-breaks)** and continue from the last save.
- **[Use all your machines at once](#use-all-your-machines)** for builds and tests, or rent one.

> **Unofficial and early.** Not made by or affiliated with T3 Tools, Inc. It runs the regular T3 Code release,
> unmodified. This is a preview for one owner on Linux x64: keep pushing work you care about to Git.

## Set it up

**With a prompt:** paste this in a T3 Code thread on your Linux machine, or **[open it in T3 Code](https://app.t3.codes/new?prompt=Set%20up%20roamspace%20on%20this%20machine%20by%20following%20https%3A%2F%2Fraw.githubusercontent.com%2Frhernaus%2Froamspace%2Fmain%2Fdocs%2Fagent-setup.md.%20It%20runs%20T3%20Code%20in%20containers%20that%20move%20between%20my%20Linux%20machines.%20Explain%20what%20you%20will%20install%20and%20wait%20for%20my%20OK%20first.%20Never%20ask%20me%20to%20paste%20a%20key%20or%20password%20in%20chat.)**.

```text
Set up roamspace on this machine by following https://raw.githubusercontent.com/rhernaus/roamspace/main/docs/agent-setup.md. It runs T3 Code in containers that move between my Linux machines. Explain what you will install and wait for my OK first. Never ask me to paste a key or password in chat.
```

It follows [these instructions](docs/agent-setup.md). Your existing T3 Code and its threads stay as they are.

**By hand:** you need Docker or Podman, and a private S3 bucket, such as Cloudflare R2.

```sh
mkdir -p ~/.local/bin
curl -fLo ~/.local/bin/roamspace https://github.com/rhernaus/roamspace/releases/latest/download/roamspace-linux-x64
chmod +x ~/.local/bin/roamspace

roamspace setup --storage bucket.json --login agents.env
roamspace create demo
roamspace connect demo --for you@example.com   # or --tailscale
```

**Keep the save key that `setup` shows.** Without it, nobody can open your saves if you lose all your machines. [Every
step in the guide](docs/guide.md#set-up-the-first-machine)

## Move a workspace

```sh
roamspace machine add my-server --share-login   # once, over SSH
roamspace move demo my-server
```

![Threads, code, agent memory, tools and the address move from machine A to machine B as a whole. The sign-in of Claude Code and Codex, caches, Docker's images and running programs stay behind. On machine B, you sign in to Claude Code and Codex again.](docs/images/moving.svg)

In our tests, a small workspace is offline for about 12 seconds. A move is refused while an agent works or waits for
your answer. With a subscription, sign in to Claude Code and Codex again after it. [Add a machine and
move](docs/guide.md#add-a-machine-move-a-workspace)

## When a machine breaks

![roamspace saves a workspace when its agents are done, and about every five minutes. When machine A breaks, you continue from the last save on machine B. Work after that save stays on machine A.](docs/images/saves.svg)

Only one machine owns a workspace. If the old one returns, it sees that, stops its copy and keeps those files. [What to
do then](docs/guide.md#when-a-machine-is-lost)

## Use all your machines

Agents are told to put `away` in front of heavy commands. Those run on another machine, on a copy of the project. The
rest, and your sign-ins, stay where they are.

![Two workspaces on your machine. Agents in demo run a part of the tests on my-server, a part on old-pc and a build on a rented machine, all at the same time. Agents in site use my-server too. Each workspace has its own container there.](docs/images/machines.svg)

- **Your own machines are free.** Add each with `roamspace machine add`, and run `roamspace machine lend` there. Your
  own work on it goes first.
- **Agents see all of them** with `away --status`: CPU, load, memory, and which are free.
- **They choose a machine**, and tell you which. If this one is overloaded, `away` gets another of yours by itself.
- **Renting needs a budget.** Agents can only rent after you set one. For now, the only provider is
  [Boat](https://boat.dev):

```sh
roamspace cloud add boat --key boat.key
roamspace cloud budget boat --month 5 --sizes small,default --hours 2 --for demo
```

Agents in `demo` can then rent these two sizes, for two hours at a time, and at most $5 per calendar month.

[Lend your machines](docs/guide.md#lend-your-own-machines) · [Rent](docs/guide.md#rent-a-machine) · [What goes
along](docs/guide.md#what-goes-along)

## In a workspace

- **Agents:** Claude Code and Codex are in the image. T3 Code's other providers [work
  too](docs/guide.md#other-agents-and-accounts).
- **Tools:** compilers, Postgres, Redis, `git`, `gh`, `glab` and T3 Code's browser. Agents install more without root.
- **Docker:** with `--docker`, a workspace gets [a Docker of its own](docs/guide.md#docker-in-a-workspace).

## Good to know

- **Every machine you add can read and change all your workspaces.** Add only machines you trust.
- **A provider can see the projects that agents send there**, with their Git history. Agents that may rent do that
  without asking. Keep a project that must stay on your machines in a workspace for which nobody rents.
- **A workspace is no cage for a hostile agent.** It can use your agent sign-in and the network.
- **It is for one owner.** There are no users or permissions.

## Read more

- **[Guide](docs/guide.md):** how to do everything, step by step
- **[How it works](docs/how-it-works.md):** the parts, the guarantees, the limits and security
- **[Updating](docs/updates.md):** what to do for each version

roamspace depends on a few details inside T3 Code, all in [`src/t3.ts`](src/t3.ts). [A daily
check](.github/workflows/t3-nightly.yml) tests them against the newest T3 Code, and opens an issue when one changes.

[MIT](LICENSE). Parts are derived from T3 Code, © T3 Tools Inc., under the same license. "T3 Code" and "T3 Connect" are
names of T3 Tools, Inc., used here only to say what this works with.
