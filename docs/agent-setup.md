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
- Do not install Podman, change group membership or use `sudo` without asking.
- Stop and explain if a check fails. Do not work around it.

## 1. Check the machine

```sh
uname -sm                                   # must be: Linux x86_64
podman info                                 # must work for this user, without sudo
command -v crun                             # must be there. Docker's runc is not enough for Podman
stat -f -c %T ~/.roamspace/workspaces ~     # btrfs? Then only its mount option can be missing
systemctl --user show-environment >/dev/null # must work. Its output can have secrets
ldconfig -p | grep libatomic                # must print a line
df -h ~                                     # at least 30 GB free, and more for their projects
command -v roamspace; ls -d ~/.roamspace    # already set up? Then ask what the user wants.
```

If this is not a Linux x64 machine, stop. The user can run this prompt in T3 Code on a machine that is.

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
- A name for the first workspace: lowercase letters, digits and dashes.
- How to reach it: **T3 Connect**, which needs the email address of their T3 account and a free tunnel, or
  **Tailscale**, which needs a tailnet with MagicDNS and HTTPS certificates turned on.

## 3. Install

```sh
mkdir -p ~/.local/bin && cd "$(mktemp -d)"
base=https://github.com/rhernaus/roamspace/releases/latest/download
curl -fsSLO $base/roamspace-linux-x64 && curl -fsSLO $base/SHA256SUMS
sha256sum --check SHA256SUMS && install -m 755 roamspace-linux-x64 ~/.local/bin/roamspace
~/.local/bin/roamspace --version
```

## 4. Set up

Write `agents.env`, and `bucket.json` if they chose a bucket, in a new folder that only this user can read, without showing the
secrets, for example with `umask 077` and `jq -n --rawfile`. The fields are in the
[guide](https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#an-s3-bucket-instead). Then:

```sh
~/.local/bin/roamspace setup --login agents.env | cat   # with a bucket: add --storage bucket.json. Leave out --login if skipped
```

Keep the `| cat`: in a terminal, setup would show the save key.

Remove both files when it succeeds. Setup says where the save key is. **Do not open that file.** Tell the
user to copy it somewhere safe themselves, because without it nobody can open the saves.

Ask the user which old saves to keep. Without a choice, all stay, and the storage keeps growing. A usual one is all of the
last 2 days, one per day for 30 days, and one per month for 12 months:

```sh
~/.local/bin/roamspace thin --days 2 --daily 30 --monthly 12 --yes
```

## 5. Make the disk

Workspaces need btrfs, which can be in a file. Unless `~/.roamspace/workspaces` is on it already, follow [A disk with
btrfs](https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#a-disk-with-btrfs). It uses `sudo` and changes `/etc/fstab`, so
show the user the commands and the size first, and wait for their OK.

## 6. Create and connect

```sh
~/.local/bin/roamspace create <name>        # the first time takes a few minutes
```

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
- without a bucket: to keep [a second copy](https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#a-second-copy) of the storage
- how to add a machine: `roamspace machine add <ssh-host>`. Every machine they add can read all their workspaces.
- how agents can use its free compute: `roamspace machine lend` on that machine
- how to move there: `roamspace move <name> <machine>`. With API keys, first add the machine with `--share-login`.
- that this is an early preview, so work they care about should also go to Git
