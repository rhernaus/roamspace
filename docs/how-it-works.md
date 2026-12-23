# How it works

A workspace is an ordinary T3 Code server in a container. Everything it must keep is one folder: the T3
home, your code and the agents' own state. roamspace decides which machine runs that folder and copies it
to your bucket. There is no central server.

| Part | How many | What it does |
| --- | --- | --- |
| Workspace | Any number | A container with T3 Code and the agent CLIs, plus its folder |
| Docker helper | One per workspace, if you turn it on | A container with its own rootless Docker, for the agents in the workspace |
| S3 bucket | One | One small ownership record per workspace, the encrypted saves, and encrypted copies of the workspace image |
| roamspace service | One per machine | Starts, saves and restarts the workspaces there, and stops a copy it no longer owns |

## What it adds to T3 Code

![A workspace is a container with an unmodified T3 Code server and one folder with all threads, your code, agent memory, identity and tools. The folder moves as a whole from machine A to machine B, through encrypted saves in your S3 bucket. An ownership record there decides which machine may run it.](images/parts.svg)

T3 Code can already continue one thread on another machine, with its code and most recent messages.
roamspace moves the whole environment instead: every thread with its full history, the agents' own
sessions, files that Git ignores, and the address your devices use.

Agent sign-ins and caches stay on each machine. Running programs stop in a move.

## Moving

![Eight steps: roamspace on machine A stops the workspace, uploads the save and releases ownership, then asks machine B over SSH to start it. Machine B downloads the save, claims ownership and starts it.](images/move.svg)

Machine B gets the image before step 2, from the bucket or by building it, so the workspace keeps running
during that wait. If machine B cannot start it, machine A does.

## Losing a machine

![You continue from the last save on machine B and connect the new copy. If machine A returns, its service sees that it lost ownership and stops the old copy, keeping its files.](images/lost-machine.svg)

## Renting a machine

![The workspace with its agents and their sign-in stays on your machine. roamspace rents a machine. A command with away in front runs there on a copy of the project. Its output comes back, and what changed in the files that you name. roamspace deletes the machine when nobody uses it.](images/burst.svg)

`roamspace burst` asks a cloud provider for a machine and gives it a script to run at its first start. The
script gets the workspace image, starts one empty container from it, and reports the machine's own SSH key
through a link that can write one object in your bucket. The service at home then puts an SSH configuration in a
folder that the workspace can only read, with a key made for this rental. That is all that `away` needs to find
the machine.

`away` makes a Git commit of the project as it is now. The commit is in no branch, and its objects are not in
the project's repository. It pushes that commit over SSH, checks it out there, runs the command, and streams
the output. A second command sends only what changed. It joins one that still runs only if it needs the same
files and those are unchanged there. Otherwise it waits, so that none starts with what another one changed, or
brings that back.

**Agents never get your provider's key.** `away --rent` puts a small file in a folder that the service reads once a
second. The service checks it against your budget, and rents. Its answer is in a folder that the workspace can
only read. The budget, and what was rented, are one object in your bucket. Each change replaces exactly the
version that it was based on, so two machines cannot both spend the last dollar. The full price is written there
before a machine is made, and becomes the real one only after the provider says that the machine is gone.

A provider needs only five functions, in [`src/clouds.ts`](../src/clouds.ts): tell which sizes it has and what they
cost, create a machine that runs a script and ends by itself, tell its address, find one by name, and delete one.
A provider without a time limit of its own does not fit yet, nor one whose machines cannot be reached from outside.

The service at home deletes it when the owner says so, or after half an hour without a command. For a machine
that an agent rented, that is 15 minutes. If the service cannot, the provider's own time limit ends it.

### Your own machines

A machine that lends works like one more provider, only for free. One object in the bucket, `pool.json`, has for
each such machine how busy it is, and who uses it. Whoever wants to use it writes that there, with a conditional
write, so two cannot get it at the same time. The machine that lends reads the object every ten seconds, and makes
its containers match: it starts what is asked for, and deletes what is not there anymore. So it does not matter
where either side stopped.

