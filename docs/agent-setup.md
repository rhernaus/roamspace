# Set up roamspace: instructions for a coding agent

You are setting up [roamspace](https://github.com/rhernaus/roamspace) for the user who gave you this
page. It runs T3 Code in containers. Its agents can use the free compute on the user's other Linux machines, and whole
workspaces can move between them. It is unofficial.

## Rules

- **Before you change anything**, tell the user in a few lines what you will install and where, what it
  costs in disk space, and what you need from them. Wait for their OK.
- **Never ask for a key, token or password in chat**, and never print one. In T3 Code, use the
  `request_secret` tool with `delivery: "file"` and read each file only inside the command that needs it.
  If you do not have that tool, ask the user to create the files themselves.
- Do not touch the user's existing T3 Code install, its `~/.t3` folder or its service.
- Do not install Podman, change group membership or use `sudo` without asking. Is a password needed for `sudo`? Then the
  user runs those commands in their own terminal.
- Stop and explain if something fails in a way that this page does not describe. Do not work around it.

## 1. Check the machine

This changes nothing. What `show-environment` prints can have secrets, so leave out its output:

```sh
PATH=$PATH:/usr/sbin:/sbin
at=~/.roamspace/workspaces; [ -e "$at" ] || at=~
uname -sm
echo "user $(id -u)"
systemctl --user show-environment > /dev/null && echo "systemd works"
command -v roamspace; ls -d ~/.roamspace
podman info --format '{{.Host.OCIRuntime.Name}}'
loginctl show-user "$(id -u)" -P Linger
ldconfig -p | grep libatomic.so.1
command -v mkfs.btrfs; command -v curl; command -v jq
findmnt -n -o FSTYPE,OPTIONS -T "$at"
cat /proc/sys/fs/inotify/max_user_watches /proc/sys/fs/inotify/max_user_instances
df -h ~
tailscale status --peers=false
```

| It should say | If not |
| --- | --- |
| `Linux x86_64` | **Stop.** The user can run this prompt in T3 Code on a machine that is |
| `user`, and a number that is not 0 | **Stop.** Root cannot run workspaces, and can only lend. The user has to log in as an ordinary user |
| `systemd works` | **Stop.** Nothing would keep workspaces running. Is this shell from `su` or `sudo`? Then the user has to log in as themselves |
| Nothing about `roamspace` | It is set up already, at least in part. Ask what the user wants |
| `crun` | **Normal on a new machine.** Needs `podman` and `crun`. Still `runc` after that? Then put `runtime = "crun"` below `[engine]` in `~/.config/containers/containers.conf` |
| `yes`, for `Linger` | **Normal.** Needs `sudo loginctl enable-linger "$(id -un)"`, or all workspaces stop when the user logs out |
| A line with `libatomic.so.1` | **Normal.** Needs `libatomic1` |
| The paths of `mkfs.btrfs`, `curl` and `jq` | **Normal.** Needs `btrfs-progs` and `curl`, and `jq` only for a bucket |
| `btrfs`, with `user_subvol_rm_allowed` and `flushoncommit` | **Normal.** Step 5 makes a disk in a file. Is it btrfs already? Then only add the mount options that are missing, also in `/etc/fstab` |
| At least 524288 and 1024 | **Normal.** Dev servers can need more [file watchers](https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#other-agents-and-accounts), with one command |
| 30 GB free, and room for their projects | **Stop** until the user made room |
| This machine's address on the tailnet | **Fine without,** for one machine with T3 Connect |

**Will this machine only lend** to one that has roamspace already? Then it needs no btrfs and no `jq`, and can have Docker instead
of Podman. Solve the rest, and skip all other steps: the user runs `roamspace machine add <ssh-host>` on the other machine,
and then `roamspace machine lend` here.

## 2. Ask the user

- Where to keep the saves of all workspaces:
  - **On this machine**, by default. This needs nothing else, but the machine must stay on. Other machines reach it over
    Tailscale.
  - **In an S3 bucket.** It must be private, support conditional writes, and be used for nothing else under the chosen
    prefix. Cloudflare R2 works. They need its endpoint, name, region (`auto` for R2) and a key that can only read and
    write that bucket. Endpoint, name and region are not secret. The key is.
- How the agents in the workspace sign in: an API key as `NAME=value`, such as
  `ANTHROPIC_API_KEY`. This is a secret too. With a subscription, they skip it and sign in later inside the
  workspace.
- A name for the first workspace: 1 to 40 lowercase letters, digits and dashes, without a dash at the start or the end.
- How to reach it: **T3 Connect**, which needs the email address of their T3 account and a free tunnel, or
  **Tailscale**, which needs a tailnet with MagicDNS and HTTPS certificates turned on.
- If this machine is on a tailnet: do their agents or projects use addresses that only exist there? Then add
  `--dns 100.100.100.100 --dns 1.1.1.1` to `setup` in step 4.
- **All that needs `sudo`, in one question:** the exact commands for what is missing after step 1, and the disk of step 5
  with its size. That is a file, which is mounted with a line in `/etc/fstab`, and a rule for udev that makes it faster. At least 15 GB has to stay free beside it. For example, for what is missing:

  ```sh
  sudo apt-get update && sudo apt-get install -y podman crun btrfs-progs libatomic1 curl jq
  sudo loginctl enable-linger "$(id -un)"
  ```

After their OK, install what is missing, and do step 1 again. Go on when only the disk is still missing. Step 5 makes that.

## 3. Install

```sh
base=https://github.com/rhernaus/roamspace/releases/latest/download
mkdir -p ~/.local/bin && new=$(mktemp -d) && cd "$new" &&
  curl -fsSL --fail-early -O $base/roamspace-linux-x64 -O $base/SHA256SUMS &&
  sha256sum --check SHA256SUMS && install -m 755 roamspace-linux-x64 ~/.local/bin/roamspace &&
  ~/.local/bin/roamspace --version
```

## 4. Set up

Write `agents.env`, and `bucket.json` if they chose a bucket, in a new folder that only this user can read, without showing the
secrets, for example with `umask 077` and `jq -n --rawfile`. The fields are in the
[guide](https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#an-s3-bucket-instead). Then:

```sh
# With a bucket: add --storage bucket.json. Leave out --login if skipped
said=$(~/.local/bin/roamspace setup --login agents.env) && echo "$said"
```

Keep the `$( )`: in a terminal, setup would show the save key. Did it fail? Then it says why, and the exit code is not 0.

Remove both files when it succeeds. Setup says where the save key is. **Do not open that file.** Tell the
user to copy it somewhere safe themselves, because without it nobody can open the saves.

Tell the user which old saves stay: all of the last 2 days, one per day for 30 days, and one per month for 12 months. roamspace deletes
the others by itself. Do they want to keep all?

```sh
~/.local/bin/roamspace thin --off
```

## 5. Make the disk

Skip this if step 1 found btrfs. Otherwise, with the size that the user agreed to in step 2:

```sh
~/.local/bin/roamspace setup --disk 100G --yes
```

Without `--yes`, it only shows you its commands. Does `sudo` need a password? Then the user runs it in their own terminal, without `--yes`. Then
`~/.local/bin/roamspace doctor` should show no `FAIL`, except that the service does not run yet.

## 6. Create and connect

```sh
~/.local/bin/roamspace create <name>
```

The first time takes a few minutes.

- **T3 Connect:** run `~/.local/bin/roamspace connect <name> --for <email>`. Give the user the verification
  code it prints. They approve it in T3 Code under **Settings → account picture → Manage account →
  T3 Connect**.
- **Tailscale:** ask the user to run `~/.local/bin/roamspace connect <name> --tailscale` in their own
  terminal. It prints a sign-in link and a pairing link that should not be in a chat, so it refuses to run for you.

## 7. Check and hand over

Run `~/.local/bin/roamspace list`. It should say `here (running)`, and show a last save within five
minutes. Then tell the user:

- where the workspace shows up: as a new environment next to their existing ones
- to copy the save key, if they have not yet
- without a bucket: to keep [a second copy](https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#a-second-copy) of the storage, with
  `roamspace storage copy --to <folder> --nightly` on another disk or machine
- how to add a machine: `roamspace machine add <ssh-host>`. Every machine they add can read all their workspaces.
- how agents can use its free compute: `roamspace machine lend` on that machine
- how to move there: `roamspace move <name> <machine>`. With API keys, first add the machine with `--share-login`.
- that this is an early preview, so work they care about should also go to Git
