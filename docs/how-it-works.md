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

`roamspace burst` asks a cloud provider for a machine and gives it a script to run at its first start. The
script installs this same roamspace, gets the image, and reports that it is ready through a link that can
write one object in your bucket. Only then is the workspace released and started there. Nothing connects to
the rented machine, and it has no key of the provider.

A provider needs only three functions, in [`src/clouds.ts`](../src/clouds.ts): create a machine that runs a
script and ends by itself, find one by name, and delete one. A provider without a time limit of its own does
not fit yet.

Three things can end it: the machine gives the workspace back when it is idle or almost out of time, the
service of the machine that rented it then deletes it, and the provider's own time limit works even if both
fail.

## The rules it keeps

- **One conditional write decides who runs a workspace.** The bucket accepts a change of the ownership
  record only from someone who saw its current version. Two machines cannot both win.
- **Every start first wins a new claim.** Work that already runs continues when the bucket is
  unreachable, but nothing new starts.
- **A copy older than the last save is refused.** This includes a disk restored from a backup. Two copies
  made *after* that save look the same, and the first to start wins.
- **Only a rented machine is replaced without asking.** Its provider confirms that it no longer exists, so
  nothing can still be working there or answer at its address.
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
- A rented machine gets a bucket key that reaches only the record and the saves of its own workspace, until
  the end of `--hours`. It cannot be withdrawn sooner, except by replacing your bucket's key. Each workspace
  has its own save repository, with a password made from your save key that opens no other. The machine can
  read the workspace images but not change them, because your other machines run them too.
- The provider can see what is on a rented machine, and the agents' sign-in if you share it. It could also
  change the workspace: its files, its saves and its record. When a workspace comes back by itself, your
  machine uses the image and the Docker setting that it left with. It does run the workspace's own files, in
  its container and with your agents' sign-in, as always. If you suspect a rented machine, do not start the
  workspace yourself before `--hours` is over, and name the image and Docker setting when you do.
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
