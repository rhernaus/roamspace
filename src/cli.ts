import { spawnSync } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { getRawAsset, isSea } from "node:sea";

import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import packageJson from "../package.json" with { type: "json" };
import { money } from "./agents.ts";
import { CAP_CURRENCY, spentIn } from "./budget.ts";
import { codeSecretFrom, ENV_NAME, isLogin, type Login, siteFrom, type Value } from "./secrets.ts";
import type { Offer } from "./clouds.ts";
import { sizeIn } from "./disk.ts";
import { judge, show } from "./doctor.ts";
import { isNewer, newest, notesOf } from "./update.ts";
import { UpdateError, updateOthers } from "./updates.ts";
import { LOCAL } from "./Containers.ts";
import type { WorkspaceHost, WorkspaceStatus } from "./Host.ts";
import { describeImage, imageForT3 } from "./image.ts";
import { type AllSaid, clockTime, hear, isGone, lastSave, noNews, notSaved, SAYS, whereIs, withoutCopy } from "./machines.ts";
import { OWN, SILENT_MS, whyNot } from "./pool.ts";
import { CLOUDS } from "./providers.ts";
import { problemOfRental, type Rental } from "./Rentals.ts";
import { notThere, placeOf, someOf } from "./saved.ts";
import { type CopyState, EVERY, type Every, isInCopy, wrongWithCopy } from "./copying.ts";
import { type Save, shortId, sizeOf } from "./Saves.ts";
import * as ProcessRunner from "./ProcessRunner.ts";
import * as WorkspaceMachine from "./Machine.ts";
import { WorkspaceStorage } from "./Records.ts";
import { CANCEL, TAKEN_BACK, tellNews, whenQuiet } from "./restarts.ts";
import { isStep, makeShow, step, Steps } from "./steps.ts";
import { TESTED_T3 } from "./t3.ts";
import { type Keep, KEEP } from "./thinning.ts";

const nameArgument = Argument.String("name").pipe(
  Argument.withDescription("Workspace name: lowercase letters, digits and dashes."),
);
const homeFlag = {
  home: Flag.String("home").pipe(
    Flag.withDescription("Folder with this machine's workspaces. Default: ~/.roamspace"),
    Flag.optional,
  ),
};
const t3Flag = Flag.String("t3").pipe(Flag.withMetavar("version"));
const CONTINUE_FLAG = "continue-from-last-save";
const dockerFlag = Flag.Boolean("docker");
const devicesFlag = Flag.Boolean("devices");
const localFlag = Flag.String("local").pipe(Flag.withMetavar("folder"));
const timeZoneFlag = Flag.String("time-zone").pipe(Flag.withMetavar("zone"));

const usage = (message: string) =>
  Effect.fail(new CliError.UserError({ cause: "workspace", userMessage: message }));

const checkName = (name: string) =>
  /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u.test(name)
    ? Effect.void
    : usage("Use 1 to 40 lowercase letters, digits and dashes for the name.");

/** With the right capitals, which files in the workspace have too. Undefined if there is none. */
const findTimeZone = (zone: string): string | undefined => {
  try {
    const found = new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
    // Also offsets such as +01:00 are found, but mean something else in TZ.
    return /^[A-Za-z]/u.test(zone) && /^[A-Za-z]/u.test(found) && found !== "Etc/Unknown" ? found : undefined;
  } catch {
    return undefined;
  }
};
const timeZoneIn = (flag: Option.Option<string>) => {
  if (Option.isNone(flag)) return Effect.succeed(undefined);
  const zone = findTimeZone(flag.value);
  return zone === undefined
    ? usage(`${flag.value} is not a time zone. Use a name such as Europe/Amsterdam.`)
    : Effect.succeed(zone);
};

const withMachine = Effect.fn("cli.withMachine")(function* <A, E extends Error, R>(
  flags: { readonly home: Option.Option<string> },
  use: (machine: WorkspaceMachine.WorkspaceMachine["Service"]) => Effect.Effect<A, E, R>,
) {
  const home = NodePath.resolve(
    Option.getOrElse(
      flags.home,
      () => process.env.ROAMSPACE_HOME || NodePath.join(NodeOS.homedir(), ".roamspace"),
    ),
  );
  return yield* WorkspaceMachine.WorkspaceMachine.pipe(
    Effect.flatMap(use),
    Effect.provideService(Steps, makeShow(isTerminal(), (line) => console.log(line))),
    // Refusals and unreachable machines are expected. Print the message, not a stack.
    Effect.mapError((cause) => new CliError.UserError({ cause, userMessage: cause.message })),
    Effect.provide(
      WorkspaceMachine.layer({ home }).pipe(Layer.provideMerge(ProcessRunner.layer)),
    ),
  );
});

const readFile = Effect.fn("cli.readFile")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file);
});

const readStorage = (file: string) =>
  Effect.flatMap(readFile(file), Schema.decodeEffect(Schema.fromJsonString(WorkspaceStorage)));

const WAS_COPY = "This was a copy that this machine made, so that one is no copy anymore. Make a new one with: roamspace storage add <name> --to <folder>";
const setupCommand = Command.make("setup", {
  ...homeFlag,
  storage: Flag.String("storage").pipe(
    Flag.withDescription(
      "Keep your workspaces in an S3 bucket: a JSON file with endpoint, bucket, prefix, region, accessKeyId and secretAccessKey. Default: on this machine.",
    ),
    Flag.optional,
  ),
  login: Flag.String("login").pipe(
    Flag.withDescription(
      "File of NAME=value lines with your agents' API keys, such as ANTHROPIC_API_KEY. Stays on this machine and out of saves.",
    ),
    Flag.optional,
  ),
  to: Flag.String("to").pipe(
    Flag.withMetavar("folder"),
    Flag.withDescription("The saves are in this folder, such as a copy on a disk that you connected. It stays there, and becomes the storage."),
    Flag.optional,
  ),
  saveKey: Flag.String("save-key").pipe(
    Flag.withDescription(
      "File with the key an earlier setup printed, to open existing saves when no other machine is left.",
    ),
    Flag.optional,
  ),
  dns: Flag.String("dns").pipe(
    Flag.withDescription("DNS server for workspaces. Repeat for more."),
    Flag.atLeast(0),
  ),
  disk: Flag.String("disk").pipe(
    Flag.withMetavar("size"),
    Flag.withDescription(
      "Also make the disk with btrfs that workspaces need, in a file of this size, such as 100G. It shows its commands and asks first. Also for a machine that you added.",
    ),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(Flag.withDescription("Make that disk without asking first."), Flag.withDefault(false)),
}).pipe(
  Command.withDescription(
    "Set up the first machine. It keeps the saves of all your workspaces, unless you name an S3 bucket. Run once, on one machine.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        if (Option.isSome(flags.to) && Option.isSome(flags.storage)) return yield* usage("Use --to or --storage, and not both.");
        const size = Option.map(flags.disk, sizeIn);
        if (Option.isSome(size) && size.value === undefined) return yield* usage(`${Option.getOrThrow(flags.disk)} is not a size. Use one such as 100G.`);
        const disk = Option.isNone(size) ? null : yield* machine.planDisk(size.value!);
        if (disk !== null) {
          yield* Console.log(`This makes a disk with btrfs for your workspaces, in a new file. That takes its room at once. After the setup, it runs:\n\n${disk.commands.map((one) => `  ${one}`).join("\n")}\n`);
          if (!(yield* confirm("Go on?", flags.yes))) return;
        }
        const storage = Option.isNone(flags.storage)
          ? null
          : yield* readStorage(flags.storage.value);
        const { name, saveKey, first, keeps, wasCopy } = yield* machine.setup({
          storage,
          ...(Option.isNone(flags.to) ? {} : { folder: NodePath.resolve(flags.to.value) }),
          saveKey: Option.isSome(flags.saveKey)
            ? (yield* readFile(flags.saveKey.value)).trim()
            : null,
          login: Option.isSome(flags.login) ? yield* readFile(flags.login.value) : null,
          dns: flags.dns,
          taken: [],
        });
        const tellReady = Effect.flatMap(machine.lacks, (lacks) =>
          Console.log(
            lacks.length === 0
              ? `✓ ${name} is ready for workspaces.`
              : `✓ ${name} is set up. It cannot run workspaces yet. For that:\n${lacks.map((one) => `  - ${one}`).join("\n")}`,
          ),
        );
        yield* disk === null ? tellReady : Console.log(`✓ ${name} is set up.`);
        if (keeps !== null)
          yield* Console.log(
            `\nIt keeps the saves of all your workspaces, in ${keeps}. So leave this machine on, and make a copy on another disk, or better on another machine:\n  roamspace storage add <name> --to <folder>`,
          );
        if (wasCopy) yield* Console.log(`\n${WAS_COPY}`);
        if (first && Option.isNone(flags.saveKey)) {
          yield* Console.log(
            `\nOld saves are deleted by themselves. Each workspace keeps ${describeKeep(KEEP)}. To keep all: roamspace thin --off. To choose something else: roamspace thin --help`,
          );
          const warning = "Without it nobody can open your saves, and it cannot be recovered";
          // What an agent or a script runs ends up in a transcript.
          yield* Console.log(
            process.stdout.isTTY
              ? `\nSave this key somewhere safe. ${warning}:\n  ${saveKey}`
              : `\nYour save key is in ${machine.saveKeyFile}. Copy it somewhere safe. ${warning}.`,
          );
        }
        // The other machines hear from it how this one is, also if it only keeps the storage.
        if (disk === null) return yield* machine.ensureService;
        yield* Console.log("\nNow the disk:");
        yield* machine.makeDisk(disk);
        yield* tellReady;
        if (disk.names.length > 0) yield* Console.log(`\nStart what you released:\n${disk.names.map((one) => `  roamspace start ${one}`).join("\n")}`);
        if (disk.old !== null) yield* Console.log(`\nThe files of before are in ${disk.old}. What to look at before you delete that:\n  https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#a-disk-with-btrfs`);
        yield* machine.ensureService;
      }),
    ),
  ),
);

/** Which of them it gets differs for each machine. */
const tellDevices = Effect.fn("cli.tellDevices")(function* (host: WorkspaceHost["Service"], name: string) {
  const { found, problems } = yield* host.devices;
  // It starts without them if the engine refuses one.
  const there = yield* host.exec(name, ["sh", "-c", "[ ! -e /dev/kvm ] || echo KVM; [ ! -e /dev/dri ] || echo GPU; [ ! -e /dev/nvidiactl ] || echo NVIDIA"]);
  const got = found.filter((one) => there.split("\n").includes(one));
  return [
    got.length === 0 ? "It gets no devices here." : `It can use this machine's ${got.join(" and ")}.`,
    ...(got.length < found.length
      ? [`The container engine refused ${found.filter((one) => !got.includes(one)).join(" and ")}, so it started without. The lines above say why.`]
      : found.length === 0 && problems.length === 0
        ? ["This machine has no KVM and no GPU."]
        : []),
    ...problems,
  ].join("\n");
});

/** The folder here that it has at `/state/local`, and how large that is. */
const localOf = Effect.fn("cli.localOf")(function* (host: WorkspaceHost["Service"], name: string) {
  const folder = yield* host.localFolder(name);
  if (folder === undefined) return undefined;
  const bytes = yield* host.measure(folder);
  return { folder, size: bytes === undefined ? "files that take long to count" : sizeOf(bytes) };
});
/** Before it leaves this machine. */
const tellStays = Effect.fn("cli.tellStays")(function* (host: WorkspaceHost["Service"], name: string) {
  const stays = yield* localOf(host, name);
  if (stays !== undefined) yield* Console.log(`${LOCAL} stays on this machine, and is in no save: ${stays.size} in ${stays.folder}. On another machine, ${name} has another folder there.`);
});

/** Only who asks for it by name gets an error, and then before anything changes. */
const mustHaveDocker = (host: WorkspaceHost["Service"], flag: Option.Option<boolean>) =>
  Option.getOrElse(flag, () => false) ? host.prepareDocker : Effect.void;
/** The workspace works already. What goes wrong later is in `roamspace list`. */
const tellDocker = (host: WorkspaceHost["Service"], name: string) =>
  Effect.catch(Effect.asVoid(host.docker(name)), ({ message }) => Console.log(`\nWarning: Docker does not work in it, and all else does. ${message}`));

const createCommand = Command.make("create", {
  ...homeFlag,
  name: nameArgument,
  t3: t3Flag.pipe(
    Flag.withDescription("T3 Code release to run. The default is the one that this version was tested with."),
    Flag.withDefault(TESTED_T3),
  ),
  image: Flag.String("image").pipe(
    Flag.withDescription(
      "Your own image instead, made from the one roamspace builds. Every machine must be able to pull it.",
    ),
    Flag.optional,
  ),
  docker: dockerFlag.pipe(
    Flag.withDescription("Let agents run containers in it, with docker and docker compose. This is the default. --no-docker leaves it out."),
    Flag.optional,
  ),
  devices: devicesFlag.pipe(
    Flag.withDescription("Let agents use KVM and the GPU of the machine where it runs, for Android emulators and VMs."),
    Flag.withDefault(false),
  ),
  local: localFlag.pipe(
    Flag.withDescription(`Give it this folder of the machine at ${LOCAL}, for large files. It stays after a restart, but is in no save and does not move along.`),
    Flag.optional,
  ),
  timeZone: timeZoneFlag.pipe(
    Flag.withDescription("Its time zone, such as Europe/Amsterdam, also for scheduled tasks. Default: this machine's."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Create an empty workspace and run it on this machine."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        yield* checkName(flags.name);
        const timeZone =
          (yield* timeZoneIn(flags.timeZone)) ?? findTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone);
        yield* machine.ensureService;
        const host = yield* machine.host;
        const image = Option.getOrElse(flags.image, () => imageForT3(flags.t3));
        const local = Option.getOrUndefined(Option.map(flags.local, (folder) => NodePath.resolve(folder)));
        yield* mustHaveDocker(host, flags.docker);
        yield* host.start({ name: flags.name, create: { image, docker: Option.getOrElse(flags.docker, () => true), devices: flags.devices, local, ...(timeZone === undefined ? {} : { timeZone }) } });
        yield* Console.log(
          `✓ ${flags.name} is running here, with ${describeImage(image)}.${flags.devices ? `\n${yield* tellDevices(host, flags.name)}` : ""}${local === undefined ? "" : `\n${sayLocal(local)}`}\n\nReach it from your devices with:\n  roamspace connect ${flags.name} --for you@example.com   (T3 Connect)\n  roamspace connect ${flags.name} --tailscale             (your tailnet)${(yield* machine.hasApiKeys) ? "" : "\n\nThen sign in to your agents in T3 Code, under Settings → Providers."}`,
        );
        yield* tellDocker(host, flags.name);
      }),
    ),
  ),
);

const sayLocal = (folder: string) => `Its ${LOCAL} is ${folder} on this machine. That is in no save, and does not move along.`;
const tellRunning = (host: WorkspaceHost["Service"], name: string) =>
  Effect.gen(function* () {
    const { record } = yield* host.status(name);
    yield* Console.log(`✓ ${name} is running here${record ? `, with ${describeImage(record.image)}` : ""}.`);
    if (record?.devices === true) yield* Console.log(yield* tellDevices(host, name));
    const folder = record?.local === true ? yield* host.localFolder(name) : undefined;
    if (folder !== undefined) yield* Console.log(sayLocal(folder));
  });

const interruptFlag = Flag.Boolean("interrupt").pipe(
  Flag.withDescription(
    "Restart it also if an agent is busy. T3 Code tries to continue the turn afterwards, but commands that run are cut off.",
  ),
  Flag.withDefault(false),
);

const waitFlag = Flag.Boolean("wait").pipe(
  Flag.withDescription("If an agent is busy, wait until none is, and then do it at once. Ctrl-C ends the waiting, and changes nothing."),
  Flag.withDefault(false),
);
/** With `--wait`, does it as soon as no agent is busy, and says what it waits for. Not each time that one of many agents starts or ends. */
const orWait = <A, E>(wait: boolean, host: Pick<WorkspaceHost["Service"], "busy">, name: string, act: Effect.Effect<A, E>, onlyT3 = false) =>
  wait ? whenQuiet({ busy: (one) => host.busy(one, { onlyT3 }) }, name, act, tellNews((text, isFirst) => Console.log(`${isFirst ? `Waiting until no agent in ${name} is busy. Ctrl-C ends that, and changes nothing.\n` : ""}  ${text}`))) : act;

/** Says what going back changes, and asks. */
const agreesToGoBack = Effect.fn("cli.agreesToGoBack")(function* (name: string, to: Save, { record }: WorkspaceStatus, yes: boolean) {
  const isReleased = record?.state === "saved";
  yield* Console.log(
    [
      `This takes all of ${name} back to ${clockTime(to.at)}${to.note === undefined ? "" : ` (${to.note})`}: ${to.whole ? "the system, files, databases, sign-ins and threads" : "the files of /state, sign-ins and threads, with a new system"}.`,
      `Messages and work from after that are then not in it. They are ${isReleased ? "in its last save" : "first saved"}, so you can return to them.`,
      ...(record?.docker === false ? [] : ["Docker's containers and images go, and are in no save. Its volumes are."]),
    ].join("\n"),
  );
  return yield* confirm("Go back?", yes);
});

