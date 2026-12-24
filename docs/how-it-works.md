# How it works

The [README](../README.md#architecture) shows the parts, and has diagrams of the main features. This page has the
details: why it works that way, what it guarantees and what it does not.

## Moving

[The eight steps of a move](../README.md#move-a-workspace) are in the README. Machine B gets the image before step 2,
from the bucket or by building it, so the workspace keeps running during that wait.

## Renting a machine

This happens after `roamspace burst`, or when an agent rents a machine with `away --rent`:

![Eight steps: roamspace at home makes a rental key, asks the cloud provider for a machine, and sends a start script along that allows this key. The provider makes the machine, which runs the script. It gets or builds the workspace image, starts an empty container, and reports in the bucket that it is ready, with the machine's own SSH key. roamspace gets the address and checks that key. It gives the workspace the address and the keys. Then away connects over SSH, and enters the container.](images/rented-machine.svg)

There are two SSH keys:

- **The rental key** is made at home, for this rental only. The start script has its public part, and allows it. It opens
  the rented machine itself. `away` then runs each command in the container there, with `docker exec`.
- **The machine's own key** lets `away` notice when something else on the network pretends to be that machine. The script
  reports its public part, through a link that can only write this one report in your bucket, for an hour. This does not
  protect against the provider, which runs the machine and can read the start script.

To get the image, the script on Cloudflare R2 also has a key that only reads the workspace images, for an hour. On another
bucket, the machine builds the image itself.

After the report, roamspace asks the provider for the address, and tries to connect until the machine answers with the
right key. Then it puts the address, the private part of the rental key and the public part of the machine's key in a
folder that the workspace can only read.

If the script fails, it tries to report the end of its log instead. Then, and also if the machine is not ready within 30
minutes, the service at home deletes it, and repeats that until it is gone.

`away` makes a Git commit of the project as it is now. The commit is in no branch, and its objects are not in
the project's repository. It pushes that commit over SSH, checks it out there, runs the command, and streams
the output. A second command sends only what changed. It joins one that still runs only if it needs the same
files and those are unchanged there. Otherwise it waits, so that none starts with what another one changed, or
brings that back.

What Git ignores goes with `rsync`, if someone names it with `--send`. Git would compress large files for minutes, and
keep them twice on both sides. Only what changed is sent, and it waits next to the copy, for the command that sent it,
until no other command uses the copy. Then it stays there, like the packages that a command installed. A folder without
Git has nothing else, so there is no commit.

Such a file can become older than the one at home. So `--back` replaces a file at home only with what the command wrote,
and only if the command started with the same one, or without one, such as with a first build. Other versions stay where
they are, and `away` names them. What does not exist at home always comes.

**Agents never get your provider's key.** `away --rent` puts a small file in a folder that the service reads once a
second. The service checks it against the workspace's budget, and rents. Its answer is in a folder that the workspace
can only read. How to reach each machine is there too, so `away --on` can choose one. The budgets, and what was rented,
are one object in your bucket. Each change replaces exactly the version that it was based on, so two machines cannot
both spend the last dollar. The full price is written there before a machine is made, and becomes the real one only
after the provider says that the machine is gone.

A provider needs only five functions, in [`src/clouds.ts`](../src/clouds.ts): tell which sizes it has and what they
cost, create a machine that runs a script and ends by itself, tell its address, find one by name, and delete one.
A provider without a time limit of its own does not fit yet, nor one whose machines cannot be reached from outside.

The service at home deletes it when the owner says so, or after half an hour without a command. For a machine
that an agent rented, that is 15 minutes. If the service cannot, the provider's own time limit ends it.

### Your own machines

A machine that lends works like one more provider, only for free. One object in the bucket, `lenders.json`, has for
each such machine how much of its CPUs and memory is in use, and which workspaces use it. Whoever wants to use it writes
that there, with a conditional write, so nobody overwrites what another one asked for. The machine that lends reads the
object every ten seconds, and makes its containers match, one for each workspace: it starts what is asked for, and deletes
what is not there anymore. So it does not matter where either side stopped.

The container is empty and has an SSH server of its own, without root. Only the key that was made for this use
enters, and it leads to that container, not to the machine. The key stays on the machine that borrows. The bucket
only gets public ones. The container ends by itself when its hours are over, or when nobody was in it for as long as it may be idle, even
if the service there is down and the machine that borrows is gone. The machine that borrows does not wait for that:
it ends the container as soon as no command has run for that long.

A container that is gone, such as after a restart of the machine, does not come back under the same name. It would
be empty, while the other side counts on what was there.

## Commands on a machine that only you can reach

[The six steps](../README.md#run-commands-on-a-machine-that-only-you-can-reach) are in the README. The other machine is never
connected to. `relay.sh` looks in the bucket every two seconds, and stops when you do.

**What you paste** has a new secret, what you asked for, and two links that work for 8 hours: one to read one object, the
command, and one to write another, the answer. So that machine gets no key of the bucket, and cannot see anything else in it.

**Each message is encrypted and signed** with that secret (AES-256-CBC, then HMAC-SHA256), and the signature covers the
session, the direction and a number. Someone who can only reach the bucket, or a proxy that looks into the traffic, cannot
read a message, change it, add one or use one again. They can hold it back, and a command from more than 15 minutes ago does
not run. Each number is used once, and written down on your machine before the command is sent. So is the first answer that
comes back, and that one counts. If a session ends without one, the agent hears that nobody knows whether the command ran.

**The secret stays out of the workspace.** `away --relay` puts the question in the folder that the service reads, as it does for
a machine. The service has the secret, your request and the history, so an agent cannot change those, or send anything past
the service. The reviewer has to run in the workspace, because the sign-in is there. It starts from the image's own program,
without tools, settings, or notes that an agent can write. A program that is really hostile could still get in its way,
because it runs as the same user.

**`relay.sh` trusts nobody.** It accepts only a command of one line with at most 300 plain characters, and everything else
in one exact form. It stops when it gets anything else. So also someone with the secret cannot run something that
you did not see. What a command prints is shown without its control characters, and with a mark in front of each line, so it
cannot look like a question.

Automatic approval of a low risk does not exist. An AI does not always give the same score and can be misled, so that would
need fixed rules on the other machine first.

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
- A budget lets agents send any project of the workspace to the provider without asking you, and spend up to that
  amount. An agent that is misled by something it reads can do so too. An agent that runs on the machine itself,
  outside a workspace, can read the provider's key like any program of yours.
- A machine that lends lets agents of all your workspaces run any command in an empty container on it. It has no
  privileges and nothing of yours. It cannot reach other containers there directly, but it can use the network
  of that machine, as a workspace there can. The port of its SSH server is open on one address, by default the one on
  Tailscale, and accepts one key. Docker opens that port past `ufw`, so be careful with `--address` on a machine that
  is reachable from the internet.
- With `roamspace relay`, a command that you allow runs with all the rights of your account on the other machine. What you
  paste there is the key of that session: whoever has it can read the commands and answer in your place, until the 8 hours
  are over. The output that you send goes to the provider of your agent. It can also hold text that tries to mislead the
  agent, so keep looking at what it asks next.
- The provider can see the code that you send, and what commands print. Do not keep secrets in tracked files.
  `away` leaves out what Git ignores, and new files with names such as `.env` or `*.pem`.
- Nothing from a rented machine is written at home, except files that someone names with `--back`. A file at
  home that changed since the command got it is never replaced, and none are ever removed. Files that
  can start programs or hold secrets, such as `.husky` or `.env`, must be named themselves, and Git's own never
  come back. Neither does anything from a command that was cut off.
  Still, a file that comes back is as trustworthy as the machine it came from. So is the output, which agents read.
- Saves are encrypted by [restic](https://restic.net) before upload. They contain the T3 home's own keys
  and sessions, the workspace's Tailscale key, and its home folder with sign-ins such as `gh`'s. The
  normal sign-in of Claude Code and Codex is left out, but not
  [that of other agents or a second account](guide.md#other-agents-and-accounts).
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