The container is empty and has an SSH server of its own, without root. Only the key that was made for this use
enters, and it leads to that container, not to the machine. The key stays on the machine that borrows. The bucket
only gets public ones. The container ends by itself when its hours are over, or when nobody was in it for as long as it may be idle, even
if the service there is down and the machine that borrows is gone. The machine that borrows does not wait for that:
it ends the container as soon as no command has run for that long.

A container that is gone, such as after a restart of the machine, does not come back under the same name. It would
be empty, while the other side counts on what was there.

## The rules it keeps

- **One conditional write decides who runs a workspace.** The bucket accepts a change of the ownership
  record only from someone who saw its current version. Two machines cannot both win.
- **Every start first wins a new claim.** Work that already runs continues when the bucket is
  unreachable, but nothing new starts.
- **A copy older than the last save is refused.** This includes a disk restored from a backup. Two copies
  made *after* that save look the same, and the first to start wins.
- **A copy that lost ownership is stopped, never deleted.** Its later work stays on that machine.
- **A continued copy gets no address.** The lost machine may still hold the T3 Connect tunnel or the
  Tailscale key. If both used it, your devices could reach either copy.
- **A continued copy numbers its events anew.** Devices remember a position in the event log, and T3 Code
  cannot tell that a position came from another copy
  ([pingdotgg/t3code#63536](https://github.com/pingdotgg/t3code/issues/63536)). roamspace starts at a
  number no other copy has used, so every device loads the full, correct list.
- **A deletion leaves a mark.** The record stays as `deleted`, so a machine that was away does not bring
  the workspace back.

## What it does not promise

- A message sent in the last moments before a crash can be missing or, after a takeover, run twice. There
  is no way to undo what an agent did outside the workspace.
- It is for one owner. There are no users or permissions between machines.
- Two machines with the same hostname can break each other's uploads. roamspace refuses a duplicate only
  among machines added from the same one.

## Security

- Every machine you add holds the bucket's keys and the save key, so each can read, change or delete every
  workspace.
- A rented machine gets no sign-in, no key of yours, and nothing of the workspace but the projects in which
  someone uses `away`. On Cloudflare R2 it gets one bucket key, which only reads the workspace images and ends
  after an hour. On another bucket it builds the image itself.
- A budget lets agents send a project to the provider without asking you, and spend up to that amount. An agent
  that is misled by something it reads can do so too. An agent that runs on the machine itself, outside a
  workspace, can read the provider's key like any program of yours.
- A machine that lends lets agents of all your workspaces run any command in an empty container on it. It has no
  privileges and nothing of yours. It cannot reach your other containers there directly, but it can use the network
  of that machine, as a workspace there can. The port of its SSH server is open on one address, by default the one on
  Tailscale, and accepts one key. Docker opens that port past `ufw`, so be careful with `--address` on a machine that
  is reachable from the internet.
- The provider can see the code that you send, and what commands print. Do not keep secrets in tracked files.
  `away` leaves out what Git ignores, and new files with names such as `.env` or `*.pem`.
- Nothing from a rented machine is written at home, except files that someone names with `--back`. Files at home
  that it did not get, or that changed meanwhile, are never replaced, and none are ever removed. Files that
  can start programs or hold secrets, such as `.husky` or `.env`, must be named themselves, and Git's own never
  come back. Neither does anything from a command that was cut off.
  Still, a file that comes back is as trustworthy as the machine it came from. So is the output, which agents read.
- Saves are encrypted by [restic](https://restic.net) before upload. They contain the T3 home's own keys
  and sessions, the workspace's Tailscale key, and its home folder with sign-ins such as `gh`'s. The agents'
  own sign-ins are left out.
- Containers run as your user, without extra privileges or capabilities. They are not a boundary against
  a hostile agent: it can use your agent sign-in and the network.
- The Docker helper has fewer locks than the workspace: no system call filter, no AppArmor profile, and
  the two capabilities that map users. It is not privileged, runs as your user and sees only the
  workspace's folder and network. A bug in the kernel is easier to reach from there, so turn it on only
  where you need it.
- T3 Code's browser runs without Chrome's own sandbox, which needs privileges the container does not have.
  A malicious page that breaks out of the browser can reach what is in that workspace.
- With Tailscale, devices on your tailnet can open the workspace's address. T3 Code still asks each one
  to pair.

## Diagrams

`python3 scripts/diagrams.py` draws them.