const startCommand = Command.make("start", {
  ...homeFlag,
  name: nameArgument,
  continueFromLastSave: Flag.Boolean(CONTINUE_FLAG).pipe(
    Flag.withDescription(
      "The machine that has it is lost. Continue here from its last save, without its later work.",
    ),
    Flag.withDefault(false),
  ),
  image: Flag.String("image").pipe(
    Flag.withDescription("Switch to your own image."),
    Flag.optional,
  ),
  t3: t3Flag.pipe(
    Flag.withDescription("Switch to another T3 Code release, for example to update it. T3 Code is then away for some seconds, and all else in the workspace goes on."),
    Flag.optional,
  ),
  docker: dockerFlag.pipe(
    Flag.withDescription("Turn containers inside it off with --no-docker, or on again."),
    Flag.optional,
  ),
  devices: devicesFlag.pipe(
    Flag.withDescription("Let agents use KVM and the GPU of its machine, or not anymore with --no-devices."),
    Flag.optional,
  ),
  local: localFlag.pipe(
    Flag.withDescription(`Give it this folder of the machine at ${LOCAL}, for large files, or another one than before. It stays after a restart, but is in no save and does not move along.`),
    Flag.optional,
  ),
  noLocal: Flag.Boolean("no-local").pipe(Flag.withDescription("Take that folder away from it. What is in the folder stays on the machine."), Flag.withDefault(false)),
  timeZone: timeZoneFlag.pipe(
    Flag.withDescription("Change its time zone, such as Europe/Amsterdam, also for scheduled tasks."),
    Flag.optional,
  ),
  save: Flag.String("save").pipe(
    Flag.withMetavar("id"),
    Flag.withDescription("Take the whole workspace back to this older save. It first saves how it is now. `roamspace restore <workspace>` shows the saves."),
    Flag.optional,
  ),
  before: Flag.String("before").pipe(
    Flag.withMetavar("time"),
    Flag.withDescription('The same, to the newest save before this time, such as "2026-12-20 15:00", yesterday or "3 hours ago". In the time zone of this machine.'),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(Flag.withDescription("Go back without asking first. Required from a script."), Flag.withDefault(false)),
  wait: waitFlag,
  interrupt: interruptFlag,
}).pipe(
  Command.withDescription("Run a saved workspace on this machine, or take one back to an older save. Or change the T3 Code version, image, Docker, devices, folder for large files or time zone of one that runs here."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        yield* checkName(flags.name);
        const timeZone = yield* timeZoneIn(flags.timeZone);
        const which = yield* saveIn(flags);
        if (flags.wait && flags.interrupt) return yield* usage("Use --wait or --interrupt, not both.");
        if (flags.noLocal && Option.isSome(flags.local)) return yield* usage("Use --local or --no-local, not both.");
        const local = flags.noLocal ? (false as const) : Option.getOrUndefined(Option.map(flags.local, (folder) => NodePath.resolve(folder)));
        if (which !== undefined && flags.continueFromLastSave) return yield* usage(`First continue it with --${CONTINUE_FLAG}, and then go back.`);
        yield* machine.ensureService;
        const host = yield* machine.host;
        const before = yield* host.status(flags.name);
        const back = which === undefined ? undefined : yield* host.pick(flags.name, which);
        const image = Option.getOrUndefined(Option.orElse(flags.image, () => Option.map(flags.t3, imageForT3)));
        const isSame = Option.isNone(flags.docker) && Option.isNone(flags.devices) && local === undefined && Option.isNone(flags.timeZone);
        if (back === undefined && image === undefined && isSame && before.owned && before.container === "running")
          return yield* Console.log(
            `${flags.name} runs here already. To restart it:\n  roamspace restart ${flags.name}`,
          );
        yield* mustHaveDocker(host, flags.docker);
        if (back !== undefined && !(yield* agreesToGoBack(flags.name, back, before, flags.yes))) return;
        const start = host.start({
          name: flags.name,
          save: back?.id,
          continueFromLastSave: flags.continueFromLastSave,
          image,
          docker: Option.getOrUndefined(flags.docker),
          devices: Option.getOrUndefined(flags.devices),
          local,
          timeZone,
          interrupt: flags.interrupt,
        });
        // Building an image takes minutes. Then nobody has to wait for that once it is quiet.
        const isHere = flags.wait && before.owned && before.record?.state === "active";
        if (isHere) yield* image === undefined ? host.prepareFor(flags.name, before.record) : host.prepare(image);
        const onlyT3 = isHere && back === undefined && isSame && (yield* host.canRestartT3(flags.name, image));
        const started = yield* orWait(flags.wait, host, flags.name, start, onlyT3);
        yield* tellRunning(host, flags.name);
        if (started.onlyT3 === true) yield* Console.log("  Only T3 Code restarted, and all else in it went on.");
        if (back !== undefined && started.before !== undefined) {
          const until = shortId(started.before);
          yield* Console.log(
            [
              `It is as it was on ${clockTime(back.at)}. Turns that ran then do not go on by themselves: tell the agent what to do.`,
              ...(before.record?.docker === false ? [] : ["Start your containers again, such as with `docker compose up -d`."]),
              `Was this a mistake? What it was until now is save ${until}: roamspace start ${flags.name} --save ${until}`,
              `Get only a file from after it: roamspace restore ${flags.name} <path> --save ${until} --to <folder>`,
            ].join("\n"),
          );
        }
        if (started.continuedFrom !== null)
          yield* Console.log(
            `\nIt continues from the last save. If ${started.continuedFrom} comes back, it stops its copy and keeps that copy's files. If it also had the storage of all, it first hears where that is now.\n\nThis copy has no address yet, because the old one may still answer there. To give it one:\n  1. Remove ${flags.name} from T3 Connect in the app, or from your Tailscale machines. Skipping this leaves both copies reachable.\n  2. Run \`roamspace connect ${flags.name}\` again with --for or --tailscale.\n  3. If a device still shows it as offline, press Reconnect.`,
          );
        yield* tellDocker(host, flags.name);
      }),
    ),
  ),
);

/** The service ends them when the workspace stops here. */
const extraOf = (machine: WorkspaceMachine.WorkspaceMachine["Service"], name: string) =>
  Effect.map(machine.rentals, (all) => all.filter((one) => one.name === name));
const tellEnded = (extra: ReadonlyArray<Rental>) =>
  extra.length === 0
    ? Effect.void
    : Console.log(`  Its extra machines end too: ${extra.map(({ label }) => label).join(", ")}.`);

const releaseCommand = Command.make("release", {
  ...homeFlag,
  name: nameArgument,
  wait: waitFlag,
}).pipe(
  Command.withDescription("Save a workspace, stop it here, and let any of your machines run it."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        yield* checkName(flags.name);
        const extra = yield* extraOf(machine, flags.name);
        const host = yield* machine.host;
        yield* tellStays(host, flags.name);
        yield* orWait(flags.wait, host, flags.name, host.release(flags.name));
        yield* Console.log(`✓ ${flags.name} is saved and released.`);
        yield* tellEnded(extra);
      }),
    ),
  ),
);

const restartCommand = Command.make("restart", {
  ...homeFlag,
  name: nameArgument,
  wait: waitFlag,
  interrupt: interruptFlag,
  cancel: Flag.Boolean("cancel").pipe(
    Flag.withDescription("Take back a restart that waits until no agent is busy, after an update or because an agent asked for it. Nothing restarts."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Stop a workspace and start it again here, on the image of this roamspace version. To change T3 Code, use `start --t3`.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name, wait, interrupt, cancel } = flags;
        yield* checkName(name);
        if (wait && interrupt) return yield* usage("Use --wait or --interrupt, not both.");
        if (cancel && (wait || interrupt)) return yield* usage("Use --cancel without --wait and --interrupt.");
        if (!cancel) yield* machine.ensureService;
        const host = yield* machine.host;
        const status = yield* host.status(name);
        if (yield* doneThere(machine, status)) return;
        if (cancel) {
          const { record, owned } = status;
          if (isGone(record)) return yield* usage(`There is no workspace named ${name}. See all with \`roamspace list\`.`);
          if (record?.state === "active" && !owned) return yield* usage(`${name} is on ${record.machine}. Run this there.`);
          const how = yield* machine.cancelRestart(name, record?.epoch);
          return yield* how === "begun" ? usage(CANCEL.begun(name)) : Console.log(CANCEL[how](name));
        }
        // Building an image takes minutes. Then nobody has to wait for that once it is quiet.
        if (wait && status.owned && status.record?.state === "active") yield* host.prepareFor(name, status.record);
        const restart = Effect.gen(function* () {
          // Someone can have released it while this waited.
          if ((yield* host.status(name)).record?.state === "saved")
            return yield* usage(`${name} is not running. Start it with \`roamspace start ${name}\`.`);
          yield* host.start({ name, restart: true, interrupt });
        });
        yield* orWait(wait, host, name, restart);
        yield* tellRunning(host, name);
        yield* tellDocker(host, name);
      }),
    ),
  ),
);

const deleteOldCopies = Effect.fn("cli.deleteOldCopies")(function* (
  host: WorkspaceHost["Service"],
  { name, yes, force }: { readonly name: string; readonly yes: boolean; readonly force: boolean },
) {
  const { copies, frees } = yield* host.oldCopies(name);
  if (copies.length === 0) return yield* Console.log(`This machine has no old copies of ${name}.`);
  const isAllSaved = copies.every(({ saved }) => saved);
  yield* Console.log(
    [
      `Old copies of ${name} on this machine:`,
      ...copies.map(({ directory, saved }) => `  ${directory}\n    ${saved ? "All its work is in the saves." : "It can have work that is in NO save."}`),
      `${frees === undefined ? "This machine cannot tell how much room that frees." : `Without them, at least ${sizeOf(frees)} more is free.`} The workspace itself and its saves stay.`,
      "What its Docker has on this machine stays too: images, and volumes from before 0.20.0 that wait until it starts here again.",
    ].join("\n"),
  );
  if (yes && !isAllSaved && !force)
    return yield* usage("Nothing was deleted, because of the work that can be in no save. If you do not need it, add --force.");
  if (!(yield* confirm(isAllSaved ? "Delete them?" : "Delete them, with the work that is in no save?", yes, "nothing was deleted"))) return;
  yield* host.removeCopies(name, copies);
  yield* Console.log("✓ The old copies are gone.");
});

const deleteCommand = Command.make("delete", {
  ...homeFlag,
  name: nameArgument,
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Delete without asking. Required from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      "Also delete it if the machine that has it is lost, if its threads are unreadable, or if it cannot start and has an unfinished turn.",
    ),
    Flag.withDefault(false),
  ),
  oldCopies: Flag.Boolean("old-copies").pipe(
    Flag.withDescription(
      "Only delete what this machine still has of it after it moved away or was continued elsewhere. The workspace and its saves stay.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Delete a workspace: its threads, its files and all its saves. Or only its old copies on this machine."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name, force } = flags;
        yield* checkName(name);
        const host = yield* machine.host;
        if (flags.oldCopies) return yield* deleteOldCopies(host, flags);
        const planned = yield* host.planRemoval({ name, force });
        const { scope, record, kept } = planned;
        const what = {
          files: `This removes only the old files that this machine still has of a deleted ${name}.`,
          rest: `The deletion of ${name} was interrupted. This finishes it.`,
          everything: `This deletes ${name} for good: its threads, its code, uncommitted work included, and all its saves.\n${record.state === "active" ? `It is on ${record.machine}.` : "It is not running."} Last save: ${lastSave(record)}.`,
        }[scope];
        const unsaved = kept.map(
          (directory) => `It also deletes work here that is in no save: ${directory}`,
        );
        yield* Console.log([what, ...unsaved].join("\n"));
        if (!(yield* confirm(`Delete ${name}?`, flags.yes, "nothing was deleted"))) return;
        // Each has its own question, because someone can have put other files there.
        const large = yield* localOf(host, name);
        const alsoLarge =
          large !== undefined && !flags.yes && (yield* agrees(`Also delete its ${LOCAL}? That is ${large.size} in ${large.folder} on this machine, and in no save.`, false));
        yield* host.remove({ name, force, planned });
        yield* (yield* machine.relay).forget(name);
        if (alsoLarge) yield* host.erase(large.folder);
        if (large !== undefined && NodeFS.existsSync(large.folder))
          yield* Console.log(`What it had at ${LOCAL} is still on this machine: ${large.folder}. To delete that too: podman unshare rm -rf ${quote(large.folder)}`);
        if (scope === "files") return yield* Console.log("✓ The old files are gone.");
        yield* Console.log(
          `✓ ${name} is deleted.\n\nIf you connected it, also remove it from T3 Connect in the app or from your Tailscale machines.\nAnother machine that ran it keeps its old files until you run this there too.`,
        );
      }),
    ),
  ),
);

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const SSH = ["-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", "-o", "ConnectTimeout=15"];
const runOn = Effect.fn("cli.runOn")(function* (
  target: string,
  command: string,
  stdin?: ProcessRunner.ProcessInput["stdin"],
) {
  if (target.startsWith("-")) return yield* usage(`${target} is not an SSH host.`);
  const runner = yield* ProcessRunner.ProcessRunner;
  const tell = yield* Steps;
  const result = yield* runner.run({
    command: "ssh",
    args: [...SSH, target, command],
    lines: (line) => {
      if (isStep(line)) tell?.(`  ${line}`);
      return true;
    },
    // Building an image or fetching a large save takes as long as it takes. SSH itself notices a lost connection.
    timeout: Duration.infinity,
    ...(stdin === undefined ? {} : { stdin }),
  });
  if (result.code !== 0)
    return yield* usage(
      // SSH's own code, for all that goes wrong before the command runs.
      `${target} ${result.code === 255 ? "does not answer" : "answered"}: ${(result.stderr.trim() || result.stdout.trim()).slice(-600) || `exit code ${result.code}`}`,
    );
  return result.stdout.trim();
});

const on = (peer: Peer, ...args: ReadonlyArray<string>) => runOn(peer.target, [peer.command, ...args.map(quote)].join(" "));
type Peer = { readonly target: string; readonly command: string };
/** The same, but with what it prints there on this screen. Gives its exit code. */
const showOn = Effect.fnUntraced(function* (peer: Peer, ...args: ReadonlyArray<string>) {
  // With a terminal of its own there, a question and Ctrl-C work as they do here.
  const isAsked = isTerminal();
  const runner = yield* ProcessRunner.ProcessRunner;
  return yield* runner.show({
    command: "ssh",
    args: [...SSH, ...(isAsked ? ["-t", "-o", "LogLevel=ERROR"] : []), peer.target, [peer.command, ...args.map(quote)].join(" ")],
    timeout: Duration.infinity,
    ...(isAsked ? { stdin: { caller: true } } : {}),
  });
});
const versionOf = (peer: Peer) => runOn(peer.target, `${peer.command} --version`).pipe(Effect.map((text) => /(\d+\.\d+\.\d+)\s*$/u.exec(text)?.[1] ?? "unknown"));
/** Another version may not know a command, or do it in another way. */
const mustBeSame = (name: string, peer: Peer) => Effect.flatMap(versionOf(peer), (there) => isSame(name, there));
const isSame = (name: string, there: string) =>
  there === version
    ? Effect.void
    : usage(`Nothing changed, because ${name} has roamspace ${there}, and this machine has ${version}. All your machines need the same version: roamspace update --all`);
/** What a machine says about itself. Older ones do not know the workspace. */
const askAbout = (peer: Peer, name?: string) =>
  on(peer, "about", ...(name === undefined ? [] : ["--for", name])).pipe(Effect.flatMap((reply) => Schema.decodeEffect(About)(reply.split("\n").at(-1) ?? "")));

/** What was typed after `roamspace`, without the folder, which is of this machine. */
const typed = Effect.map(Effect.flatMap(Stdio.Stdio, ({ args }) => args), (args) =>
  args.filter((one, i) => !/^--home(?:=|$)/u.test(one) && args[i - 1] !== "--home"),
);
/** Does what was typed on the machine that has the workspace. False if that is this one, or one that it cannot reach. */
const doneThere = Effect.fnUntraced(function* (machine: WorkspaceMachine.WorkspaceMachine["Service"], { name, record, owned }: WorkspaceStatus) {
  if (record?.state !== "active" || owned) return false;
  const peer = (yield* machine.peers)[record.machine];
  if (peer === undefined) return false;
  yield* mustBeSame(record.machine, peer).pipe(
    Effect.catch((error) => usage(`${name} is on ${record.machine}. Run this there. From here, it does not work: ${reasonOf(error)}`)),
  );
  yield* Console.log(`${name} is on ${record.machine}, so this runs there.`);
  process.exitCode = yield* showOn(peer, ...(yield* typed));
  return true;
});

