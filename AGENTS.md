# Working on roamspace

Install [Go](https://go.dev/doc/install), run `pnpm install`, and for each change `pnpm check` and `pnpm test`. Those pass **without the tests that need real
containers or disks**, and only count them as skipped. GitHub runs all but D for each pull request.

| Change in | What it does | Also run |
| --- | --- | --- |
| `src/cli.ts` | The commands: `test/cli.test.ts`. `test/docs.test.ts` compares them with the docs | |
| `src/Machine.ts` | Setup, and the service: `test/service.test.ts` | A |
| `src/machines.ts` | What each machine tells the others, and `roamspace status` in a workspace: `test/machines.test.ts`. The storage does not encrypt it, so only names, numbers and the sentences in `SAYS` go in it | A |
| `src/update.ts`, `src/updates.ts` | One update of all machines, also from the chat: `test/updates.test.ts`. The object `update` has to stay readable for every older and newer version, so only add to it | A |
| `src/notify.ts` | Messages for a phone when a workspace is no longer saved: `test/notify.test.ts`. They go through a service of others, so never put a name in them | A |
| `src/restarts.ts` | What waits until no agent is busy, and the restarts that the service does by itself: `test/restarts.test.ts` | A |
| `src/Host.ts` | Who owns a workspace. Start, save, move, delete: `test/Host.test.ts` | A |
| `src/Containers.ts`, `image/` | Containers, and what is in them: `test/workspace.test.ts` | A |
| `image/start.sh`, `image/t3.sh`, and `restartT3` in `src/Containers.ts` | T3 Code restarts while all else goes on: `test/system.test.ts`, `test/tidy.test.ts`, `test/workspace.test.ts` | A |
| `attachDocker`, `prepareDocker` and `takeAlong` in `src/Containers.ts`, `image/docker.sh` | Docker beside a workspace: `test/helper.test.ts` | A |
| `image/screens.py`, `screen.html`, `main.html`, `browser.sh`, `session.sh` | The screens of agents: `test/screens.test.ts`, in a container of its own | A |
| `src/Contents.ts` | Files, snapshots on btrfs, the threads: `test/Contents.test.ts`, `test/snapshot.test.ts` | A, B |
| `src/threads.ts` | Reads T3 Code's database in a process of its own, which starts from this program. So after a change, also try it in the built one: `pnpm build`, and then a question on the input of `dist/roamspace read-threads`. `test/Contents.test.ts` | A |
| `src/Saves.ts`, `src/saved.ts`, `src/checking.ts`, `image/saves.mjs` | Saves with restic, their weekly check, and getting files back. `image/saves.mjs` is `roamspace` in a workspace too | A, C |
| `src/Records.ts`, `src/shared.ts`, `src/ownStorage.ts` | The objects in the bucket, and roamspace's own storage | A |
| `src/copying.ts` | The copies, and another storage for all or for one workspace: `test/copying.test.ts`, `test/ownStorage.test.ts` and `test/Host.test.ts`, with a stop at every step. `node scripts/check-bucket.ts <file>` tries on a real bucket what they need | A, C |
| `src/pool.ts`, `src/lending.ts`, `image/lent.sh` | Machines that lend: `test/lent.test.ts` | A |
| `src/reviewer.ts` | Which AI judges a command of the relay, and what it is told: `test/reviewer.test.ts` | A, D |
| `src/secrets.ts`, `src/signIns.ts`, `src/passkeys.ts`, `image/fill.mjs`, `image/sign-in.js` | Logins that agents use without seeing them, and keys for one command (`workspace-secret` in `image/saves.mjs`): `test/secrets.test.ts`, `test/signIns.test.ts`, `test/passkeys.test.ts`, and in a real browser `test/screens.test.ts`. No answer, log or argument may have a password | A |
| `src/clouds.ts` and a file for each provider, `src/Rentals.ts`, `src/rented.ts`, `src/budget.ts`, `src/agents.ts` | Renting, and what agents may rent. Only `test/first-start.sh` really starts a rented machine for the first time, and only at GitHub | A for `src/rented.ts` |
| `image/opencode.js` | The plugin that tells OpenCode about its workspace: `test/workspace.test.ts` | A |
| `image/pkill.sh` | `pkill` and `killall` in a workspace: `test/pkill.test.ts`. A test there only uses a program with a name of its own | A |
| `image/upkeep.sh`, `image/news.sh`, `image/missing.sh` | Updates, what an agent hears about them, and about a command that is not there: `test/system.test.ts`, `test/upkeep.test.ts` | A |
| `image/away.mjs`, `src/asks.ts` | `away`, and how a workspace asks the service | A |
| `src/image.ts` | Which files make the image, and which of them a running workspace gets from an update: `test/image.test.ts`. A new one in `image/` goes in its list, and so does a new page in `docs/` | A |
| `src/steps.ts` | Says which step of a command runs, and how far it is: `test/steps.test.ts` | |
| `src/doctor.ts`, `image/doctor.sh` | `roamspace doctor`, also before `setup`, which uses the same checks, and `workspace-doctor` | A |
| `src/disk.ts` | The disk of `roamspace setup --disk`: `test/disk-file.test.ts`. Only `test/setup-disk.sh` really makes one, and only at GitHub | |
| `src/relay.ts`, `relay/` | Commands where only the user can log in, and the program for that machine, in Go: `test/relay.test.ts`, which needs Go. After a change in `relay/`, also `gofmt -l relay` and `go -C relay vet .` | |
| `src/t3.ts` | What roamspace knows of T3 Code's insides | A |
| `README.md`, `docs/`, `image/agents.md` | `test/docs.test.ts` checks commands, options and links. A new command goes in `docs/commands.md`. A new version needs notes in `docs/updates.md`, with the same two lists as the ones there: `node scripts/notes.mjs <version>` shows them as on the page of its release. Keep those of the last two versions, and delete older ones | |
| `scripts/notes.mjs`, `scripts/release.sh` | The job `release` in `.github/workflows/ci.yml`: `test/release.test.ts`, with a stand-in for `gh`. Never run `release.sh` yourself | |
| `scripts/diagrams.py` | Draws `docs/images/`. Never change those by hand | |

| | Command | Needs |
| --- | --- | --- |
| **A** | `RESTIC=/tmp/restic test/disk.sh test/compat.sh` | Docker, Podman with `crun`, `sudo` for a btrfs disk, and restic. Without `test/disk.sh`: only Docker, and no real workspaces. A workspace can run it like that, and GitHub does the rest |
| **B** | `test/snapshot.sh` | `btrfs-progs`, and `sudo` for its disks |
| **C** | `RESTIC=/tmp/restic pnpm test test/restic.test.ts` | restic |
| **D** | `node scripts/check-reviewer.ts`, and the same with `codex` behind it | Claude Code and Codex, signed in. Only after a change to the reviewer's instructions, or to how it starts |

`test/compat.sh` takes the tested T3 Code, or another one: `test/compat.sh <version>`. For the restic that roamspace runs, 0.20.0:

```sh
id=$(docker create "$(grep -o 'docker.io/restic/restic@sha256:[0-9a-f]*' src/Saves.ts)")
docker cp "$id:/usr/bin/restic" /tmp/restic && docker rm "$id"
```

For the screens of agents only: `test/screens.sh <image>`, with an image that Podman built. That also needs the docs:

```sh
work=$(mktemp -d) && cp -r image "$work/" && mkdir "$work/image/docs" && cp docs/*.md "$work/image/docs/"
podman build -t screens --build-arg T3_VERSION="$(sed -n 's/.*TESTED_T3 = "\(.*\)".*/\1/p' src/t3.ts)" "$work/image"
```

## Rules

- **All texts are in plain, short English:** docs, messages, comments and commits. A message says what happened and what to do.
- **Issues and pull requests follow [CONTRIBUTING.md](CONTRIBUTING.md)**, also when you open them with `gh` or a tool, which do not show the
  templates. Does something change that people see? Then the pull request has pictures of before and after.
- **A change is not done without its docs and diagrams.** They go in the same pull request, as "Docs and pictures" in
  [CONTRIBUTING.md](CONTRIBUTING.md#docs-and-pictures) says. A new feature gets a picture from `scripts/diagrams.py`.
- `src/t3.ts` holds every assumption about T3 Code's insides. Add new ones only there, with a check in
  `test/compat.sh` that fails without it.
- A change in who owns a workspace needs a test in `test/Host.test.ts`, which repeats scenarios with a crash at every step.
- `src/Containers.ts` (`lend`) and `image/lent.sh` keep others out of a machine that lends. A change there needs a
  check in `test/lent.test.ts`.
- Agents are root in their container. `rights` in `src/Containers.ts` is what keeps them off the machine. Never add
  SYS_ADMIN or `--privileged` there, and never let the service run something from a container with more rights than that.
  A change there, or in `image/as-root.sh`, needs a check in `test/workspace.test.ts`.
- A workspace asks the service with files in two folders (`src/asks.ts`). It writes in `in`, and can only read `out`. So never let
  something from `in` decide where the service writes.
- A workspace has a disk of its own: `system` is `/`, `state` is `/state`, and `volumes` has those of its Docker. Every file in
  it is saved, so never add a list of files that are kept or left out. `test/disk.test.ts` moves one, also one from before 0.18.0.
- Never run `test/screens.test.ts` or a changed `image/screens.py` in a workspace, but with `test/screens.sh`: a mistake once deleted
  all projects there. `erase` in `image/screens.py` is the only thing in it that removes files.
- `protect` in `src/Contents.ts` keeps workspaces from deleting each other's snapshots on btrfs.
- What a `COPY` line of the Dockerfile puts in `/opt/roamspace` reaches the workspaces that run, right after an update and without a restart. So each script
  has to work in a container with the image and the options of an older version. A program that goes on running, such as `screens serve` or `upkeep`,
  has to start anew by itself, and the older `screens tools` of an agent goes on beside the new service. All else there, such as Tailscale and
  Node, comes at the next start. All else in the image only reaches new workspaces, so put programs of roamspace, and settings that have to change with
  them, in `/opt/roamspace`. The `COPY` lines say where each file goes, so never move one in a `RUN`.
- Can a workspace that runs not do without a change, such as a new option of the container, or a script that needs something from the new image? Then raise
  `NEEDS` in `src/Containers.ts`. All workspaces then have to restart, so look first if the script can do without. Did you change how a container is made?
  Then `test/tidy.test.ts` asks this, and says which new value `OPTIONS` there gets.
- `test/relay.test.ts` and `test/away.test.ts` run in parts at the same time (`test/part.ts`). So a test there uses
  nothing outside its own folder.
- GitHub's machines can stand still for seconds. So a test waits until something is there (`until`, for five minutes at most), and not
  for a fixed time. A stand-in holds until the test says so with a file, instead of a `sleep`. A test with a clock of its own beside
  real files moves it with `test/clock.ts`.
- roamspace is unofficial. Use the names T3 Code and T3 Connect only to say what it works with, and never
  their logos.
- When a T3 Code update breaks the check: find what changed in pingdotgg/t3code, support the old and the
  new version where possible, bump `TESTED_T3` in `src/t3.ts` and its hash in `src/image.ts`, and open a pull request.
  Never publish a release or merge without the owner.
- **The merge of a new version in `package.json` is the release.** After all tests on `main`, CI makes the tag and publishes the program with its
  notes. So only the owner merges that, and nobody pushes a tag. Did that run fail? Start its failed jobs again. Does it need a change?
  Then that gets the next version, because only the commit with a new version is released.
