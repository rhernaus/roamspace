# roamspace

**Run [T3 Code](https://github.com/pingdotgg/t3code) in containers that move between your own machines.**

Your threads, code, uncommitted changes and agent memory live in a *workspace*. Move it from your
desktop to a server and carry on in the same thread. Your phone keeps the same address. If a machine
dies, continue on another one from the last save.

![Your devices reach each workspace through T3 Connect or Tailscale. roamspace runs the workspaces on each machine and keeps ownership and encrypted saves in your S3 bucket.](docs/images/overview.svg)

> **Unofficial and early.** roamspace is an independent project. It is not made by, endorsed by or
> affiliated with T3 Tools, Inc. It runs the regular T3 Code release, unmodified. This is a preview for
> one owner on Linux x64: keep pushing work you care about to Git.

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

roamspace machine add my-server                # copies roamspace there over SSH
roamspace move demo my-server

roamspace cloud add boat --key boat.key        # or rent a machine for heavy commands
roamspace burst demo
```

Heavy commands can also run on [your own other machines](docs/guide.md#use-your-own-other-machines), for free. And
agents can [rent by themselves](docs/guide.md#let-agents-rent-by-themselves), within a monthly budget that you set.

## What to expect

- **Moving** takes a small workspace offline for about 12 seconds in our tests. A larger one takes as long
  as its changes need to upload. A move is refused while an agent works.
- **Agents get a full toolbox:** compilers, Postgres, Redis, `gh`, T3 Code's built-in browser, and `mise` to
  install any language without root. `docker compose` works with [one option](docs/guide.md#docker-in-a-workspace).
  There is no Linux desktop to control.
- **Saves** happen after each turn and at least every five minutes while things change. They are
  encrypted on your machine.
- **Nothing takes over by itself.** A silent machine may still be working, so you decide.
- **Running programs stop** when a workspace moves. Files and threads move, processes do not.
- **Every machine you add can read and change all your workspaces.** Add only machines you trust. A
  [rented machine](docs/guide.md#rent-a-machine) gets none of your keys or sign-ins.

## Learn more

- [Guide](docs/guide.md): set up, move, recover, update, delete
- [How it works](docs/how-it-works.md): the design, its guarantees and its limits
- [Agent setup](docs/agent-setup.md): what the prompt makes an agent do

## Working with T3 Code updates

roamspace depends on a few details inside T3 Code, all in [`src/t3.ts`](src/t3.ts).
[A daily check](.github/workflows/t3-nightly.yml) tests them against the newest T3 Code nightly and
opens an issue when one changes. Each roamspace version uses the T3 Code release it was tested with,
unless you choose another with `--t3`.

## License

[MIT](LICENSE). Parts are derived from T3 Code, © T3 Tools Inc., under the same license.
"T3 Code" and "T3 Connect" are names of T3 Tools, Inc., used here only to say what this works with.