const moveCommand = Command.make("move", {
  ...homeFlag,
  name: nameArgument,
  machine: Argument.String("machine").pipe(
    Argument.withDescription("A machine added with `roamspace machine add`, or this one."),
  ),
  wait: waitFlag,
}).pipe(
  Command.withDescription("Release a workspace, and start it on another of your machines. Its extra machines end."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name, machine: target } = flags;
        yield* checkName(name);
        const peers = yield* machine.peers;
        const to = peers[target];
        const host = yield* machine.host;
        const status = yield* host.status(name);
        const { record, owned } = status;
        if (to === undefined && target !== (yield* machine.name)) {
          // The machine that has it can know more of them.
          if (yield* doneThere(machine, status)) return;
          return yield* usage(
            `There is no machine named ${target}. Known: ${Object.keys(peers).join(", ") || "none"}.`,
          );
        }
        if (record === undefined) return yield* usage(`Nothing changed. ${status.silence}`);
        if (isGone(record)) return yield* usage(`There is no workspace named ${name}.`);
        const isActive = record.state === "active";
        if (isActive && record.machine === target && (owned || to !== undefined)) return yield* Console.log(`${name} is on ${target} already.`);
        const from = owned || !isActive ? undefined : peers[record.machine];
        if (isActive && !owned && from === undefined) return yield* usage(`${name} is on ${record.machine}. Run this there.`);

        // All that can go wrong or takes long, while the workspace goes on.
        yield* step(`Checking if ${target} can run ${name}`);
        if (from !== undefined) yield* mustBeSame(record.machine, from);
        if (to !== undefined) yield* mustBeSame(target, to);
        const lacks = to === undefined ? yield* machine.lacksFor(name) : (yield* askAbout(to, name)).lacks;
        if (lacks.length > 0)
          return yield* usage(`Nothing changed, because ${target} cannot run ${name} yet. For that:\n${lacks.map((one) => `  - ${one}`).join("\n")}\nThen try again.`);
        yield* host.mustBeChosen(name, record);
        yield* step(`Getting ${target} ready`);
        yield* to === undefined ? Effect.andThen(machine.ensureService, machine.prepareImage(record.image)) : on(to, "prepare", record.image);

        if (from !== undefined) {
          yield* step(`Stopping ${name} on ${record.machine}`);
          // It says there what it waits for, and which machines end.
          if ((yield* showOn(from, "release", name, ...(flags.wait ? ["--wait"] : []))) !== 0) return yield* usage(`${name} did not move. Solve that, and run this again.`);
        } else if (owned) {
          const extra = yield* extraOf(machine, name);
          yield* tellStays(host, name);
          yield* orWait(flags.wait, host, name, host.release(name));
          yield* Console.log("✓ Saved.");
          yield* tellEnded(extra);
        }
        yield* step(`Starting ${name} on ${target}`);
        const startOn = Effect.fnUntraced(function* (peer: Peer | undefined) {
          if (peer === undefined) yield* host.start({ name });
          else yield* on(peer, "start", name);
        });
        yield* startOn(to).pipe(
          Effect.tapError(() =>
            // Refused if it did start there and only the connection was lost.
            startOn(from).pipe(
              Effect.matchEffect({
                onSuccess: () => Console.error(`${name} is running ${from === undefined ? "here" : `on ${record.machine}`} again.`),
                onFailure: (error) =>
                  Console.error(`${name} did not start ${from === undefined ? "here" : `on ${record.machine}`} either. ${reasonOf(error)}`),
              }),
              Effect.when(Effect.succeed(isActive)),
            ),
          ),
          Effect.onInterrupt(() =>
            Console.error(`\n${name} is saved, and does not run where it was anymore. It can still start on ${target}: look with \`roamspace list\`. If it does not, run this again.`),
          ),
        );
        yield* Console.log(`✓ ${name} is running on ${target}.`);
        if (to === undefined) yield* tellDocker(host, name);
      }),
    ),
  ),
);

const waitForSave = Effect.fnUntraced(function* (
  machine: WorkspaceMachine.WorkspaceMachine["Service"],
  name: string,
) {
  const { hear, forget } = yield* machine.saveNow(name);
  yield* Console.log(`Saving ${name}. Ctrl-C stops only this waiting.`);
  const wait = Effect.gen(function* () {
    for (let seconds = 0; ; seconds += 1) {
      const answer = yield* hear;
      if (answer !== undefined) return answer;
      if (seconds === 60)
        yield* Console.log(
          "Still waiting. A large save can take long. If you just updated roamspace, first run `systemctl --user restart roamspace`.",
        );
      yield* Effect.sleep("1 second");
    }
  });
  const { until, problem } = yield* Effect.tap(wait, () => forget);
  if (problem !== null) return yield* usage(`${name} was not saved. ${problem}`);
  yield* Console.log(
    `✓ ${name} is saved, with the work until ${clockTime(until)}.`,
  );
});

const saveCommand = Command.make("save", {
  ...homeFlag,
  name: nameArgument,
}).pipe(
  Command.withDescription("Save a workspace now, and wait until that is done. The save has all work from before this command. It is also saved by itself: when its agents are done, about every five minutes while they work, and every half hour while they do not."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name } = flags;
        yield* checkName(name);
        const status = yield* (yield* machine.host).status(name);
        const { record, owned } = status;
        if (record === undefined) return yield* usage(`${name} was not saved. ${status.silence}`);
        if (isGone(record)) return yield* usage(`There is no workspace named ${name}.`);
        if (yield* doneThere(machine, status)) return;
        if (record.state === "saved") return yield* Console.log(`${name} does not run, so there is nothing new to save. Last save: ${lastSave(record)}.`);
        if (!owned) return yield* usage(`${name} is on ${record.machine}. Run this there.`);
        yield* waitForSave(machine, name);
      }),
    ),
  ),
);

/** In milliseconds. `date` knows many ways to say one, and the time zone. image/saves.mjs does the same. */
const timeIn = (text: string) =>
  Effect.suspend(() => {
    const { status, stdout } = spawnSync("date", [`--date=${text}`, "+%s"], { encoding: "utf8" });
    return status === 0 ? Effect.succeed(Number(stdout) * 1000) : usage(`${text} is not a time. Use one such as "2026-12-20 15:00", yesterday or "3 hours ago".`);
  });

/** Which save someone means. Undefined if they named none. */
const saveIn = Effect.fnUntraced(function* (flags: { readonly save: Option.Option<string>; readonly before: Option.Option<string> }) {
  const save = Option.getOrUndefined(flags.save);
  if (save !== undefined && !/^[0-9a-f]{8,64}$/u.test(save)) return yield* usage(`${save} is not the ID of a save.`);
  if (save !== undefined && Option.isSome(flags.before)) return yield* usage("Use --save or --before, not both.");
  const before = Option.isNone(flags.before) ? undefined : yield* timeIn(flags.before.value);
  return save === undefined && before === undefined ? undefined : { save, before };
});

const restoreCommand = Command.make("restore", {
  ...homeFlag,
  name: nameArgument,
  path: Argument.String("path").pipe(
    Argument.withDescription("A file or folder of the workspace, such as /etc/hosts. Without a slash at the start, it is in /state: workspaces/site/notes.md."),
    Argument.optional,
  ),
  to: Flag.String("to").pipe(
    Flag.withMetavar("folder"),
    Flag.withDescription("Put it in this folder on this machine. Without it, this only shows what there is."),
    Flag.optional,
  ),
  save: Flag.String("save").pipe(
    Flag.withMetavar("id"),
    Flag.withDescription("From this save. Without it, from the newest one that has it."),
    Flag.optional,
  ),
  before: Flag.String("before").pipe(
    Flag.withMetavar("time"),
    Flag.withDescription('From the newest save before this time that has it, such as "2026-12-20 15:00", yesterday or "3 hours ago". In the time zone of this machine.'),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Get a file or folder back from a save, or see its versions. Also of a workspace on another machine. Nothing in the workspace changes.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name } = flags;
        yield* checkName(name);
        const host = yield* machine.host;
        const line = (one: Save, more = "") => `  ${shortId(one.id)}  ${clockTime(one.at)}${more}${one.note === undefined ? "" : `  ${one.note}`}`;
        if (Option.isNone(flags.path)) {
          if ([flags.to, flags.save, flags.before].some(Option.isSome)) return yield* usage("Name the file or folder to restore.");
          const { saves } = yield* host.history(name);
          if (saves.length === 0) return yield* usage(`${name} has no save yet.`);
          return yield* Console.log(
            [
              `${name} has ${saves.length} saves.${saves.length > 20 ? " Some of them:" : ""}`,
              ...someOf(saves).map((one) => line(one)),
              `See what they have of a file or folder: roamspace restore ${name} <path>`,
              `Take the whole workspace back to one: roamspace start ${name} --save <id>`,
            ].join("\n"),
          );
        }
        const place = placeOf(flags.path.value);
        if ("problem" in place) return yield* usage(place.problem);
        const { file } = place;
        if (Option.isNone(flags.to)) {
          if (Option.isSome(flags.save) || Option.isSome(flags.before)) return yield* usage("Say where to put it, with --to <folder>.");
          const { saves, newest, versions, hasOlder } = yield* host.history(name, file);
          if (newest === undefined) return yield* usage(notThere(file, saves.length, hasOlder));
          const isFile = versions.length > 0;
          const shown = isFile
            ? versions.slice(0, 20).map((one) => line(one, `  ${sizeOf(one.size)}`))
            : someOf(saves.filter(({ at }) => at <= newest.at)).map((one) => line(one));
          return yield* Console.log(
            [
              isFile
                ? `Versions of ${file}, by the first save that has each:`
                : `The newest save with ${file} is the first one. Some that are older:`,
              ...shown,
              ...(versions.length > 20 || hasOlder ? ["  There are older ones too."] : []),
              `Get it with: roamspace restore ${name} ${quote(file)} --to <folder> [--save <id> | --before <time>]`,
            ].join("\n"),
          );
        }
        const which = yield* saveIn(flags);
        const folder = NodePath.resolve(flags.to.value);
        const target = NodePath.join(folder, NodePath.basename(file));
        if (NodeFS.lstatSync(target, { throwIfNoEntry: false }) !== undefined)
          return yield* usage(`${target} is there already. Choose another folder.`);
        const local = <A>(use: () => A) => Effect.try({ try: use, catch: (cause) => cause as Error });
        // It gets its name when it is whole, and never in place of something that came meanwhile.
        const part = yield* local(() => {
          NodeFS.mkdirSync(folder, { recursive: true });
          return NodeFS.mkdtempSync(NodePath.join(folder, ".roamspace-"));
        });
        const found = yield* Effect.ensuring(
          Effect.tap(host.bring({ name, file, ...which, directory: part, for: "owner" }), (found) =>
            local(() => {
              if (NodeFS.lstatSync(target, { throwIfNoEntry: false }) !== undefined) throw new Error(`${target} is there already now.`);
              const from = NodePath.join(part, NodePath.basename(file));
              const { mode } = NodeFS.lstatSync(from);
              // A folder that nobody may change cannot move either.
              if (found.kind === "folder") NodeFS.chmodSync(from, mode | 0o200);
              NodeFS.renameSync(from, target);
              if (found.kind === "folder") NodeFS.chmodSync(target, mode);
            }),
          ),
          host.erase(part),
        );
        yield* Console.log(`✓ ${target}\n  From the save of ${clockTime(found.at)} (${shortId(found.id)}).`);
      }),
    ),
  ),
);

const describeKeep = ({ days, daily, monthly }: Keep) =>
  [
    `all of the last ${days === 1 ? "day" : `${days} days`}`,
    ...(daily > days ? [`the last one of each day for ${daily} days`] : []),
    ...(monthly > 0 ? [`the last one of each month for ${monthly === 1 ? "a month" : `${monthly} months`}`] : []),
  ].join(", ");
const thinCommand = Command.make("thin", {
  ...homeFlag,
  days: Flag.Int("days").pipe(Flag.withDescription(`Keep all saves of so many days. ${KEEP.days} if you never said.`), Flag.optional),
  daily: Flag.Int("daily").pipe(
    Flag.withDescription(`Then keep the last save of each day, until so many days ago. ${KEEP.daily} if you never said, 0 for none.`),
    Flag.optional,
  ),
  monthly: Flag.Int("monthly").pipe(
    Flag.withDescription(`Then keep the last save of each month, until so many months ago. ${KEEP.monthly} if you never said, 0 for none.`),
    Flag.optional,
  ),
  off: Flag.Boolean("off").pipe(Flag.withDescription("Keep all saves from now on."), Flag.withDefault(false)),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription("Do not ask. Required from a script, where there is no prompt."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Choose which old saves stay, in all workspaces. The machine that has a workspace deletes the others every day. Without options, this shows your choice, and if it is carried out.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { off } = flags;
        const policy = yield* machine.policy;
        const now = yield* policy.read;
        const given = [flags.days, flags.daily, flags.monthly].some(Option.isSome);
        if (off && given) return yield* usage("Use --off alone.");
        if (off) {
          yield* policy.write(null);
          return yield* Console.log("✓ All saves stay from now on.");
        }
        const before = now ?? KEEP;
        const keep: Keep = {
          days: Option.getOrElse(flags.days, () => before.days),
          daily: Option.getOrElse(flags.daily, () => before.daily),
          monthly: Option.getOrElse(flags.monthly, () => before.monthly),
        };
        if (keep.days < 1 || keep.days > 3650 || keep.daily < 0 || keep.daily > 3650 || keep.monthly < 0 || keep.monthly > 1200)
          return yield* usage("Use 1 to 3650 for --days, 0 to 3650 for --daily, and 0 to 1200 for --monthly.");
        if (!given && now === null)
          return yield* Console.log(
            `All saves stay. To delete old ones every day, choose what to keep, such as:\n  roamspace thin --days ${KEEP.days} --daily ${KEEP.daily} --monthly ${KEEP.monthly}`,
          );
        yield* Console.log(`Each workspace ${given ? "will keep" : "keeps"} ${describeKeep(keep)}, and always the newest one.`);
        const host = yield* machine.host;
        const { workspaces, missing } = yield* host.all;
        if (missing !== null) return yield* usage(missing);
        // From the saves themselves, so this also shows when a machine does not do its work.
        yield* Effect.forEach(
          workspaces.filter(({ record }) => record !== undefined && !isGone(record)),
          (workspace) =>
            Effect.gen(function* () {
              const { name, owned, record } = workspace;
              const { saves, surplus } = yield* host.weighKeep(name, keep);
              const { wrong } = yield* machine.look(workspace);
              const problem = given ? undefined : (wrong.find(({ what }) => what === SAYS.saves)?.detail ?? noNews(workspace, yield* Clock.currentTimeMillis));
              const what = surplus === 0 ? "none to delete" : given ? `this deletes ${surplus} for good` : `${surplus} to delete at the next daily run`;
              yield* Console.log(
                `  ${name}: ${saves} saves, ${what}${owned || surplus === 0 ? "" : `, by ${record?.machine}`}${problem === undefined ? "" : `\n    problem: ${problem}`}`,
              );
            }),
          { concurrency: 4, discard: true },
        );
        if (!given) return;
        if (!(yield* confirm("Delete old saves like this?", flags.yes))) return;
        yield* policy.write(keep);
        yield* Console.log(
          "✓ Your machines start within some minutes, and then do this every day. To see if it is done: roamspace thin",
        );
      }),
    ),
  ),
);

