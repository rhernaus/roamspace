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

Put your agents' sign-in in `agents.env`, one `NAME=value` per line, such as `ANTHROPIC_API_KEY=…`.
It stays on the machine and out of the saves. You can also sign an agent in inside the workspace,
but then you do that again after each move.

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

`my-server` is a host from your SSH config. `machine add` copies roamspace there and gives it the bucket
and the save key, so **it can read and change all your workspaces**. `--share-login` also copies the
agents' sign-in file. Each machine needs its own hostname.

A move is refused while a turn runs or waits for your answer. Commits, uncommitted changes, untracked
files and agent memory move. Running programs, such as a dev server, stop.

Without SSH between the machines, run `roamspace release demo` on one and `roamspace start demo` on the
other.

## Rent a machine

When your own machines are too small or busy, move a workspace to a rented one for a few hours. This needs
a bucket on Cloudflare R2 with a permanent key, and an API key of a cloud provider. For now that is
[Boat](https://boat.dev), where the key preset `ci` is enough.

```sh
roamspace cloud add boat --key boat.key
roamspace burst demo --hours 4 --share-login
```

The workspace keeps running here until the rented machine is ready. It keeps its address, so your devices
follow it. `--share-login` gives that machine your agents' sign-in file. Without it, sign the agents in there.
`--size` takes the provider's own name for a size.

The workspace comes back, and the machine is deleted:

- after 30 minutes without a turn, or what you choose with `--idle <minutes>`. Work in a terminal or a dev
  server does not count as a turn.
- when you run `roamspace recall demo`, after the current turn. Run it on the machine where you ran `burst`.
- ten minutes before the end of `--hours`. A turn that still runs is cut off, as in a power failure.

The machine that you ran `burst` on does the deleting, so leave it on. If it is off, the workspace is still
saved in time, and the provider ends the rented machine at the end of `--hours`. `roamspace list` shows what
is rented. If a rented machine dies, the workspace comes back from its last save.

You pay the provider for the time. Check its dashboard now and then. Boat's free trial allows two hours at
most, so add `--hours 2` there.

Rent only from a provider you trust with this workspace. Whoever controls the rented machine can change what
is in it, and it comes back to your machine with those changes. The machine's bucket key works until the end
of `--hours`, also when the workspace is back sooner, so do not ask for more hours than you need.
[What it can and cannot reach](how-it-works.md#security).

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
save, 0.2.0 can no longer save, start or fully delete the workspace. If you did go back, install 0.3.0 again.

## What agents can use

The image has what cannot be installed without root: compilers and system libraries, Postgres and Redis,
browser libraries, `git`, `gh`, `glab`, and common command line tools. Agents add languages and tools
themselves with [mise](https://mise.jdx.dev), `uv` and `npm`, and those move along with the workspace. A
[short note](../image/agents.md) tells them how this machine works.

The home folder moves along too, so sign `gh` or `glab` in once, inside a T3 Code terminal. That sign-in is
part of the encrypted saves. Caches, such as downloaded packages, stay behind and are fetched again.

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
