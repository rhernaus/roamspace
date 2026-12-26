# Working on roamspace

- `src/t3.ts` holds every assumption about T3 Code's insides. Add new ones only there, with a check in
  `test/compat.sh` that fails without it.
- `src/Host.ts` decides ownership. A change there needs a test in `test/Host.test.ts`, which repeats
  scenarios with a crash at every step.
- `src/Containers.ts` (`lend`) and `image/lent.sh` keep others out of a machine that lends. A change there needs a
  check in `test/lent.test.ts`, which `test/compat.sh` runs with a real container.
- Agents are root in their container. `rights` in `src/Containers.ts` is what keeps them off the machine. Never add
  SYS_ADMIN or `--privileged` there, and never let the service run something from a container with more rights than that.
  A change there, or in `image/as-root.sh`, needs a check in `test/workspace.test.ts`, which `test/compat.sh` runs too.
- A workspace has a disk of its own: `system` is `/` and `state` is `/state`. Every file in it is saved, so never add a list of
  files that are kept or left out. `test/disk.test.ts` moves one with real Podman, btrfs and restic, also one from before 0.18.0.
- Snapshots on btrfs (`src/Contents.ts`) have their tests in `test/snapshot.test.ts`. `test/snapshot.sh` runs them on a
  real disk, which needs root. GitHub does that for each pull request. `protect` keeps workspaces from deleting each
  other's files there.
- What is in `/opt/roamspace` in the image reaches each workspace at its next start. All else in the image only reaches new ones, so
  put programs of roamspace, and settings that have to change with them, in there.
- Run `pnpm check`, `pnpm test`, and `RESTIC=<restic 0.18.1> test/disk.sh test/compat.sh <T3 Code version>` (needs Docker, Podman, and
  root for a btrfs disk).
- `test/relay.test.ts` and `test/away.test.ts` run in parts at the same time (`test/part.ts`). So a test there uses
  nothing outside its own folder, or it is `alone`. Only relay has a run for that, in `vitest.config.ts`.
- roamspace is unofficial. Use the names T3 Code and T3 Connect only to say what it works with, and never
  their logos.
- When a T3 Code update breaks the check: find what changed in pingdotgg/t3code, support the old and the
  new version where possible, bump `TESTED_T3` and its hash in `src/image.ts`, and open a pull request.
  Never publish a release or merge without the owner.