const listCommand = Command.make("list", {
  ...homeFlag,
  name: Argument.String("name").pipe(Argument.withDescription("Only this workspace."), Argument.optional),
}).pipe(
  // What people type first.
  Command.withAlias("status"),
  Command.withDescription("Show if all is well: your workspaces and where they are, the machines that lend, the extra ones in use from here, what agents may rent, and how large the storage is."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const host = yield* machine.host;
        const only = Option.getOrUndefined(flags.name);
        if (only !== undefined) yield* checkName(only);
        // At the same time as the workspaces, which are shown first. The size can take some seconds, so it comes last.
        const said = yield* Effect.forkChild(Effect.orElseSucceed(machine.said, () => ({})));
        const rest =
          only === undefined
            ? {
                lenders: yield* Effect.forkChild(machine.lenders),
                spending: yield* Effect.forkChild(Effect.result(Effect.all([machine.mayRent, machine.totals], { concurrency: 2 }))),
                size: yield* Effect.forkChild(Effect.result(machine.storageSize)),
                copies: yield* Effect.forkChild(Effect.result(machine.copies)),
                notifies: yield* Effect.forkChild(Effect.orElseSucceed(machine.notifies, () => null)),
              }
            : undefined;
        const { workspaces, missing } = only === undefined ? yield* host.all : yield* host.one(only);
        const rentals = (yield* machine.rentals).filter(({ name }) => only === undefined || name === only);
        if (only !== undefined && workspaces.length === 0)
          return yield* usage(`There is no workspace named ${only}${missing === null ? "." : `, as far as this machine knows. ${missing}`} See all with \`roamspace list\`.`);
        if (missing !== null) yield* Console.log(only === undefined ? `Workspaces of your other machines are not in this list. ${missing}` : missing);
        else if (workspaces.length === 0 && rentals.length === 0) yield* Console.log("No workspaces yet.");
        const copies = rest && (yield* Fiber.join(rest.copies));
        // Those from an older roamspace do not say it.
        const inCopies = copies?._tag === "Success" ? Object.entries(copies.success).filter(([, { saved }]) => saved !== undefined) : [];
        const copiesOf = (workspace: string, storage: string | undefined, mainName: string) => {
          // Of one with a place of its own, the copy is in the storage of all.
          const its = inCopies.flatMap(([copy, state]) => {
            const [name, at] = copy === storage ? [mainName, state.back?.[workspace]] : [copy, state.saved![workspace]];
            return at === undefined && !isInCopy(state, workspace) ? [] : [{ name, at }];
          });
          return its.map(({ name, at }) => (at === undefined ? `not in ${name} yet` : `${name} until ${clockTime(at)}`)).join(", ") || "none";
        };
        const mainName = workspaces.some(({ record }) => record?.storage !== undefined) ? (yield* machine.main).name : "";
        const lenders = rest === undefined ? [] : yield* Fiber.join(rest.lenders);
        const now = yield* Clock.currentTimeMillis;
        const heard = hear({
          ...{ here: yield* machine.name, all: yield* Fiber.join(said), workspaces, now },
          ...{ lenders: lenders.map(([name]) => name), keeper: rest === undefined ? null : yield* machine.keeper },
        });
        /** What the owner has to look at. */
        const unwell = new Set<string>();
        for (const workspace of workspaces) {
          const { name, record, kept, old } = workspace;
          const { wrong, waits, isTakenBack } = yield* machine.look(workspace);
          const large = yield* localOf(host, name);
          const others = heard.of(workspace);
          if (wrong.length > 0 || others.isUnwell || record === undefined || record?.state === "deleting") unwell.add(name);
          yield* Console.log(
            [
              `${name}: ${whereIs(workspace)}`,
              ...(record === undefined ||
              record?.state === "deleting" ||
              record?.state === "deleted"
                ? []
                : [`  last save: ${lastSave(record)}${record?.storage === undefined ? "" : `, in ${record.storage}`}`, ...(inCopies.length === 0 ? [] : [`  copies: ${copiesOf(name, record?.storage, mainName)}`])]),
              ...wrong.flatMap(({ detail }) => (detail === undefined ? [] : [`  problem: ${detail}`])),
              ...(waits === undefined ? [] : [`  ${waits.here}`]),
              ...(isTakenBack ? [`  ${TAKEN_BACK} To restart it: roamspace restart ${name} --wait`] : []),
              ...(large === undefined ? notSaved(workspace) : [`  in no save: ${LOCAL}, with ${large.size} in ${large.folder} on this machine`]),
              ...kept.map((directory) => `  unsaved work: ${directory}`),
              ...others.lines,
              ...old.map((directory) => `  old copy, with all its work in the saves: ${directory}`),
              ...(old.length === 0 ? [] : [`  To make room: roamspace delete ${name} --old-copies`]),
            ].join("\n"),
          );
        }
        for (const rental of rentals) {
          yield* Console.log(lineOf(rental, now));
          if (problemOfRental(rental, now) !== null) unwell.add(rental.label);
        }
        for (const name of heard.silent) unwell.add(name);
        if (rest === undefined) return yield* Effect.forEach(heard.silence, (line) => Console.log(line), { discard: true });

        if (lenders.length > 0) yield* Console.log(["Machines that lend:", ...lenders.map((one) => lineOfLender(one, now, heard.silent))].join("\n"));
        for (const [name, lender] of lenders) if (lender?.loans.some(({ problem }) => problem !== null)) unwell.add(name);
        for (const { about, line } of heard.others) {
          yield* Console.log(line);
          unwell.add(about);
        }
        const here = yield* machine.name;
        const failed = yield* machine.failedUpdate;
        if (failed !== undefined) {
          yield* Console.log(`The update of this machine to ${failed.to} did not work. ${failed.detail}\n${failed.at === 0 ? "Solve that, and run: roamspace update --all" : "It tries again every ten minutes. Or solve that, and run: roamspace update"}`);
          unwell.add(here);
        }
        const updates = heard.updates.filter(({ about }) => failed === undefined || about !== here);
        for (const line of [...heard.silence, ...updates.map(({ line }) => line), ...heard.versions]) yield* Console.log(line);
        for (const { about, isWrong } of updates) if (isWrong) unwell.add(about);
        // The reason is at the top already.
        if (missing !== null) {
          yield* Console.log("Not all is known, because the storage does not answer.");
          const own = Object.entries(yield* machine.ownCopies).filter(([, { until }]) => until !== null);
          for (const [copy, state] of own) yield* Console.log(`The copy ${copy} has ${whatIn(state)} until ${clockTime(state.until!)}. It is in ${state.place}.`);
          return yield* Console.log(
            own.length === 0
              ? "Is it gone, and do you have a copy? Run `roamspace status` on the machine that makes that. It says where it is."
              : "Is the storage gone? This says how to use a copy:\n  https://github.com/rhernaus/roamspace/blob/main/docs/what-broke.md#the-storage-is-lost",
          );
        }
        const spending = yield* Fiber.join(rest.spending);
        if (spending._tag === "Failure") yield* Console.log(`It is not known what agents may rent. ${spending.failure.message}`);
        else if (spending.success[0].length > 0) yield* Console.log(`Agents may rent. Spent this month:\n${linesOfSpending(...spending.success)}`);
        if (copies?._tag === "Failure") yield* Console.log(`It is not known how the copies are. ${copies.failure.message}`);
        else if (copies?._tag === "Success") {
          for (const [copy, state] of Object.entries(copies.success)) {
            yield* Console.log(lineOfCopy(copy, state, now));
            if (wrongWithCopy(copy, state, now) !== undefined) unwell.add(`the copy ${copy}`);
          }
          const none = withoutCopy(yield* machine.keeper, copies.success, workspaces);
          if (none !== undefined) {
            yield* Console.log(none);
            unwell.add("the copies");
          }
        }
        if ((yield* Fiber.join(rest.notifies)) !== null) yield* Console.log("Messages: on. You get one when a workspace is no longer saved.");
        if (workspaces.length === 0) return;
        yield* Console.log(heard.verdict(unwell, "✓ All is well. To check this machine too: roamspace doctor").join("\n"));
        const size = yield* Fiber.join(rest.size);
        yield* Console.log(
          size._tag === "Success" ? `The storage has ${sizeOf(size.success)}, with ${mainName === "" ? "all saves" : `what is in ${mainName}`}.` : `It is not known how large the storage is. ${size.failure.message}`,
        );
      }),
    ),
  ),
);

const whatIn = ({ only }: CopyState) => (only === undefined ? "all" : only.join(", "));
const WHEN = { hour: "each hour", night: "each night", never: "only when you ask" } as const;
const lineOfCopy = (name: string, state: CopyState, now: number) =>
  wrongWithCopy(name, state, now) ?? `Copy ${name}: ${whatIn(state)} until ${clockTime(state.until!)}, ${WHEN[state.every]}, by ${state.by} in ${state.place}`;

type Known<Key extends "lenders" | "mayRent" | "totals"> = Effect.Success<WorkspaceMachine.WorkspaceMachine["Service"][Key]>;
const lineOfLender = ([name, lender]: Known<"lenders">[number], now: number, silent: ReadonlyArray<string>) => {
  if (lender === undefined) return `  ${name}: the storage does not say yet who uses it`;
  const users = lender.loans.map((loan) => `${loan.name} on ${loan.from} until ${clockTime(loan.until)} at the latest`);
  // Of a silent one, a line of its own says it.
  const why = silent.includes(name) ? undefined : whyNot(lender, now);
  return [
    `  ${name}: ${users.length === 0 ? "nobody uses it" : `used by ${users.join(", and by ")}`}${why === undefined ? "" : `. It takes no new work now: ${why}`}`,
    ...lender.loans.flatMap(({ problem }) => (problem === null ? [] : [`    problem: ${problem}`])),
  ].join("\n");
};
/** One line for each workspace. Agents only rent from providers with their prices in this currency. */
const linesOfSpending = (budgets: Known<"mayRent">, totals: Known<"totals">) =>
  [...new Set(budgets.map(({ name }) => name))]
    .map((name) => {
      const part = ({ spent, month }: { readonly spent: number; readonly month: number }, where: string) =>
        `${money(spent, CAP_CURRENCY)} of ${money(month, CAP_CURRENCY)} at ${where}`;
      const at = budgets.filter((one) => one.name === name).map((one) => part(one, one.cloud));
      const total = totals.find((one) => one.name === name);
      return `  ${name}: ${[...at, ...(total === undefined ? [] : [part(total, "all together")])].join(", ")}`;
    })
    .join("\n");

const connectCommand = Command.make("connect", {
  ...homeFlag,
  name: nameArgument,
  for: Flag.String("for").pipe(
    Flag.withDescription("Use T3 Connect: the verified email address of your T3 account."),
    Flag.optional,
  ),
  tailscale: Flag.Boolean("tailscale").pipe(
    Flag.withDescription("Use Tailscale: the workspace joins your tailnet as its own device."),
    Flag.withDefault(false),
  ),
  ssh: Flag.Boolean("ssh").pipe(
    Flag.withDescription("Also let your tailnet log in with `ssh t3@<name>`, as far as its rules allow. Off again with --no-ssh."),
    Flag.optional,
  ),
  authKey: Flag.String("auth-key").pipe(
    Flag.withDescription("File with a Tailscale auth key. Without it, you sign in with a link."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription("Give a workspace an address that your devices can reach. It keeps it when it moves."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name } = flags;
        yield* checkName(name);
        // It joined before, and only this changes.
        if (Option.isSome(flags.ssh) && Option.isNone(flags.for) && !flags.tailscale) {
          yield* (yield* machine.host).exec(name, ["tailscale", "set", `--ssh=${flags.ssh.value}`]);
          return yield* Console.log(flags.ssh.value ? `✓ ssh t3@${name}   (with \`tmux\`, work goes on when you leave)` : "✓ No SSH anymore.");
        }
        if (Option.isSome(flags.ssh) && Option.isSome(flags.for)) return yield* usage("--ssh is for a workspace on Tailscale. Use it alone, or with --tailscale.");
        if (Option.isSome(flags.for) === flags.tailscale)
          return yield* usage("Choose one: --for <email> for T3 Connect, or --tailscale.");
        const host = yield* machine.host;
        if (Option.isSome(flags.for))
          return yield* Console.log(yield* host.exec(name, ["t3", "connect", "--for", flags.for.value]));
        const key = Option.isSome(flags.authKey) ? (yield* readFile(flags.authKey.value)).trim() : "";
        const join = ["tailscale", "workspace-join", name];
        const pair = ["t3", "pair", "--tailscale"];
        const show = isTerminal();
        if (!show && key === "")
          return yield* usage("Run this yourself, in a terminal. It shows links that only you may have. A script can use --auth-key.");
        if (show) {
          yield* host.exec(name, join, { stdin: key, show });
          yield* host.exec(name, pair, { show });
        } else {
          yield* host.exec(name, join, { stdin: key }).pipe(
            Effect.mapError(({ message }) => new Error(message.replaceAll(key, "<key>").replace(/https?:\/\/\S+/gu, "<link>"))),
          );
          // It also gives T3 Code its address there. The link to pair, which it prints, stays here.
          yield* host.exec(name, pair).pipe(
            Effect.mapError(() => new Error(`${name} joined your tailnet, but T3 Code has no address there yet. To see why, run \`roamspace connect ${name} --tailscale\` in a terminal.`)),
          );
        }
        if (Option.isSome(flags.ssh)) yield* host.exec(name, ["tailscale", "set", `--ssh=${flags.ssh.value}`]);
        if (!show) yield* Console.log(`✓ ${name} is on your tailnet. To pair T3 Code with it, run this yourself, in a terminal:\n  roamspace connect ${name} --tailscale`);
      }),
    ),
  ),
);

const execCommand = Command.make("exec", {
  ...homeFlag,
  name: nameArgument,
  command: Argument.String("command").pipe(
    Argument.withDescription("The command and its arguments, after `--`."),
    Argument.atLeast(1),
  ),
}).pipe(
  Command.withDescription(
    "Run a command in a workspace on this machine, such as `roamspace exec demo -- bash`. It gets your input.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        yield* checkName(flags.name);
        const terminal = process.stdin.isTTY === true && process.stdout.isTTY === true;
        const code = yield* (yield* machine.host).enter(flags.name, flags.command, terminal);
        // The command said what was wrong itself.
        process.exitCode = code;
      }),
    ),
  ),
);

const screensCommand = Command.make("screens", { ...homeFlag, name: nameArgument }).pipe(
  Command.withDescription("Show the address of a workspace's main screen, a page with the screens of all its agents, and the address of each screen."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        yield* checkName(flags.name);
        yield* Console.log(ProcessRunner.plain(yield* (yield* machine.host).exec(flags.name, ["screens", "main"])));
      }),
    ),
  ),
);

const doctorCommand = Command.make("doctor", homeFlag).pipe(
  Command.withDescription("Check this machine and the workspaces that run on it, or what it needs before setup. It changes nothing."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const facts = yield* machine.facts;
        const findings = judge(facts);
        yield* Console.log(["This machine", ...findings.map(show)].join("\n"));
        let failed = findings.some(({ state }) => state === "fail");
        if (facts.service === undefined) {
          yield* Console.log(`\nroamspace is not set up here yet. ${failed ? "Do what it says above, and then run" : "Run"} \`roamspace setup\`. Its options:\n  https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#set-up-the-first-machine`);
          if (failed) process.exitCode = 1;
          return;
        }
        const host = yield* machine.host;
        for (const name of yield* host.local) {
          if ((yield* host.status(name)).container !== "running") continue;
          yield* Console.log(`\n${name}`);
          const code = yield* host.hear(name, ["sh", "-c", "command -v workspace-doctor > /dev/null || { echo 'WARN  It runs on an older image. Restart it once: roamspace restart'; exit 0; }; exec workspace-doctor"], (line) => console.log(line));
          failed ||= code !== 0;
        }
        if (failed) process.exitCode = 1;
      }),
    ),
  ),
);

/** What an agent or a script runs ends up in a transcript, and nobody can answer it. */
const isTerminal = () => process.stdin.isTTY === true && process.stdout.isTTY === true;
/** Ctrl-C is a no. */
const agrees = (message: string, yes: boolean) =>
  yes
    ? Effect.succeed(true)
    : Effect.catchTags(Prompt.run(Prompt.Confirm({ message, initial: false })), { QuitError: () => Effect.succeed(false) });
/** Asks, and says so if the answer is no. With `yes`, from `--yes`, it does not ask. */
const confirm = Effect.fnUntraced(function* (message: string, yes: boolean, result = "nothing changed") {
  if (!yes && !isTerminal()) return yield* usage(`Not a terminal, so ${result}. Confirm with --yes.`);
  const agreed = yield* agrees(message, yes);
  if (!agreed) yield* Console.log("Left as is.");
  return agreed;
});
const reasonOf = (error: { readonly message: string }) => ("userMessage" in error ? String(error.userMessage) : error.message);

const notifyCommand = Command.make("notify", {
  ...homeFlag,
  address: Argument.String("address").pipe(
    Argument.withDescription("A topic of ntfy, such as https://ntfy.sh/<a long random name>, or another address that takes a message as the body of a POST."),
    Argument.optional,
  ),
  off: Flag.Boolean("off").pipe(Flag.withDescription("End the messages, for all machines."), Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Get a message on your phone when a workspace is no longer saved for 45 minutes, and when all are saved again. Once, for all your machines. Without an address, it says what is set."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const address = Option.getOrNull(flags.address);
        if (flags.off && address !== null) return yield* usage("Use --off alone.");
        if (flags.off) {
          yield* machine.notifyAt(null);
          return yield* Console.log("✓ Your machines send no messages anymore. It can take five minutes until each of them knows that.");
        }
        if (address !== null) {
          yield* machine.notifyAt(address);
          return yield* Console.log("✓ A first message is sent. Did you get it? Then this works, and all your machines use it within about five minutes.");
        }
        const now = yield* machine.notifies;
        const topic = `roamspace-${NodeCrypto.randomBytes(16).toString("hex")}`;
        yield* Console.log(
          now !== null
            ? `Your machines send a message to ${now} when a workspace is no longer saved.\nEnd that with: roamspace notify --off`
            : `Your machines send no messages. To get one on your phone when a workspace is no longer saved:\n  1. Install the app ntfy on your phone, and subscribe to this topic, which nobody can guess: ${topic}\n  2. Run: roamspace notify https://ntfy.sh/${topic}`,
        );
      }),
    ),
  ),
);

const updateCommand = Command.make("update", {
  ...homeFlag,
  all: Flag.Boolean("all").pipe(
    Flag.withDescription("Also on all your other machines, which need the same version. They do it by themselves."),
    Flag.withDefault(false),
  ),
  restart: Flag.Boolean("restart").pipe(
    Flag.withDescription("Then restart the workspaces that need it for the new version, each as soon as no agent in it is busy."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(Flag.withDescription("Without asking first."), Flag.withDefault(false)),
  // What the user approved in a chat. Nobody looks at the output then.
  to: Flag.String("to").pipe(Flag.withHidden, Flag.optional),
}).pipe(
  Command.withDescription("Update roamspace. Workspaces keep running. For some versions they have to restart once, which --restart does."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        if (machine.executable === null) return yield* usage("This runs from its source, so there is nothing to update. Use `git pull`.");
        const peers = Object.keys(yield* machine.peers);
        const said = yield* Effect.result(machine.said);
        const all: AllSaid = said._tag === "Success" ? said.success : {};
        const isMore = flags.all || flags.restart;
        // The others hear it through the storage.
        if (isMore && said._tag === "Failure") return yield* usage(`Nothing changed. ${said.failure.message}`);
        const here = yield* Effect.orElseSucceed(machine.name, () => "");
        const others = [...new Set([...peers, ...Object.keys(all)])].filter((name) => name !== here);
        if (flags.restart && !flags.all && others.length > 0) return yield* usage("All your machines need the same version before a restart. Use --all with --restart.");
        const wanted = Option.isSome(flags.to)
          ? flags.to.value
          : yield* Effect.tryPromise({ try: () => newest(), catch: (cause) => cause as Error }).pipe(Effect.catch((error) => usage(`Not updated. ${error.message}`)));
        const isOut = isNewer(wanted, version);
        if (isOut) yield* Console.log(`roamspace ${wanted} is out. Here is ${version}.\nWhat changes, and what to do first: ${notesOf(wanted)}`);
        if (!flags.yes && !isTerminal()) return yield* usage("Not a terminal, so nothing changed. Confirm with --yes.");
        if ((isOut || flags.all) && !(yield* confirm(isOut ? "Update now?" : `This machine has ${version}, the newest. Give it to all your machines?`, flags.yes))) return;
        // Also if it is the newest already: an earlier attempt can have stopped here.
        const now = isOut ? wanted : version;
        const since = yield* Clock.currentTimeMillis;
        const isAlone = Option.isSome(flags.to);
        const keep = <A, E, R>(work: Effect.Effect<A, E | UpdateError, R>) =>
          Effect.catchIf(
            work,
            (error): error is UpdateError => error instanceof UpdateError,
            ({ what, detail }) => Effect.andThen(isAlone ? machine.keepFailedUpdate({ at: 0, to: now, what, detail }) : Effect.void, usage(`${detail}\nSolve that, and run this again.`)),
          );
        yield* keep(machine.updateTo(now));
        yield* Console.log(`✓ This machine has ${now}${isOut ? "" : ", the newest"}.`);
        if (!isMore) {
          if (others.length > 0) yield* Console.log(`\nYour other machines need the same version. For ${others.join(", ")}: roamspace update --all`);
          return;
        }
        const { failed, off, outdated } = yield* keep(
          updateOthers({
            ...{ here, version: now, restart: flags.restart, since, isAlone },
            ...{ said: machine.said, ask: machine.askUpdate, restarts: machine.restarts(false), tell: (text) => Console.log(text) },
          }),
        );
        if (isAlone) return;
        const older = yield* machine.known.pipe(
          Effect.map(({ machines }) => machines.flatMap(({ name }) => (name === here || Object.keys(all).some((one) => one.toLowerCase() === name.toLowerCase()) ? [] : [name]))),
          Effect.orElseSucceed(() => []),
        );
        if (off.length > 0) yield* Console.log(`\nNot done yet: ${off.join(", ")}. Nothing was heard from there, so it can be off. It does the rest by itself when it is back.`);
        if (older.length > 0) yield* Console.log(`\nNot asked: ${older.join(", ")}. An older roamspace cannot do this by itself yet. Run \`roamspace update\` there once.`);
        if (failed.length > 0) return yield* usage(`Not all is done:\n${failed.map((one) => `  ${one}`).join("\n")}`);
        if (outdated.length > 0)
          yield* Console.log(`\nThese workspaces get this version when they restart: ${outdated.join(", ")}\nTo restart one: roamspace restart <workspace> --wait\nOr all that need it, each as soon as its agents are done: roamspace update --all --restart`);
      }),
    ),
  ),
);

const cloudAddCommand = Command.make("add", {
  ...homeFlag,
  cloud: Argument.String("cloud").pipe(
    Argument.withDescription(`Who to rent from: ${Object.keys(CLOUDS).join(", ")}.`),
  ),
  key: Flag.String("key").pipe(
    Flag.withDescription("File with an API key that may create, list and delete machines."),
  ),
  region: Flag.String("region").pipe(
    Flag.withDescription(
      `Where to rent. ${Object.entries(CLOUDS).flatMap(([name, { region }]) => (region === null ? [] : [`For ${name}: ${region}.`])).join(" ")}`,
    ),
    Flag.optional,
  ),
  forget: Flag.Boolean("forget").pipe(
    Flag.withDescription("Also if the new key does not find what is rented there now. Only if you deleted that at the provider yourself."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Let this machine rent others from a cloud provider."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        yield* machine.addCloud(
          flags.cloud,
          (yield* readFile(flags.key)).trim(),
          Option.getOrNull(flags.region),
          flags.forget,
        );
        yield* Console.log(
          `✓ This machine can rent from ${flags.cloud}.\n\nRent one for a workspace's heavy commands with:\n  roamspace burst <name> --cloud ${flags.cloud} --size <size>${CLOUDS[flags.cloud]?.ownerOnly ? `\n\nAgents cannot rent there by themselves. ${CLOUDS[flags.cloud]!.ownerOnly}` : ""}`,
        );
      }),
    ),
  ),
);

const listOf = (text: string) => [...new Set(text.split(",").map((one) => one.trim()).filter((one) => one !== ""))];

type KnownBudget = Effect.Success<WorkspaceMachine.WorkspaceMachine["Service"]["budgets"]>[number];
const showBudget = Effect.fnUntraced(function* ({ cloud, policies, rentals, market, problem }: KnownBudget) {
  const { currency = CAP_CURRENCY, left = null, offers = [] } = market ?? {};
  const now = Date.now();
  const why = CLOUDS[cloud]?.ownerOnly;
  if (why) return yield* Console.log(`Agents cannot rent from ${cloud}. ${why}`);
  const sizes = offers.filter(({ price }) => price !== null).slice(0, 2).map(({ size }) => size).join(",");
  yield* Console.log(
    policies.length === 0
      ? `Agents may not rent from ${cloud}. Let them with:\n  roamspace cloud budget ${cloud} --month 5 --sizes ${sizes || "<sizes>"} --hours 2 --for <workspace>`
      : [
          `Agents may rent from ${cloud} in:`,
          ...policies.map(
            ({ name, workspace, month, sizes, hours }) =>
              `  ${name}: ${money(month, currency)} per month, of which ${money(spentIn({ rentals }, workspace, now), currency)} is used. ${sizes.join(" or ")}, ${hours} h at a time.`,
          ),
        ].join("\n"),
  );
  if (problem !== null) yield* Console.log(`They cannot from here now: ${problem}`);
  for (const { size, unavailable } of offers)
    if (unavailable !== null && policies.some(({ sizes }) => sizes.includes(size)))
      yield* Console.log(`They cannot rent ${size} now: ${unavailable}`);
  if (left !== null) yield* Console.log(`At ${cloud}: ${left}.`);
  const recent = rentals.filter(({ from }) => now - from < 31 * 24 * 3_600_000);
  yield* Console.log(`Agents rented ${recent.length === 0 ? "nothing " : ""}from ${cloud} in the last 31 days${recent.length === 0 ? "." : ":"}`);
  for (const one of recent)
    yield* Console.log(
      `  ${clockTime(one.from)}  ${one.size} for ${one.name} on ${one.host}: ${one.settled ? money(one.cost, currency) : `${money(one.cost, currency)} at most, not over yet`}`,
    );
});
/** In millionths, or undefined if it makes no sense. */
const amountOf = (given: number) => (given >= 0.01 && given <= 10_000 ? Math.round(given * 1_000_000) : undefined);

const cloudBudgetCommand = Command.make("budget", {
  ...homeFlag,
  cloud: Argument.String("cloud").pipe(
    Argument.withDescription("A provider that you added with `roamspace cloud add`. Without it, --off and showing are for all of them."),
    Argument.optional,
  ),
  month: Flag.Finite("month").pipe(
    Flag.withDescription("What agents in each workspace may spend at this provider per calendar month. The user can approve more in the chat, for one machine at a time."),
    Flag.optional,
  ),
  sizes: Flag.String("sizes").pipe(
    Flag.withDescription("The machine sizes they may rent, such as small,default. `roamspace burst <name>` shows all."),
    Flag.optional,
  ),
  hours: Flag.Int("hours").pipe(
    Flag.withDescription("How long they may rent at a time. 1 to 72, or 2 if you do not say."),
    Flag.optional,
  ),
  total: Flag.String("total").pipe(
    Flag.withMetavar("amount"),
    Flag.withDescription("What agents in each workspace may spend per calendar month at all providers together, in dollars. With `none`, that ends. Use it together with --for."),
    Flag.optional,
  ),
  for: Flag.String("for").pipe(
    Flag.withDescription("The workspaces that this is for, such as demo,site. Each gets this budget for itself."),
    Flag.optional,
  ),
  off: Flag.Boolean("off").pipe(
    Flag.withDescription("Agents may not rent anymore, in all workspaces or those of --for. Deletes what they rented, also during a command."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Let agents in a workspace rent machines by themselves, within a budget for each provider. Without options, show the budgets and what agents rented.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { off } = flags;
        const named = Option.getOrNull(flags.cloud);
        const names = Option.isSome(flags.for) ? listOf(flags.for.value) : null;
        for (const name of names ?? []) yield* checkName(name);
        if (names?.length === 0) return yield* usage("Name at least one workspace.");
        const asks = Option.isSome(flags.month) || Option.isSome(flags.sizes) || Option.isSome(flags.hours);
        const total = Option.getOrNull(flags.total);
        if ([off, asks, total !== null].filter(Boolean).length > 1)
          return yield* usage("Use --off, --total and --month one at a time.");
        if (total !== null && named !== null)
          return yield* usage(`--total is for all providers together. Leave out ${named}.`);
        if (names !== null && !off && !asks && total === null)
          return yield* usage("Use --for together with --month, --total or --off.");
        if (off) {
          // At the same time, so that trouble with one does not hold up the others.
          const troubles = yield* Effect.forEach(
            named === null ? Object.keys(CLOUDS) : [named],
            (cloud) =>
              Effect.match(machine.setBudget(cloud, names, null), {
                onSuccess: () => [],
                onFailure: ({ message }) => [`${cloud}: ${message}`],
              }),
            { concurrency: "unbounded" },
          );
          if (troubles.flat().length > 0) return yield* usage(troubles.flat().join("\n"));
          yield* Console.log(
            `✓ Agents${names === null ? "" : ` in ${names.join(", ")}`} may not rent${named === null ? "" : ` from ${named}`} anymore. The machine that rented one for them deletes it, normally within a minute. See \`roamspace list\` there.`,
          );
          // A name with a mistake in it ends nothing.
          return yield* Effect.ignore(
            Effect.flatMap(machine.mayRent, (left) =>
              Console.log(left.length === 0 ? "Nobody else may." : `These still may: ${left.map(({ name, cloud }) => `${name} at ${cloud}`).join(", ")}.`),
            ),
          );
        }
        if (total !== null) {
          const most = total === "none" ? null : amountOf(Number(total));
          if (most === undefined) return yield* usage("Use an amount from 0.01 to 10000 for --total, or `none`.");
          if (names === null) return yield* usage("Say for which workspaces, with --for.");
          yield* machine.setTotal(names, most);
        }
        if (asks) {
          const hours = Option.getOrElse(flags.hours, () => 2);
          if (Option.isNone(flags.month) || Option.isNone(flags.sizes) || names === null)
            return yield* usage("Use --month, --sizes and --for together.");
          const month = amountOf(flags.month.value);
          if (month === undefined) return yield* usage("Use an amount from 0.01 to 10000 for --month.");
          if (hours < 1 || hours > 72) return yield* usage("Use 1 to 72 for --hours.");
          const sizes = listOf(flags.sizes.value);
          if (sizes.length === 0) return yield* usage("Name at least one size.");
          const cloud = yield* machine.cloudNamed(named);
          // It rents, watches and deletes the machines.
          yield* machine.ensureService;
          yield* machine.setBudget(cloud, names, { month, sizes, hours });
        }
        const all = yield* machine.budgets;
        const shown = named === null ? all : all.filter(({ cloud }) => cloud === named);
        if (shown.length === 0)
          return yield* usage(named === null ? "Add a cloud provider first, with `roamspace cloud add`." : `There is no key and no budget for ${named}.`);
        for (const [i, one] of shown.entries()) {
          if (i > 0) yield* Console.log("");
          yield* showBudget(one);
        }
        const totals = yield* machine.totals;
        if (totals.length > 0)
          yield* Console.log(
            `\nAll providers together, at most:\n${totals.map(({ name, month, spent }) => `  ${name}: ${money(month, CAP_CURRENCY)} per month, of which ${money(spent, CAP_CURRENCY)} is used.`).join("\n")}`,
          );
        if (shown.some(({ policies }) => policies.length > 0)) yield* Console.log(
          "\nAgents can then send any project of such a workspace to that provider, with its Git history, by naming the rented machine. Keep a project that must stay home in another workspace.",
        );
      }),
    ),
  ),
);

const secretName = Argument.String("name").pipe(Argument.withDescription("What you and your agents call it, such as github."));
const siteFlag = Flag.String("site").pipe(
  Flag.withDescription("Where it is filled in, and nowhere else, such as github.com. Sites below it are fine too. With commas for more than one."),
  Flag.optional,
);
const secretForFlag = Flag.String("for").pipe(Flag.withDescription("The workspaces whose agents may use it, such as demo,site."), Flag.optional);
const askFlag = Flag.Boolean("ask").pipe(Flag.withDescription("Agents need your approval each time, on a card in the chat. --no-ask ends that."), Flag.optional);
const accountFlag = Flag.String("account").pipe(Flag.withDescription("For a site with a third field, such as the account ID or alias of AWS."), Flag.optional);
const sitesIn = Effect.fnUntraced(function* (text: string) {
  const all = listOf(text).map((one) => ({ one, site: siteFrom(one) }));
  const wrong = all.find(({ site }) => site === undefined);
  if (wrong !== undefined || all.length === 0) return yield* usage(`${wrong?.one ?? "Nothing"} is not a site. Use a name such as github.com.`);
  return all.map(({ site }) => site!);
});
/** Ctrl-C ends the command, and nothing is saved. */
const fromUser = <A>(prompt: Prompt.Prompt<A>) => Effect.catchTags(Prompt.run(prompt), { QuitError: () => usage("Nothing is saved.") });
const hidden = (message: string) => Effect.map(fromUser(Prompt.Password({ message })), Redacted.value);
/** Undefined for none. */
const askCode = Effect.fnUntraced(function* (message: string) {
  const given = yield* hidden(message);
  if (given.trim() === "") return undefined;
  const code = codeSecretFrom(given);
  if (code === undefined) return yield* usage("Codes cannot be made from that, so nothing is saved. It is the text beside the QR code, of at least 16 letters and digits. A code of six digits is something else.");
  return code;
});
const envFlag = Flag.String("env").pipe(Flag.withDescription("For a key or a token: the variable that commands want it in, such as STRIPE_API_KEY."), Flag.optional);
const valueFileFlag = Flag.String("file").pipe(Flag.withDescription("For a secret that is a file, such as the JSON of a service account. The variable of --env then has the path of a file with this in it."), Flag.optional);
/** Of a file, or typed. */
const askValue = Effect.fnUntraced(function* (file: Option.Option<string>, message: string) {
  if (Option.isNone(file)) {
    yield* mustType;
    return (yield* hidden(message)).trim();
  }
  const text = yield* readFile(file.value);
  if (text.length > 64_000) return yield* usage(`${file.value} is too large. A secret can have 64,000 characters.`);
  return text;
});
const mustType = Effect.suspend(() => (isTerminal() ? Effect.void : usage("Run this in a terminal of your own: it asks for the password. An agent must not see that.")));

const secretAddCommand = Command.make("add", { ...homeFlag, name: secretName, site: siteFlag, for: secretForFlag, ask: askFlag, account: accountFlag, env: envFlag, file: valueFileFlag }).pipe(
  Command.withDescription("Save a login for a website with --site, so that agents can sign in there without you, or a key for their commands with --env. It asks for the rest: a password or a key is never in the command."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        yield* checkName(flags.name);
        if (Option.isSome(flags.site) === Option.isSome(flags.env)) return yield* usage("Say for which website, with --site, or in which variable commands want it, with --env.");
        if (Option.isSome(flags.env) && (Option.isSome(flags.ask) || Option.isSome(flags.account))) return yield* usage("--ask and --account are for a website, with --site.");
        if (Option.isSome(flags.site) && Option.isSome(flags.file)) return yield* usage("--file is for commands, with --env.");
        if (Option.isSome(flags.env) && !ENV_NAME.test(flags.env.value)) return yield* usage(`${flags.env.value} is not the name of a variable. Use one such as STRIPE_API_KEY.`);
        if (Option.isNone(flags.for)) return yield* usage("Say for which workspaces, with --for.");
        const sites = Option.isNone(flags.site) ? [] : yield* sitesIn(flags.site.value);
        const whose = yield* machine.whose(listOf(flags.for.value));
        if (whose.length === 0) return yield* usage("Name at least one workspace.");
        const secrets = yield* machine.secrets;
        // Before someone types a password for nothing.
        if ((yield* secrets.list).some(({ name }) => name === flags.name)) return yield* usage(`There is a secret ${flags.name} already. Use \`roamspace secret change ${flags.name}\`, or choose another name.`);
        const names = whose.map(({ name }) => name).join(", ");
        if (Option.isSome(flags.env)) {
          const value = yield* askValue(flags.file, `What goes in ${flags.env.value}`);
          if (value === "") return yield* usage("Nothing is saved, because it is empty.");
          yield* secrets.add({ kind: "value", name: flags.name, env: flags.env.value, value, file: Option.isSome(flags.file), for: whose });
          return yield* Console.log(`✓ Agents in ${names} can give it to a command: workspace-secret ${flags.name} -- <command>`);
        }
        yield* mustType;
        const user = (yield* fromUser(Prompt.String({ message: "User name or email address" }))).trim();
        const password = yield* hidden("Password");
        if (password === "") return yield* usage("Nothing is saved, because there is no password.");
        const code = yield* askCode("Does an app make codes for this site? The secret of that, or press Enter");
        yield* secrets.add({
          ...{ kind: "login", name: flags.name, sites, user, password, ask: Option.getOrElse(flags.ask, () => false), for: whose },
          ...(code === undefined ? {} : { code }),
          ...(Option.isNone(flags.account) ? {} : { account: flags.account.value }),
        });
        yield* Console.log(`✓ Agents in ${names} can sign in to ${sites.join(", ")}${Option.getOrElse(flags.ask, () => false) ? ", if you approve it each time" : ""}.`);
      }),
    ),
  ),
);

const secretListCommand = Command.make("list", homeFlag).pipe(
  Command.withDescription("Show what is saved for agents, and never a password."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const all = yield* (yield* machine.secrets).list;
        if (all.length === 0) return yield* Console.log("Nothing is saved. Add a login for a website, or a key for commands:\n  roamspace secret add github --site github.com --for demo\n  roamspace secret add stripe --env STRIPE_API_KEY --for demo");
        const rows = all.map((one) => [one.name, isLogin(one) ? one.sites.join(", ") : one.env, isLogin(one) ? one.user : one.file ? "a file" : "a key", `for ${one.for.map(({ name }) => name).join(", ")}`,
          [...(isLogin(one) && one.code !== undefined ? ["with codes"] : []), ...(isLogin(one) && one.passkey !== undefined ? ["with a passkey"] : []), ...(isLogin(one) && one.ask ? ["asks you each time"] : []), one.used === undefined ? "never used" : `last used ${new Date(one.used).toISOString().slice(0, 10)}`].join(", ")]);
        const wide = rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
        yield* Console.log(rows.map((row) => row.map((text, i) => (i === row.length - 1 ? text : text.padEnd(wide[i]!))).join("  ")).join("\n"));
      }),
    ),
  ),
);

const passkeyFlag = Flag.Boolean("passkey").pipe(Flag.withDescription("--no-passkey forgets the passkey, and keeps the password."), Flag.optional);

const secretChangeCommand = Command.make("change", { ...homeFlag, name: secretName, site: siteFlag, for: secretForFlag, ask: askFlag, account: accountFlag, env: envFlag, file: valueFileFlag, passkey: passkeyFlag }).pipe(
  Command.withDescription("Change what the options say. Without options, it asks for a new user name, password and secret for codes, or for a new key."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const secrets = yield* machine.secrets;
        const known = (yield* secrets.list).find(({ name }) => name === flags.name);
        if (known === undefined) return yield* usage(`There is no secret ${flags.name}. See \`roamspace secret list\`.`);
        if (Option.isSome(flags.passkey)) {
          if (flags.passkey.value) return yield* usage("Only an agent can get a passkey, at the website: ask it to add one for itself. --no-passkey forgets it.");
          if (!isLogin(known) || known.passkey === undefined) return yield* usage(`${flags.name} has no passkey.`);
          if (known.password === undefined) return yield* usage(`${flags.name} has nothing else. Use: roamspace secret remove ${flags.name}`);
          yield* secrets.change(flags.name, (one) => {
            if (!isLogin(one)) return one;
            const { passkey: _, ...rest } = one;
            return rest;
          });
          return yield* Console.log(`✓ ${flags.name} has no passkey anymore. Delete it at ${known.passkey.rp} too, in the settings of your account.`);
        }
        if (!isLogin(known)) {
          if (Option.isSome(flags.site) || Option.isSome(flags.ask) || Option.isSome(flags.account)) return yield* usage(`${flags.name} is for commands. --site, --ask and --account are for a login.`);
          if (Option.isSome(flags.env) && !ENV_NAME.test(flags.env.value)) return yield* usage(`${flags.env.value} is not the name of a variable. Use one such as STRIPE_API_KEY.`);
          const whose = Option.isNone(flags.for) ? known.for : yield* machine.whose(listOf(flags.for.value));
          if (whose.length === 0) return yield* usage(`Name at least one workspace. To end it for all: roamspace secret remove ${flags.name}`);
          const isNew = Option.isSome(flags.file) || (Option.isNone(flags.env) && Option.isNone(flags.for));
          if (known.file && isNew && Option.isNone(flags.file)) return yield* usage(`${flags.name} is a file. Name the new one: roamspace secret change ${flags.name} --file <file>`);
          const value = isNew ? yield* askValue(flags.file, `What goes in ${known.env}`) : known.value;
          if (value === "") return yield* usage("Nothing changed, because it is empty.");
          const next: Value = { ...known, value, for: whose, env: Option.getOrElse(flags.env, () => known.env), file: isNew ? Option.isSome(flags.file) : known.file };
          yield* secrets.change(flags.name, (one) => ({ ...next, ...(one.used === undefined ? {} : { used: one.used }) }));
          return yield* Console.log(`✓ ${flags.name} is changed.`);
        }
        if (Option.isSome(flags.env) || Option.isSome(flags.file)) return yield* usage(`${flags.name} is a login. --env and --file are for commands.`);
        const changes: { -readonly [K in keyof Login]?: Login[K] } = {
          ...(Option.isNone(flags.site) ? {} : { sites: yield* sitesIn(flags.site.value) }),
          ...(Option.isNone(flags.for) ? {} : { for: yield* machine.whose(listOf(flags.for.value)) }),
          ...(Option.isNone(flags.ask) ? {} : { ask: flags.ask.value }),
          ...(Option.isNone(flags.account) ? {} : { account: flags.account.value }),
        };
        if (changes.for?.length === 0) return yield* usage(`Name at least one workspace. To end it for all: roamspace secret remove ${flags.name}`);
        if (Object.keys(changes).length === 0) {
          yield* mustType;
          const user = (yield* fromUser(Prompt.String({ message: "User name or email address", default: known.user }))).trim();
          const password = yield* hidden("New password, or press Enter to keep it");
          const code = yield* askCode("New secret for codes, or press Enter to keep what there is");
          Object.assign(changes, { user }, password === "" ? {} : { password }, code === undefined ? {} : { code });
        }
        yield* secrets.change(flags.name, (one) => (isLogin(one) ? { ...one, ...changes } : one));
        yield* Console.log(`✓ ${flags.name} is changed.`);
      }),
    ),
  ),
);

const secretRemoveCommand = Command.make("remove", { ...homeFlag, name: secretName }).pipe(
  Command.withDescription("Forget a login or a key. Where agents are signed in already, they stay so until you end that session at the website."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const secrets = yield* machine.secrets;
        const known = (yield* secrets.list).find(({ name }) => name === flags.name);
        if (known === undefined) return yield* usage(`There is no secret ${flags.name}. See \`roamspace secret list\`.`);
        yield* secrets.remove(flags.name);
        yield* Console.log(`✓ ${flags.name} is gone. ${isLogin(known) ? `Agents that are signed in to ${known.sites.join(", ")} stay so. To end that too, sign out all devices at the website.` : "Someone who has the key can still use it. To end that too, revoke it where you made it."}`);
      }),
    ),
  ),
);

const secretCommand = Command.make("secret").pipe(
  Command.withDescription("Manage the logins and keys that agents can use."),
  Command.withSubcommands([secretAddCommand, secretListCommand, secretChangeCommand, secretRemoveCommand]),
);

const cloudCommand = Command.make("cloud").pipe(
  Command.withDescription("Manage the cloud providers that `roamspace burst` rents from."),
  Command.withSubcommands([cloudAddCommand, cloudBudgetCommand]),
);

const lineOf = (rental: Rental, now: number) => {
  const { machine, cloud, name, until, access, stop, ending, agent } = rental;
  const problem = problemOfRental(rental, now);
  return `${rental.label} (${machine}): ${cloud === OWN ? "your own machine, used" : `rented from ${cloud}`} ${agent === undefined ? "" : "by an agent "}for ${name}, ${ending || stop ? "is being deleted" : access === null ? "is getting ready" : `until ${clockTime(until)} at the latest`}${problem === null ? "" : `\n  problem: ${problem}`}`;
};

const priceOf = ({ price }: Offer, currency: string) =>
  price === null ? "an unknown price" : `${money(price, currency)} per hour`;
const listOffers = (offers: ReadonlyArray<Offer>, currency: string | null) => {
  const width = Math.max(...offers.map(({ size }) => size.length));
  return offers
    .map(
      (one) =>
        `  ${one.size.padEnd(width)}${String(one.cpus).padStart(5)} CPUs${String(one.memoryGb).padStart(5)} GB${currency === null ? "" : `  ${priceOf(one, currency)}`}${one.unavailable === null ? "" : `  (not now: ${one.unavailable})`}`,
    )
    .join("\n");
};

const showExtra = Effect.fnUntraced(function* (
  machine: WorkspaceMachine.WorkspaceMachine["Service"],
  name: string,
) {
  const extra = yield* extraOf(machine, name);
  const { record, owned } = yield* (yield* machine.host).status(name);
  if (isGone(record)) return yield* usage(`There is no workspace named ${name}.`);
  const now = yield* Clock.currentTimeMillis;
  yield* Console.log(extra.length === 0 ? `${name} has no extra machine from here.` : extra.map((one) => lineOf(one, now)).join("\n"));
  if (record?.state === "saved") return yield* Console.log("It is not running.");
  if (record && !owned) return yield* Console.log(`It is on ${record.machine}. Run this there.`);
  const all = yield* machine.offers;
  for (const { cloud, currency, offers, problem } of all) {
    const isOwn = cloud === OWN;
    const how = `roamspace burst ${name} ${isOwn ? "--on <machine>" : `${all.length > 2 ? `--cloud ${cloud} ` : ""}--size <size>`}`;
    yield* Console.log(
      problem !== null
        ? `\n${isOwn ? "Your own machines" : cloud}: ${problem}`
        : isOwn && offers.length === 0
          ? "\nNone of your other machines lends. To change that, run `roamspace machine lend` on one."
          : `\n${isOwn ? "Your own machines, for free" : `To rent from ${cloud}`}: ${how}\n${listOffers(offers, isOwn ? null : currency)}`,
    );
  }
});

const burstCommand = Command.make("burst", {
  ...homeFlag,
  name: nameArgument,
  cloud: Flag.String("cloud").pipe(
    Flag.withDescription("Who to rent from, if you added more than one."),
    Flag.optional,
  ),
  size: Flag.String("size").pipe(
    Flag.withDescription("Rent a machine of this size, such as large. `roamspace burst <name>` shows them, with prices."),
    Flag.optional,
  ),
  on: Flag.String("on").pipe(
    Flag.withMetavar("machine"),
    Flag.withDescription("Use this machine of yours, for free. Run `roamspace machine lend` on it first. With --stop: the one to end, also if it is rented."),
    Flag.optional,
  ),
  hours: Flag.Int("hours").pipe(
    Flag.withDescription("It ends after this long, also during a command. 1 to 72, or 4 if you do not say."),
    Flag.optional,
  ),
  idle: Flag.Int("idle").pipe(
    Flag.withMetavar("minutes"),
    Flag.withDescription("It ends after this long without a command there. 30 if you do not say."),
    Flag.optional,
  ),
  stop: Flag.Boolean("stop").pipe(
    Flag.withDescription("End all of them, or the one that you name with --on, after the commands that run there."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Show the extra machines of a workspace, and which ones it can get. Add one of your own with --on, or rent one with --size. Agents run heavy commands there with `away --on <machine> <command>`.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name } = flags;
        yield* checkName(name);
        if (yield* doneThere(machine, yield* (yield* machine.host).status(name))) return;
        if (flags.stop) {
          if (Option.isSome(flags.size) || Option.isSome(flags.cloud))
            return yield* usage("To end one of them, name it with --on. `roamspace list` shows the names.");
          const meant = Option.getOrUndefined(flags.on);
          const extra = yield* extraOf(machine, name);
          const named = extra.filter((one) => one.label === meant);
          const rentals = meant === undefined ? extra : named.length > 0 ? named : extra.filter((one) => one.machine === meant);
          if (rentals.length === 0) return yield* usage(`${name} has no ${meant ?? "extra machine"} from here.`);
          yield* machine.ensureService;
          const stopped = yield* Effect.forEach(rentals, machine.stopBurst, { concurrency: "unbounded" });
          for (const [i, rental] of rentals.entries())
            yield* Console.log(
              stopped[i] === true
                ? `✓ No new commands of ${name} go to ${rental.label}. It ends when the ones under way are done. Follow it with \`roamspace list\`.`
                : `The service on this machine will end ${rental.label}, but it does not react yet. Follow it with \`roamspace list\`.`,
            );
          return;
        }
        const own = Option.getOrUndefined(flags.on);
        // Renting costs money, so it never happens by leaving something out.
        if (own === undefined && Option.isNone(flags.size)) {
          if (Option.isSome(flags.hours) || Option.isSome(flags.idle))
            return yield* usage(`Say which machine, with --on or --size. \`roamspace burst ${name}\` shows them.`);
          return yield* showExtra(machine, name);
        }
        const hours = Option.getOrElse(flags.hours, () => 4);
        const idleMinutes = Option.getOrElse(flags.idle, () => 30);
        if (hours < 1 || hours > 72) return yield* usage("Use 1 to 72 for --hours.");
        if (idleMinutes < 1) return yield* usage("Use 1 or more for --idle.");
        if (own !== undefined && (Option.isSome(flags.cloud) || Option.isSome(flags.size)))
          return yield* usage("Use --on without --cloud and --size.");
        if (Option.getOrUndefined(flags.cloud) === OWN)
          return yield* usage("Name one of your own machines with --on.");
        const size = Option.getOrUndefined(flags.size);
        // Before every provider is asked for its prices.
        if (own === undefined) yield* machine.cloudNamed(Option.getOrNull(flags.cloud));
        const providers = (own === undefined ? yield* machine.offers : []).filter(
          ({ cloud }) => cloud !== OWN && Option.getOrElse(flags.cloud, () => cloud) === cloud,
        );
        const [provider] = providers;
        const offer = provider?.offers.find((one) => one.size === size);
        if (providers.length === 1 && provider?.problem === null && offer === undefined)
          return yield* usage(
            `${provider.cloud} has no size ${size}. Choose from:\n${listOffers(provider.offers, provider.currency)}`,
          );
        const price = providers.length === 1 && offer ? `, for ${priceOf(offer, provider!.currency)}` : "";
        // It watches the rented machine and deletes it.
        yield* machine.ensureService;
        const from = own === undefined ? yield* machine.cloudNamed(Option.getOrNull(flags.cloud)) : OWN;
        if (CLOUDS[from]?.ownerOnly) yield* Console.log(`About ${from}: ${CLOUDS[from]!.ownerOnly}`);
        const rental = yield* machine.burst({
          name,
          cloud: own === undefined ? Option.getOrNull(flags.cloud) : OWN,
          size: own ?? size,
          hours,
          idleMinutes,
          tell: Console.log,
        });
        yield* Console.log(
          `✓ ${name} can use ${rental.label}, ${own !== undefined ? "your own machine" : `rented from ${rental.cloud}${price}`}.\n\n${own === undefined ? "Tell an agent to use it. Commands only go there by name, because the provider can see the project" : "Agents run heavy commands there with `away <command>`, or by name if there are more machines"}:\n  away --on ${rental.label} <command>\n\nThe rest stays here. ${own === undefined ? "The machine" : "The container there"} is deleted after ${idleMinutes} min without such a command, and at ${clockTime(rental.until)} at the latest. End it earlier with:\n  roamspace burst ${name} --stop --on ${rental.label}`,
        );
      }),
    ),
  ),
);

const relayCommand = Command.make("relay", {
  ...homeFlag,
  name: nameArgument,
  request: Argument.String("request").pipe(
    Argument.withDescription("What you want done there, in your own words. Without it, this shows the latest session."),
    Argument.optional,
  ),
}).pipe(
  Command.withDescription(
    "Let agents ask for commands on a machine that only you can reach. There, you choose what needs your approval.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name } = flags;
        yield* checkName(name);
        // What an agent or a script runs ends up in a transcript.
        if (Option.isSome(flags.request) && !(process.stdin.isTTY && process.stdout.isTTY))
          return yield* usage("Run this yourself, in a terminal. It shows a secret that only you may have.");
        // scripts/build.mjs puts it in there.
        const program = Option.isSome(flags.request) && isSea() ? new Uint8Array(getRawAsset("relay")) : undefined;
        // Before the relay reads where the storage is.
        const problem = Option.isNone(flags.request) ? null : yield* machine.notPublic;
        const relay = yield* machine.relay;
        if (Option.isNone(flags.request)) {
          const session = yield* relay.history(name);
          if (session === undefined) return yield* Console.log(`There was no session for ${name} on this machine.`);
          const { there } = session;
          yield* Console.log(`You asked: ${session.goal}${there === undefined ? "" : `\nOn ${there.host}, as ${there.user}`}`);
          for (const { n, at, command, risk, fits, reason, decision, code, isAuto } of session.steps)
            yield* Console.log(
              // The mark shows that a line is from the command.
              `\n#${n}${at === undefined ? "" : `, ${new Date(at * 1000).toTimeString().slice(0, 5)}`}\n${command.replace(/^/gmu, "| ")}\n  Risk: ${risk}. ${reason}\n  ${isAuto ? `By itself, because you ${fits === "yes" ? "asked for it" : "gave Full access"}. ` : ""}${decision === undefined ? `No answer yet${session.isAway ? ", as far as this machine knows. The storage cannot be reached now" : ""}` : DECISIONS[decision]}${code === undefined ? "" : `, exit code ${code}`}`,
            );
          return;
        }
        if (program === undefined) return yield* usage("This is not the packaged roamspace, so it has no program for the other machine. Run `pnpm build` first.");
        yield* machine.ensureService;
        if (problem !== null) yield* Console.log(`The other machine has to be on your tailnet. ${problem}\n`);
        const { id, line, code, minutes, hours, unknown } = yield* relay.start(name, flags.request.value, program);
        if (unknown.length > 0)
          yield* Console.log(
            `The session before this one is over. Nobody here knows whether ${unknown.length === 1 ? "its last command" : "these commands"} ran, so look on the other side:\n${unknown.join("\n").replace(/^/gmu, "  ")}\n`,
          );
        yield* Console.log(
          `1. Paste this line on the other machine. It gets a program from your storage, checks it, and starts it:\n\n${line}\n\n   Does it say \"Permission denied\"? Then programs may not start in that folder. Go to another one, and paste it again.\n\n2. Type this code there. It works once, in the next ${minutes} minutes. Keep it to yourself until then:\n\n   ${code}\n\nWaiting for the other machine. Ctrl-C stops only this waiting.`,
        );
        const there = yield* relay.joined(name, id);
        if (there === undefined) return yield* usage("The code was not used in time, or this session is over. Run this again for a new one.");
        yield* Console.log(
          `\n✓ Connected, as ${there.user} on ${there.host}. The code does not work anymore.\n\n3. Tell an agent in ${name} what you want done there. It knows \`away --relay\`. The session lasts ${hours} hours at most.`,
        );
      }),
    ),
  ),
);
const DECISIONS = {
  ran: "Ran, and the agent got the output",
  withheld: "Ran, and you kept the output",
  refused: "You refused it",
  expired: "Did not run, because it waited too long",
  bye: "Did not run, because you stopped",
  unknown: "Nobody here knows whether it ran",
};

const encodeInvite = Schema.encodeEffect(Schema.fromJsonString(WorkspaceMachine.MachineInvite));
const decodeInvite = Schema.decodeEffect(Schema.fromJsonString(WorkspaceMachine.MachineInvite));
const JoinReply = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.NonEmptyString,
    command: Schema.NonEmptyString,
    /** What it needs before it can run workspaces. Missing from a roamspace of before 0.19.0. */
    lacks: Schema.optionalKey(Schema.Array(Schema.String)),
    /** The storage is now what was the second copy that it made. */
    wasCopy: Schema.optionalKey(Schema.Boolean),
  }),
);

const decodeJoinReply = Schema.decodeEffect(JoinReply);
const encodeJoinReply = Schema.encodeEffect(JoinReply);


const REMOTE = '"$HOME/.local/bin/roamspace"';

/** Puts this program on another machine, unless it has the same one. */
const copyTo = Effect.fn("cli.copyTo")(function* (target: string, executable: string | null) {
  if (executable === null)
    return yield* usage("This is not the packaged program, so it cannot be copied. Pass --command.");
  const sh = (script: string) => `sh -c ${quote(script)}`;
  yield* step(`Looking at ${target}`);
  const [system, theirs] = (yield* runOn(
    target,
    sh(`uname -sm; sha256sum ${REMOTE} 2>/dev/null || true`),
  )).split("\n");
  if (system !== "Linux x86_64")
    return yield* usage(`${target} is ${system}. Workspaces need Linux on x86_64.`);
  const ours = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(executable)).digest("hex");
  if (theirs?.split(" ")[0] !== ours) {
    yield* step(`Copying roamspace to ${target}`);
    // A running service keeps the old file until it restarts.
    yield* runOn(
      target,
      sh(
        // A connection that breaks looks like the end of the file.
        `set -e; mkdir -p "$HOME/.local/bin"; cat > ${REMOTE}.next; [ "$(sha256sum < ${REMOTE}.next)" = "${ours}  -" ] || { rm ${REMOTE}.next; echo "It did not arrive whole, so nothing changed." >&2; exit 1; }; chmod 755 ${REMOTE}.next; mv ${REMOTE}.next ${REMOTE}`,
      ),
      { file: executable },
    );
  }
  return REMOTE;
});

const machineAddCommand = Command.make("add", {
  ...homeFlag,
  target: Argument.String("ssh-target").pipe(
    Argument.withDescription("Host from your SSH config, or user@host."),
  ),
  shareLogin: Flag.Boolean("share-login").pipe(
    Flag.withDescription("Also copy this machine's agent sign-in file."),
    Flag.withDefault(false),
  ),
  command: Flag.String("command").pipe(
    Flag.withDescription("Command that runs roamspace there. By default this program is copied to it."),
    Flag.optional,
  ),
}).pipe(
  Command.withDescription(
    "Let another machine run your workspaces. It needs SSH, Podman and btrfs, and gets full access to your saves.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const invite = yield* encodeInvite(yield* machine.invite(flags.target, flags.shareLogin));
        const command = Option.isSome(flags.command)
          ? flags.command.value
          : yield* copyTo(flags.target, machine.executable);
        yield* step(`Setting up ${flags.target}`);
        const reply = yield* runOn(flags.target, `${command} join`, invite);
        const joined = yield* decodeJoinReply(reply.split("\n").at(-1) ?? "");
        yield* machine.addPeer(joined.name, { target: flags.target, command: joined.command });
        if (joined.wasCopy === true) yield* Console.log(`${WAS_COPY}\n`);
        const { lacks } = joined;
        if (lacks === undefined)
          return yield* Console.log(`✓ ${joined.name} is added. Its roamspace is older, and does not say if it can run workspaces. \`roamspace doctor\` there does.`);
        if (lacks.length > 0)
          return yield* Console.log(
            `✓ ${joined.name} is added. It can lend its free compute: run \`roamspace machine lend\` there.\n\nIt cannot run workspaces yet. For that:\n${lacks.map((one) => `  - ${one}`).join("\n")}\nThen add it again.`,
          );
        yield* Console.log(
          `✓ ${joined.name} can run your workspaces.${flags.shareLogin ? "" : "\n  If its agents are not signed in yet, add --share-login to copy this machine's sign-in file."}\n\nMove one there with:\n  roamspace move <name> ${joined.name}`,
        );
      }),
    ),
  ),
);

const machineLendCommand = Command.make("lend", {
  ...homeFlag,
  address: Flag.String("address").pipe(
    Flag.withDescription("An IPv4 address of this machine that your others can reach. Default: the one on Tailscale."),
    Flag.optional,
  ),
  off: Flag.Boolean("off").pipe(
    Flag.withDescription("End that, also during a command."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Let workspaces on your other machines run heavy commands on this one, in an empty container. Your own work here goes first.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        if (flags.off) {
          const done = yield* machine.stopLending;
          return yield* Console.log(
            done
              ? "✓ This machine does not lend anymore, and nothing of others is left on it."
              : "This machine does not lend anymore. The service still deletes what is here. See `journalctl --user -u roamspace`.",
          );
        }
        // It starts and deletes the containers.
        yield* machine.ensureService;
        const address = yield* machine.lend(Option.getOrUndefined(flags.address));
        yield* Console.log(
          `✓ Workspaces on your other machines can run commands here, at ${address}.\n\nIn such a workspace:\n  away --status\n  away --on ${NodeOS.hostname()} <command>\n\nEnd it with:\n  roamspace machine lend --off`,
        );
      }),
    ),
  ),
);

/** What a machine tells the others about itself. */
const About = Schema.fromJsonString(Schema.Struct({ lacks: Schema.Array(Schema.String) }));

const machineListCommand = Command.make("list", homeFlag).pipe(
  Command.withDescription("Show your machines, what they can do, and what they have."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { here, keeper, machines, missing } = yield* machine.known;
        const now = yield* Clock.currentTimeMillis;
        const width = Math.max(...machines.map(({ name }) => name.length)) + 3;
        const lines = yield* Effect.forEach(
          machines,
          Effect.fnUntraced(function* ({ name, peer, lender, has }) {
            const lacks =
              name === here
                ? yield* machine.lacks
                : peer === undefined
                  ? []
                  : yield* askAbout(peer).pipe(
                      Effect.map((about) => about.lacks),
                      Effect.orElseSucceed(() => undefined),
                    );
            const state =
              name === here
                ? "this machine"
                : peer === undefined
                  ? "was not added from here"
                  : lacks === undefined
                    ? "does not answer, or has an older roamspace"
                    : lacks.length > 0
                      ? "cannot run workspaces yet"
                      : "can run workspaces";
            const lends = lender !== undefined && now - lender.at < SILENT_MS ? lender : undefined;
            const users = new Set(lends?.loans.map((loan) => `${loan.name} on ${loan.from}`));
            const facts = [
              `${state}${lends === undefined ? "" : `, and lends: ${lends.cpus} CPUs, ${lends.memory.total} GB`}`,
              ...(name.toLowerCase() === keeper?.toLowerCase() ? ["Keeps the storage"] : []),
              ...(users.size === 0 ? [] : [`Used by ${[...users].join(", ")}`]),
              ...(has.length === 0 ? [] : [`Has ${has.join(", ")}`]),
              ...(lacks === undefined || lacks.length === 0 ? [] : ["To run workspaces, it needs:"]),
            ];
            return [`${name.padEnd(width)}${facts.join(". ")}`, ...(lacks ?? []).map((one) => `  - ${one}`)].join("\n");
          }),
          { concurrency: "unbounded" },
        );
        yield* Console.log(lines.join("\n"));
        if (missing !== null) yield* Console.log(`\nMachines and workspaces can be missing here. ${missing}`);
      }),
    ),
  ),
);

const fixFor = (target: string) => `run here: roamspace machine add ${target}`;
/** Gives each of these machines how to reach the storage now. */
const tellOthers = Effect.fnUntraced(function* (
  machine: WorkspaceMachine.WorkspaceMachine["Service"],
  others: ReadonlyArray<{ readonly name: string; readonly peer: Peer | undefined }>,
  texts: { readonly has: string; readonly needs: string; readonly byHand: string },
  removed?: string,
) {
  const left: string[] = [];
  for (const { name, peer } of others)
    yield* (
      peer === undefined
        ? Effect.fail(texts.byHand)
        : Effect.gen(function* () {
            const invite = yield* encodeInvite({ ...(yield* machine.invite(peer.target, false)), ...(removed === undefined ? {} : { removed }) });
            yield* runOn(peer.target, `${peer.command} join`, invite);
          }).pipe(Effect.mapError((error) => `${reasonOf(error).slice(-300)}\n  Solve that, and ${fixFor(peer.target)}`))
    ).pipe(
      Effect.andThen(Console.log(`✓ ${name} ${texts.has}.`)),
      Effect.catch((how) => {
        left.push(name);
        return Console.log(`✗ ${name} ${texts.needs}: ${how}`);
      }),
    );
  return left;
});

const machineRemoveCommand = Command.make("remove", {
  ...homeFlag,
  name: Argument.String("machine").pipe(Argument.withDescription("Its name in `roamspace machine list`.")),
  storage: Flag.String("storage").pipe(
    Flag.withDescription("Only with a bucket of your own: a file as for `setup`, with a new key for the same bucket."),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(Flag.withDescription("Without asking first. Required from a script."), Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Take the access to your saves away from a machine that you lost or do not use anymore. Your others get new keys."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name } = flags;
        const { here, keeper, accessKeyId, machines, missing } = yield* machine.known;
        if (keeper !== null && keeper !== here)
          return yield* usage(`Only the machine that keeps your storage can make new keys. Run this on ${keeper}.`);
        const others = machines.filter((one) => one.name !== here);
        const gone = others.find((one) => one.name === name);
        const names = others.map((one) => one.name).join(", ") || "none";
        if (name === here) return yield* usage(`${name} is this machine. You can remove: ${names}.`);
        // It can be one that is not known here, such as the one that added all others. Or a typing mistake, which only a person sees.
        if (gone === undefined && (flags.yes || !isTerminal()))
          return yield* usage(
            `Nothing changed, because ${name} is not in the list of your machines: ${names}.${missing === null ? "" : ` ${missing}`} Is the name right? Then run this in a terminal, without --yes.`,
          );
        const isBucket = keeper === null;
        if (isBucket && Option.isNone(flags.storage))
          return yield* usage(
            `Nothing changed, because only your provider can make keys for your bucket. Make a second key for this bucket there, put it in a file as for \`roamspace setup --storage\`, and run:\n  roamspace machine remove ${name} --storage <file>`,
          );
        const storage = isBucket && Option.isSome(flags.storage) ? yield* readStorage(flags.storage.value) : null;
        if (storage?.accessKeyId === accessKeyId)
          return yield* usage("Nothing changed, because that file has the key that is in use now. Put the new one in it.");

        const rest = others.filter((one) => one !== gone);
        const theirs = isBucket ? "the new key" : "the new keys";
        const byHand = isBucket ? "run there: roamspace setup --storage <file>" : fixFor("<ssh-target>");
        const has = gone?.has ?? [];
        const [only, ...more] = has;
        yield* Console.log(
          [
            ...(gone === undefined
              ? [`${name} is not in the list of your machines. Only these will have access after this: ${[here, ...others.map((one) => one.name)].join(", ")}.`]
              : []),
            isBucket
              ? `This gives your other machines the new key, so that you can delete the old one, which ${name} has.`
              : `This gives the storage new keys, so that ${name} cannot read or change your saves anymore.`,
            ...(missing === null ? [] : [`It is not known which workspaces ${name} has. ${missing}`]),
            ...(only === undefined
              ? []
              : [
                  `${has.join(", ")} ${more.length === 0 ? "is" : "are"} still there. Do you have that machine? Then first run \`roamspace release ${more.length === 0 ? only : "<name>"}\` on it${more.length === 0 ? "" : " for each"}. If not, what came after the last save is lost.`,
                ]),
            ...rest.flatMap((one) =>
              one.peer === undefined
                ? [`${one.name} was not added from here, so it does not get ${theirs}, and ${isBucket ? "cannot save once the old one is deleted" : "stops saving"} until you ${byHand}`]
                : [],
            ),
          ].join("\n"),
        );
        if (!(yield* confirm(`Remove ${name}?`, flags.yes))) return;

        const before = (yield* machine.main).name;
        yield* machine.replaceKey(storage);
        const made = yield* Effect.orElseSucceed(Effect.map(machine.copies, (all) => Object.entries(all).filter(([, { by }]) => by === name)), () => []);
        yield* machine.forgetMachine(name);
        yield* Console.log(`✓ ${isBucket ? "This machine has the new key" : "The storage has new keys"}, and ${name} is removed.`);
        const left = yield* tellOthers(machine, rest, { has: `has ${theirs}`, needs: `still needs ${theirs}`, byHand }, name);
        for (const [copy, { place, every, only }] of made)
          yield* Console.log(
            `Nobody makes the copy ${copy} in ${place} now. To let another machine do that, run there:\n  roamspace storage add ${copy} ${place.startsWith("/") ? "--to <folder>" : "--storage <file>"} --every ${every}${(only ?? []).map((one) => ` --only ${one}`).join("")}`,
          );
        const copies = yield* Effect.orElseSucceed(machine.copies, () => ({}) as Readonly<Record<string, CopyState>>);
        const shared = yield* Effect.orElseSucceed(machine.primaries, () => ({}) as Readonly<Record<string, string>>);
        const known = Object.entries({ ...Object.fromEntries(Object.entries(copies).flatMap(([copy, { place, wasMain }]) => (wasMain === true ? [[copy, place]] : []))), ...shared });
        for (const [copy, place] of known.filter(([copy]) => copy !== before))
          yield* Console.log(
            `${name} can know the key of ${copy} in ${place} too, because ${shared[copy] === undefined ? "that was your storage" : "workspaces have or had their saves there"}. Make a new one at your provider, and run ${copies[copy] === undefined ? "on one of your machines" : `on ${copies[copy].by}`}:\n  roamspace storage add ${copy} --storage <file>\nThen delete the old one.`,
          );
        for (const one of has)
          yield* Console.log(`Continue ${one} from its last save: roamspace start ${one} --${CONTINUE_FLAG}`);
        yield* Console.log(
          `${name} still has what was on it: the save key, your agents' API keys, and the files and sign-ins of workspaces that ran there.\nIs it stolen? This says what to replace: https://github.com/rhernaus/roamspace/blob/main/docs/what-broke.md#a-machine-is-stolen-or-sold`,
        );
        if (isBucket)
          yield* Console.log(
            `\n${left.length === 0 ? "Now" : `First give ${left.join(", ")} the new key. Then`} delete the old key ${accessKeyId} at your provider. Until then, ${name} can still read and delete everything.`,
          );
      }),
    ),
  ),
);

const everyFlag = Flag.Literals("every", EVERY).pipe(Flag.withDescription("When to make it again: each hour, each night at 3:00, or never by itself."), Flag.optional);
const onlyFlag = Flag.String("only").pipe(
  Flag.withMetavar("workspace"),
  Flag.withDescription("Copy only this workspace. Repeat for more, or use `all`. What the copy has of others goes from it after a week."),
  Flag.atLeast(0),
);
const askedOf = (flags: { readonly every: Option.Option<Every>; readonly only: ReadonlyArray<string> }) => ({
  ...(Option.isNone(flags.every) ? {} : { every: flags.every.value }),
  ...(flags.only.length === 0 ? {} : { only: flags.only.includes("all") ? null : flags.only }),
});
const sayCopied = ({ place, until, size, added, workspaces, problem }: Effect.Success<ReturnType<WorkspaceMachine.WorkspaceMachine["Service"]["copy"]>>) =>
  Effect.suspend(() => {
    if (problem === null)
      return Console.log(`✓ ${place} has all saves of ${workspaces === 1 ? "1 workspace" : `${workspaces} workspaces`}, until ${clockTime(until)}: ${sizeOf(size)}, of which ${sizeOf(added)} is new.`);
    process.exitCode = 1;
    return Console.log(`✗ ${place} does not have all. ${problem}\nAll else is copied. Of what is missing, the copy from before stays, if there is one.`);
  });
const copyName = Argument.String("name").pipe(Argument.withDescription("Its name in `roamspace storage`."));

const storageAddCommand = Command.make("add", {
  ...homeFlag,
  name: Argument.String("name").pipe(Argument.withDescription("What you call it, such as `nas`.")),
  to: Flag.String("to").pipe(
    Flag.withMetavar("folder"),
    Flag.withDescription("In this folder on this machine, on another disk than that of the storage. The disk needs ext4 or btrfs."),
    Flag.optional,
  ),
  storage: Flag.String("storage").pipe(Flag.withMetavar("file"), Flag.withDescription("In an empty S3 bucket: a file as for `setup`."), Flag.optional),
  every: everyFlag,
  only: onlyFlag,
}).pipe(
  Command.withDescription(
    "Keep a copy of the storage at one more place. This machine makes it: now, and then each night. Use the same name and place again to give it a new key, or to let this machine make it from now on.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name } = flags;
        if (!/^[a-z0-9][\w.-]{0,62}$/iu.test(name)) return yield* usage(`${name} is not a name for a copy. Use letters, digits and dashes, such as nas.`);
        if (Option.isSome(flags.to) === Option.isSome(flags.storage)) return yield* usage("Say where, with --to <folder> or --storage <file>.");
        const main = yield* machine.main;
        if (name === main.name) return yield* usage(`${name} is the storage itself. Choose another name.`);
        const to = Option.isSome(flags.to) ? { folder: NodePath.resolve(flags.to.value) } : { storage: yield* readStorage(Option.getOrThrow(flags.storage)) };
        const asked = askedOf(flags);
        if (asked.every !== "never") yield* machine.ensureService;
        const made = yield* machine.copy(name, { to, ...asked });
        yield* sayCopied(made);
        yield* Console.log(
          `This machine makes it ${made.every === "never" ? `only when you run: roamspace storage copy ${name}` : `${WHEN[made.every]} now. To change that: roamspace storage copy ${name} --every <hour|night|never>`}\nYou need the save key to use it. It is not in the copy, so keep it somewhere else too.\nHow to get everything back: https://github.com/rhernaus/roamspace/blob/main/docs/what-broke.md#the-storage-is-lost`,
        );
      }),
    ),
  ),
);

const storageCopyCommand = Command.make("copy", { ...homeFlag, name: copyName, every: everyFlag, only: onlyFlag }).pipe(
  Command.withDescription("Make a copy now, and wait until that is done. It only copies what is new. With --every or --only, it stays like that from now on."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const asked = askedOf(flags);
        if (asked.every !== undefined && asked.every !== "never") yield* machine.ensureService;
        const made = yield* machine.copy(flags.name, asked);
        yield* sayCopied(made);
        if (Object.keys(asked).length > 0) yield* Console.log(`From now on: ${whatIn(made)}, ${WHEN[made.every]}.`);
      }),
    ),
  ),
);

const storageRemoveCommand = Command.make("remove", { ...homeFlag, name: copyName }).pipe(
  Command.withDescription("Make this copy no more. Its files stay where they are."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        if (flags.name === (yield* machine.main).name) return yield* usage(`${flags.name} is the storage itself, so it has to stay.`);
        yield* Console.log(`✓ This machine does not make the copy ${flags.name} anymore. Its files stay in ${yield* machine.removeCopy(flags.name)}.`);
      }),
    ),
  ),
);

/** The machines that would not follow: those with an older version, and those that never said theirs. */
const mustFollow = Effect.fnUntraced(function* (machine: WorkspaceMachine.WorkspaceMachine["Service"], copy: string, isForAll: boolean) {
  const noAnswer = (detail: string) => usage(`Nothing changed. ${detail}${isForAll ? `\nIs your storage gone for good? Then go on with what ${copy} has: roamspace storage primary ${copy} --lost` : ""}`);
  const { here, machines, missing } = yield* machine.known;
  if (missing !== null) return yield* noAnswer(missing);
  const said = yield* Effect.catch(machine.said, ({ message }) => noAnswer(message));
  const late = [...new Set([...machines.map(({ name }) => name), ...Object.keys(said)])].filter((name) => name !== here && (said[name] === undefined || isNewer(version, said[name].version)));
  if (late.length === 0) return;
  const one = late.length === 1;
  return yield* usage(
    `Nothing changed, because ${late.join(", ")} ${one ? "does" : "do"} not have roamspace ${version} yet, and ${isForAll ? "would not follow to the new place" : "cannot work with a workspace that has a place of its own"}. Update ${one ? "it" : "them"}: roamspace update --all\nFor a machine that you do not have anymore: roamspace machine remove <name>`,
  );
});

/** Gives only these workspaces another place for their saves. */
const movePlaces = Effect.fnUntraced(function* (machine: WorkspaceMachine.WorkspaceMachine["Service"], name: string, workspaces: ReadonlyArray<string>, isLost: boolean, yes: boolean) {
  const main = yield* machine.main;
  if (isLost) {
    const found: string[] = [];
    for (const workspace of workspaces) {
      const at = yield* machine.lastSaveIn(name, workspace);
      found.push(`  ${workspace}: ${at === null ? "never saved" : `work until ${clockTime(at)}`}`);
    }
    yield* Console.log([`${name} has:`, ...found, "A workspace that runs now goes on with all its work. One that does not, goes back to these times.", "Will its own storage work again soon? Then wait for that."].join("\n"));
    if (!(yield* confirm(`Go on with ${name}?`, yes))) return;
  } else yield* mustFollow(machine, name, false);
  for (const workspace of workspaces) {
    yield* isLost ? machine.goOnIn(name, workspace) : machine.moveSaves(name, workspace);
    yield* Console.log(`✓ ${workspace} has its saves in ${name} from now on.`);
  }
  if (name === main.name) return;
  yield* machine.ensureService;
  const { every } = (yield* machine.copies)[name] ?? { every: "never" as const };
  yield* Console.log(`${main.name} keeps a copy of ${workspaces.length === 1 ? "it" : "them"}, which this machine makes ${WHEN[every]}. To go back: roamspace storage primary ${main.name} ${workspaces.join(" ")}`);
});

const storagePrimaryCommand = Command.make("primary", {
  ...homeFlag,
  name: copyName,
  workspaces: Argument.String("workspace").pipe(Argument.withDescription("Only for these workspaces. The place then has to be a bucket."), Argument.variadic()),
  lost: Flag.Boolean("lost").pipe(Flag.withDescription("The storage that they have now does not work anymore. Go on with what this copy has."), Flag.withDefault(false)),
  yes: Flag.Boolean("yes").pipe(Flag.withDescription("Without asking first. Required from a script."), Flag.withDefault(false)),
}).pipe(
  Command.withDescription(
    "Make this copy the storage of all your workspaces, or only the place for the saves of some. They go on meanwhile, and the place from before keeps a copy, so that you can go back.",
  ),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name, workspaces } = flags;
        const before = yield* machine.main;
        if (workspaces.length > 0) {
          if (flags.lost && !flags.yes && !isTerminal()) return yield* usage("Not a terminal, so nothing changed. Confirm with --yes.");
          return yield* movePlaces(machine, name, workspaces, flags.lost, flags.yes);
        }
        if (name === before.name)
          return yield* Console.log(`${name} is the storage of all already, in ${before.place}.\nFor a workspace that has its saves in another place: roamspace storage primary ${name} <workspace>${flags.lost ? " --lost" : ""}`);
        if (!flags.yes && !isTerminal()) return yield* usage("Not a terminal, so nothing changed. Confirm with --yes.");
        if (flags.lost) {
          const { place, until, saved = {}, only } = yield* machine.afterLoss(name);
          const local = yield* Effect.flatMap(machine.host, (host) => host.local);
          const times = Object.entries(saved).sort(([one], [other]) => one.localeCompare(other)).map(([workspace, at]) => `  ${workspace}: work until ${clockTime(at)}`);
          yield* Console.log(
            [
              `${before.name} does not answer, or is empty. ${name} in ${place} has all until ${clockTime(until!)}${only === undefined ? "" : `, only of ${only.join(", ")}`}:`,
              ...(times.length === 0 ? ["  no workspaces"] : times),
              ...local.filter((one) => saved[one] === undefined).map((one) => `  ${one}: not in it. If it runs here now, it goes on and is saved again`),
              "A workspace that runs now goes on with all its work. One that does not, goes back to these times.",
              `Will ${before.name} work again soon, such as after a restart? Then wait for that.`,
            ].join("\n"),
          );
          if (!(yield* confirm(`Go on with ${name}?`, flags.yes))) return;
          const old = yield* machine.replaceLost(name);
          yield* machine.ensureService;
          yield* Console.log(`✓ ${name} is the storage now.${old === null ? "" : ` The one before is in ${old}.`}`);
          const { here, machines, earlier } = yield* machine.known;
          const others = [...machines.filter((one) => one.name !== here), ...earlier.map((one) => ({ name: one, peer: undefined }))];
          // It has the address of the one before.
          if (old === null)
            yield* tellOthers(machine, others, { has: "uses it too", needs: "does not know that yet", byHand: `it was not added from here. Is it still yours? Then ${fixFor("<ssh-target>")}` });
          return yield* Console.log(
            `Do you have another machine? Run \`roamspace machine add <machine>\` for it.\nContinue the workspaces of a machine that is lost: roamspace start <name> --${CONTINUE_FLAG}\nDoes ${before.name} work again later? Then it hears that ${name} took its place. And make a new copy: roamspace storage add <name> --to <folder>`,
          );
        }
        const { place } = yield* machine.ownCopy(name);
        yield* mustFollow(machine, name, true);
        if (!(yield* confirm(`All is copied to ${name}. Then all your machines use that, and ${before.name} becomes its nightly copy. Your workspaces go on. Go on?`, flags.yes))) return;
        yield* machine.ensureService;
        // One that has a third place goes along. A folder cannot be the place of only one.
        for (const { name: workspace, record } of (yield* Effect.flatMap(machine.host, (host) => host.all)).workspaces)
          if (record?.storage !== undefined && record.storage !== name && !isGone(record)) yield* machine.moveSaves(place.startsWith("/") ? before.name : name, workspace);
        // Most of it, while saves go on.
        const made = yield* machine.copy(name, { only: null });
        yield* sayCopied(made);
        if (made.problem !== null) return yield* usage("So nothing else changed.");
        yield* machine.makePrimary(name);
        yield* Console.log(
          `✓ ${name} is the storage now.\nYour other machines go there by themselves, within some minutes, and one that is off once it is back. ${before.name} is a copy from now on. To go back: roamspace storage primary ${before.name}, on the machine that makes it.`,
        );
      }),
    ),
  ),
);

const storageCommand = Command.make("storage", homeFlag).pipe(
  Command.withDescription("Show where the saves of your workspaces are, and all copies of them."),
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const { name, place } = yield* machine.main;
        const [size, copies, { workspaces }] = yield* Effect.all([Effect.result(machine.storageSize), machine.copies, Effect.flatMap(machine.host, (host) => host.all)], { concurrency: 3 });
        const placed = workspaces.flatMap(({ name: workspace, record }) => (record == null || isGone(record) ? [] : [{ workspace, storage: record.storage }])).sort((one, other) => one.workspace.localeCompare(other.workspace));
        const isApart = placed.some(({ storage }) => storage !== undefined);
        const savesIn = (storage: string | undefined) => placed.flatMap((one) => (one.storage === storage ? [one.workspace] : [])).join(", ");
        yield* Console.log(`Storage ${name}: in ${place}${size._tag === "Success" ? `, with ${sizeOf(size.success)}` : ""}${isApart ? `. For the saves of ${savesIn(undefined) || "no workspace"}` : ""}`);
        const now = yield* Clock.currentTimeMillis;
        for (const [copy, state] of Object.entries(copies)) {
          const own = savesIn(copy);
          if (own !== "") yield* Console.log(`Storage ${copy}: in ${state.place}. For the saves of ${own}`);
          yield* Console.log(lineOfCopy(copy, state, now));
          const back = placed.flatMap(({ workspace, storage }) => (storage === copy && state.back?.[workspace] !== undefined ? [`${workspace} until ${clockTime(state.back[workspace]!)}`] : []));
          if (back.length > 0) yield* Console.log(`Copy in ${name}: ${back.join(", ")}, ${WHEN[state.every]}, by ${state.by}`);
        }
        if (Object.keys(copies).length === 0) yield* Console.log("No copies. To make one: roamspace storage add <name> --to <folder>");
      }),
    ),
  ),
  Command.withSubcommands([storageAddCommand, storageCopyCommand, storageRemoveCommand, storagePrimaryCommand]),
);

const machineCommand = Command.make("machine").pipe(
  Command.withDescription("Manage the machines that run your workspaces."),
  Command.withSubcommands([machineListCommand, machineAddCommand, machineRemoveCommand, machineLendCommand]),
);

const joinCommand = Command.make("join", homeFlag).pipe(
  Command.unlisted,
  Command.withHandler((flags) =>
    withMachine(
      flags,
      Effect.fnUntraced(function* (machine) {
        const stdio = yield* Stdio.Stdio;
        const invite = yield* stdio.stdin.pipe(
          Stream.decodeText(),
          Stream.mkString,
          Effect.flatMap(decodeInvite),
          // The other machine logs what this prints, and the invite holds keys.
          Effect.mapError(
            () =>
              new CliError.UserError({
                cause: "workspace",
                userMessage: "The invite was unreadable. Both machines need the same roamspace version.",
              }),
          ),
        );
        const { name, wasCopy } = yield* machine.setup(invite);
        if (invite.removed !== undefined) yield* machine.forgetMachine(invite.removed);
        if (invite.rented !== true) yield* machine.ensureService;
        yield* Console.log(yield* encodeJoinReply({ name, command: machine.command, ...(invite.rented === true ? {} : { lacks: yield* machine.lacks }), ...(wasCopy ? { wasCopy } : {}) }));
      }),
    ),
  ),
);

const aboutCommand = Command.make("about", { ...homeFlag, for: Flag.String("for").pipe(Flag.optional) }).pipe(
  Command.unlisted,
  Command.withHandler((flags) =>
    withMachine(flags, (machine) =>
      (Option.isNone(flags.for) ? machine.lacks : machine.lacksFor(flags.for.value)).pipe(
        Effect.flatMap((lacks) => Schema.encodeEffect(About)({ lacks })),
        Effect.flatMap((text) => Console.log(text)),
      ),
    ),
  ),
);

const refreshCommand = Command.make("refresh", homeFlag).pipe(
  Command.unlisted,
  Command.withHandler((flags) => withMachine(flags, (machine) => machine.refresh)),
);

/** `update --all --restart` of 0.21.0 to 0.26.1 runs this on each machine, with this program. */
const restartsCommand = Command.make("restarts", { ...homeFlag, ask: Flag.Boolean("ask").pipe(Flag.withDefault(false)) }).pipe(
  Command.unlisted,
  Command.withHandler((flags) =>
    withMachine(flags, (machine) => Effect.flatMap(machine.restarts(flags.ask), (all) => Console.log(JSON.stringify(all)))),
  ),
);

const prepareCommand = Command.make("prepare", {
  ...homeFlag,
  image: Argument.String("image"),
}).pipe(
  Command.unlisted,
  Command.withHandler((flags) =>
    withMachine(flags, (machine) => machine.prepareImage(flags.image)),
  ),
);

const runCommand = Command.make("run", homeFlag).pipe(
  Command.withDescription(
    "Keep this machine's workspaces running and saved. The background service runs this.",
  ),
  Command.withHandler((flags) => withMachine(flags, (machine) => Effect.provideService(machine.run, Steps, undefined))),
);

export const command = Command.make("roamspace").pipe(
  Command.withDescription(
    "Let T3 Code agents use the free compute on your other machines, and move whole workspaces between them. Unofficial.",
  ),
  Command.withSubcommands([
    setupCommand,
    createCommand,
    connectCommand,
    execCommand,
    screensCommand,
    listCommand,
    doctorCommand,
    notifyCommand,
    updateCommand,
    moveCommand,
    burstCommand,
    relayCommand,
    startCommand,
    restartCommand,
    saveCommand,
    restoreCommand,
    thinCommand,
    releaseCommand,
    deleteCommand,
    machineCommand,
    storageCommand,
    secretCommand,
    cloudCommand,
    joinCommand,
    aboutCommand,
    prepareCommand,
    refreshCommand,
    restartsCommand,
    runCommand,
  ]),
);

export const { version } = packageJson;
