import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import { isSea } from "node:sea";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";

import packageJson from "../package.json" with { type: "json" };
import { CloudError, CLOUDS } from "./clouds.ts";
import * as ProcessRunner from "./ProcessRunner.ts";
import * as WorkspaceContainers from "./Containers.ts";
import * as WorkspaceContents from "./Contents.ts";
import type { WorkspaceRuns } from "./Contents.ts";
import * as WorkspaceHost from "./Host.ts";
import * as WorkspaceRecords from "./Records.ts";
import {
  bootScript,
  GIVE_BACK_MS,
  limitStorage,
  REACH_IMAGES,
  reachWorkspace,
  READY,
  Rental,
  Rented,
  RUNNING,
} from "./rented.ts";
import * as WorkspaceSaves from "./Saves.ts";

const Machine = Schema.Struct({
  name: Schema.NonEmptyString,
  engine: Schema.NonEmptyArray(Schema.NonEmptyString),
  dns: Schema.Array(Schema.NonEmptyString),
  /** Its key file then holds one workspace's own key. */
  rented: Schema.optionalKey(Rented),
});
const Clouds = Schema.Record(Schema.String, Schema.Struct({ key: Schema.NonEmptyString }));
const Peers = Schema.Record(
  Schema.String,
  Schema.Struct({ target: Schema.NonEmptyString, command: Schema.NonEmptyString }),
);
export type WorkspacePeer = (typeof Peers.Type)[string];

/** Everything another machine of the same owner needs. Travels over SSH's standard input only. */
export const MachineInvite = Schema.Struct({
  storage: WorkspaceRecords.WorkspaceStorage,
  saveKey: Schema.NonEmptyString,
  login: Schema.NullOr(Schema.String),
  dns: Schema.Array(Schema.NonEmptyString),
  /** Names of the owner's other machines. */
  taken: Schema.Array(Schema.String),
  rented: Schema.optionalKey(Rented),
  images: Schema.optionalKey(WorkspaceSaves.ImagesAccess),
});
export type MachineInvite = typeof MachineInvite.Type;

export class WorkspaceSetupError extends Schema.TaggedError<WorkspaceSetupError>()(
  "WorkspaceSetupError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail;
  }
}

export interface BurstInput {
  readonly name: string;
  /** Null for the only one that was added. */
  readonly cloud: string | null;
  readonly size: string | undefined;
  readonly hours: number;
  readonly idleMinutes: number;
  readonly shareLogin: boolean;
  readonly tell: (text: string) => Effect.Effect<void>;
}

/** What the supervisor last ran into, for `roamspace list`. */
const Problem = Schema.Struct({ detail: Schema.String });

const SERVICE = "roamspace.service";
const PREPARED_WITHIN_MS = 25 * 60_000;
const STARTED_WITHIN_MS = 10 * 60_000;
const SILENT_MS = 8 * 60_000;
const SHARE_IMAGES_EVERY = "10 minutes";
const SUPERVISE_EVERY = "10 seconds";
const SAVE_AT_LEAST_EVERY_MS = 5 * 60_000;
const SAVE_RETRY_MAX_MS = 5 * 60_000;
const SLOW_SAVE_MS = 15 * 60_000;

/** This machine's part in the owner's pool: its settings, its service, and the other machines. */
export class WorkspaceMachine extends Context.Service<
  WorkspaceMachine,
  {
    /**
     * Checks the engine and bucket before this machine counts as set up. Without a save key it
     * makes one, or keeps the one an earlier attempt made.
     */
    readonly setup: (
      invite: Omit<MachineInvite, "saveKey"> & { readonly saveKey: string | null },
    ) => Effect.Effect<
      { readonly name: string; readonly saveKey: string; readonly first: boolean },
      | WorkspaceSetupError
      | WorkspaceRecords.StorageUnavailableError
      | WorkspaceRecords.StorageUnsafeError
      | WorkspaceSaves.SaveError
    >;
    /** For the machine at SSH address `target`. */
    readonly invite: (
      target: string,
      withLogin: boolean,
    ) => Effect.Effect<MachineInvite, WorkspaceSetupError>;
    /** The workspace host of a machine that is set up. */
    readonly host: Effect.Effect<WorkspaceHost.WorkspaceHost["Service"], WorkspaceSetupError>;
    /** Gets an image ahead of time. */
    readonly prepareImage: (
      image: string,
      docker: boolean,
    ) => Effect.Effect<void, WorkspaceSetupError | WorkspaceHost.WorkspaceHostError>;
    readonly peers: Effect.Effect<typeof Peers.Type, WorkspaceSetupError>;
    readonly addPeer: (
      name: string,
      peer: WorkspacePeer,
    ) => Effect.Effect<void, WorkspaceSetupError>;
    /** Installs and starts the user service that supervises this machine's workspaces. */
    readonly ensureService: Effect.Effect<void, WorkspaceSetupError>;
    /** Keeps this machine's workspaces running and saved. Never returns. */
    readonly run: Effect.Effect<never, WorkspaceSetupError>;
    readonly problem: (name: string) => Effect.Effect<string | undefined>;
    /** Checks a provider's key and keeps it on this machine. */
    readonly addCloud: (
      cloud: string,
      key: string,
    ) => Effect.Effect<void, WorkspaceSetupError | CloudError>;
    /** Rents a machine and moves the workspace there. If that fails, nothing stays rented. */
    readonly burst: (
      input: BurstInput,
    ) => Effect.Effect<
      Rental,
      | WorkspaceSetupError
      | CloudError
      | WorkspaceRecords.StorageUnavailableError
      | WorkspaceHost.WorkspaceHostError
    >;
    /** Machines this one rented that are not deleted yet. */
    readonly rentals: Effect.Effect<ReadonlyArray<Rental>>;
    /** The command that runs this same program with this same home. */
    readonly command: string;
    /** This program as one file that another machine can run, if it is one. */
    readonly executable: string | null;
    readonly saveKeyFile: string;
  }
>()("roamspace/WorkspaceMachine") {}

export interface SaveProgress {
  /** Runs in the last save that no running turn was part of. */
  savedRuns: number;
  savedAt: number;
}

export const isSaveDue = (saved: SaveProgress, runs: WorkspaceRuns, now: number): boolean =>
  (runs.busy === 0 && runs.total !== saved.savedRuns) ||
  now - saved.savedAt >= SAVE_AT_LEAST_EVERY_MS;

const quoteShell = (value: string) =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
// systemd expands % and $ in ExecStart.
const quoteUnit = (value: string) =>
  `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;

/** Without it no save can be opened. */
const makeSaveKey = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const parts = yield* Effect.all([random.uuidV4(), random.uuidV4()]);
  return parts.join("").replaceAll("-", "");
}).pipe(Effect.orDie);

const make = Effect.fn("WorkspaceMachine.make")(function* (options: { readonly home: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const context = yield* Effect.context<
    | FileSystem.FileSystem
    | Path.Path
    | ProcessRunner.ProcessRunner
    | SecureRandom.SecureRandom
    | HttpClient.HttpClient
  >();
  const root = options.home;
  const files = {
    storage: path.join(root, "storage.json"),
    saveKey: path.join(root, "save.key"),
    login: path.join(root, "login.env"),
    machine: path.join(root, "machine.json"),
    peers: path.join(root, "machines.json"),
    workspaces: path.join(root, "workspaces"),
    images: path.join(root, "images.json"),
    clouds: path.join(root, "clouds.json"),
    rentals: path.join(root, "rentals"),
  };
  const program = isSea()
    ? [process.execPath]
    : [process.execPath, path.resolve(process.argv[1] ?? "")];

  const failed = (detail: string) => (cause: { readonly message: string }) =>
    new WorkspaceSetupError({ detail: `${detail} ${cause.message}`, cause });

  const load = Effect.fn("WorkspaceMachine.load")(function* <A, I>(
    file: string,
    schema: Schema.Codec<A, I>,
  ) {
    if (!(yield* fs.exists(file).pipe(Effect.mapError(failed(`Could not read ${file}.`)))))
      return undefined;
    return yield* fs
      .readFileString(file)
      .pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(schema))),
        Effect.mapError(failed(`Could not read ${file}.`)),
      );
  });
  /** A reader never sees half a file. */
  const storeText = (file: string, contents: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
      const next = `${file}.${process.pid}.next`;
      yield* fs.writeFileString(next, contents, { mode: 0o600 });
      yield* fs.rename(next, file);
    }).pipe(Effect.mapError(failed(`Could not write ${file}.`)));
  const store = <A, I>(file: string, schema: Schema.Codec<A, I>, value: A) =>
    Schema.encodeEffect(Schema.fromJsonString(schema))(value).pipe(
      Effect.mapError(failed(`Could not write ${file}.`)),
      Effect.flatMap((contents) => storeText(file, contents)),
    );

  const succeeds = (command: ReadonlyArray<string>) =>
    runner.run({ command: command[0]!, args: command.slice(1), timeout: "20 seconds" }).pipe(
      Effect.map(({ code }) => code === 0),
      Effect.orElseSucceed(() => false),
    );
  const detectEngine = Effect.gen(function* () {
    for (const engine of [["docker"], ["podman"], ["sudo", "-n", "docker"]] as const)
      if (yield* succeeds([...engine, "info"])) return engine;
    return yield* new WorkspaceSetupError({
      detail:
        "Neither Docker nor Podman works for this user. Install one, or give this user access to it, and try again.",
    });
  });

  const services = (machine: typeof Machine.Type, storage: WorkspaceRecords.WorkspaceStorage) => {
    const user = [process.getuid?.() ?? 1000, process.getgid?.() ?? 1000].join(":");
    const containers = WorkspaceContainers.layer({
      engine: machine.engine,
      dns: machine.dns,
      loginFile: files.login,
      buildDir: path.join(root, "image"),
      helperDir: path.join(root, "docker"),
      user,
    });
    const ports = Layer.mergeAll(
      WorkspaceRecords.layer(storage),
      containers,
      WorkspaceContents.layer,
      WorkspaceSaves.layer({
        storage,
        keyFile: files.saveKey,
        rented: machine.rented !== undefined,
        imagesFile: files.images,
        cacheDir: path.join(root, "cache"),
        binary: path.join(root, "restic"),
      }).pipe(Layer.provide(containers)),
    );
    return WorkspaceHost.layer({ directory: files.workspaces, machine: machine.name }).pipe(
      Layer.provideMerge(ports),
    );
  };

  const configured = Effect.gen(function* () {
    const [machine, storage] = [
      yield* load(files.machine, Machine),
      yield* load(files.storage, WorkspaceRecords.WorkspaceStorage),
    ];
    if (machine === undefined || storage === undefined)
      return yield* new WorkspaceSetupError({
        detail:
          "Workspaces are not set up on this machine. Run `roamspace setup` here, or `roamspace machine add` on a machine that has them.",
      });
    return { machine, storage };
  });
  const built = Effect.gen(function* () {
    const { machine, storage } = yield* configured;
    return yield* Layer.build(services(machine, storage)).pipe(
      Effect.provideContext(context),
      Effect.scoped,
    );
  });
  const host = Effect.map(built, Context.get(WorkspaceHost.WorkspaceHost));

  const prepareImage = (image: string, docker: boolean) =>
    Effect.flatMap(host, (workspaces) => workspaces.prepare(image, docker));

  const setup: WorkspaceMachine["Service"]["setup"] = Effect.fn("WorkspaceMachine.setup")(
    function* (invite) {
      const existing = yield* load(files.storage, WorkspaceRecords.WorkspaceStorage);
      const at = (storage: WorkspaceRecords.WorkspaceStorage) =>
        [storage.endpoint, storage.bucket, storage.prefix].join("/");
      // Local copies would lose the record they are fenced by.
      if (existing !== undefined && at(existing) !== at(invite.storage))
        return yield* new WorkspaceSetupError({
          detail: `This machine already keeps its workspaces in ${at(existing)}. Changing the bucket is not supported.`,
        });
      const enrolled = yield* load(files.machine, Machine);
      // Another engine cannot see the containers this one runs.
      if (enrolled !== undefined && !(yield* succeeds([...enrolled.engine, "info"])))
        return yield* new WorkspaceSetupError({
          detail: `This machine runs its workspaces with \`${enrolled.engine.join(" ")}\`, which does not work now. Fix that first.`,
        });
      const machine = {
        name: NodeOS.hostname(),
        engine: enrolled?.engine ?? (yield* detectEngine),
        dns: invite.dns.length === 0 ? (enrolled?.dns ?? []) : invite.dns,
        ...(invite.rented === undefined ? {} : { rented: invite.rented }),
      };
      // The save tool takes a lock from a machine with its own name for a dead one.
      if (invite.taken.includes(machine.name))
        return yield* new WorkspaceSetupError({
          detail: `Another of your machines is also named ${machine.name}. Give this one its own hostname, then try again.`,
        });
      yield* fs
        .makeDirectory(files.workspaces, { recursive: true, mode: 0o700 })
        .pipe(Effect.mapError(failed(`Could not create ${root}.`)));
      const storedKey = yield* fs
        .readFileString(files.saveKey)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (storedKey !== undefined && invite.saveKey !== null && storedKey !== invite.saveKey)
        return yield* new WorkspaceSetupError({
          detail: `${files.saveKey} holds another save key. Remove ${root} if this machine has no workspaces to keep.`,
        });
      const saveKey =
        storedKey ?? invite.saveKey ?? (yield* makeSaveKey.pipe(Effect.provideContext(context)));
      if (storedKey === undefined) yield* storeText(files.saveKey, saveKey);
      const ports = yield* Layer.build(services(machine, invite.storage)).pipe(
        Effect.provideContext(context),
        Effect.scoped,
      );
      // The key of a rented machine does not reach the test object. Its owner's setup did this.
      if (invite.rented === undefined)
        yield* Context.get(ports, WorkspaceRecords.WorkspaceRecords).verify;
      yield* Context.get(ports, WorkspaceSaves.WorkspaceSaves).prepare;
      if (invite.images !== undefined)
        yield* store(files.images, WorkspaceSaves.ImagesAccess, invite.images);
      if (invite.login !== null) yield* storeText(files.login, invite.login);
      else if (!(yield* fs.exists(files.login).pipe(Effect.orElseSucceed(() => false))))
        yield* storeText(files.login, "");
      yield* store(files.storage, WorkspaceRecords.WorkspaceStorage, invite.storage);
      yield* store(files.machine, Machine, machine);
      // A running service keeps the settings it started with.
      if (
        (yield* succeeds(["systemctl", "--user", "is-active", SERVICE])) &&
        !(yield* succeeds(["systemctl", "--user", "restart", SERVICE]))
      )
        return yield* new WorkspaceSetupError({
          detail: `The settings are saved, but the running service still uses the old ones. Run \`systemctl --user restart ${SERVICE}\`.`,
        });
      return { name: machine.name, saveKey, first: existing === undefined };
    },
  );

  const peers = Effect.map(load(files.peers, Peers), (stored) => stored ?? {});
  const invite = Effect.fn("WorkspaceMachine.invite")(function* (
    target: string,
    withLogin: boolean,
  ) {
    const { machine, storage } = yield* configured;
    const read = (file: string) =>
      fs.readFileString(file).pipe(Effect.mapError(failed(`Could not read ${file}.`)));
    return {
      storage,
      saveKey: yield* read(files.saveKey),
      login: withLogin ? yield* read(files.login) : null,
      dns: machine.dns,
      taken: [
        machine.name,
        ...Object.entries(yield* peers).flatMap(([name, peer]) =>
          peer.target === target ? [] : [name],
        ),
      ],
    };
  });

  const addPeer = Effect.fn("WorkspaceMachine.addPeer")(function* (
    name: string,
    peer: WorkspacePeer,
  ) {
    yield* store(files.peers, Peers, { ...(yield* peers), [name]: peer });
  });

  const ensureService = Effect.gen(function* () {
    const manual = `Keep \`${command} run\` running yourself instead.`;
    if (!(yield* succeeds(["systemctl", "--user", "show-environment"])))
      return yield* new WorkspaceSetupError({
        detail: `This user has no systemd user manager, so nothing would keep workspaces running and saved. ${manual}`,
      });
    const lingering = yield* runner
      .run({ command: "loginctl", args: ["show-user", String(process.getuid?.()), "-P", "Linger"] })
      .pipe(
        Effect.map(({ stdout }) => stdout.trim() === "yes"),
        Effect.orElseSucceed(() => false),
      );
    if (!lingering && !(yield* succeeds(["loginctl", "enable-linger", "--no-ask-password"])))
      return yield* new WorkspaceSetupError({
        detail:
          'Workspaces would stop when you log out. Run `sudo loginctl enable-linger "$(id -un)"` on this machine, then try again.',
      });
    const unit = path.join(NodeOS.homedir(), ".config/systemd/user", SERVICE);
    const text = [
      "[Unit]",
      "Description=roamspace: keeps workspaces running and saved",
      "",
      "[Service]",
      `Environment=${quoteUnit(`ROAMSPACE_HOME=${options.home}`)}`,
      `ExecStart=${[...program, "run"].map(quoteUnit).join(" ")}`,
      // Stopping the supervisor must not stop the workspaces' containers.
      "KillMode=process",
      "Restart=always",
      "RestartSec=5",
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n");
    const current = yield* fs.readFileString(unit).pipe(Effect.orElseSucceed(() => ""));
    if (current !== text) {
      if (current !== "" && !current.includes(quoteUnit(`ROAMSPACE_HOME=${options.home}`)))
        return yield* new WorkspaceSetupError({
          detail: `${unit} already runs workspaces from another folder. ${manual}`,
        });
      yield* storeText(unit, text);
      yield* succeeds(["systemctl", "--user", "daemon-reload"]);
      yield* succeeds(["systemctl", "--user", "restart", SERVICE]);
    }
    if (!(yield* succeeds(["systemctl", "--user", "enable", "--now", SERVICE])))
      return yield* new WorkspaceSetupError({
        detail: `The workspace service did not start. See \`systemctl --user status ${SERVICE}\`.`,
      });
  });

  const cloudOf = Effect.fn("WorkspaceMachine.cloudOf")(function* (name: string) {
    const key = (yield* load(files.clouds, Clouds))?.[name]?.key;
    const connect = CLOUDS[name];
    if (key === undefined || connect === undefined)
      return yield* new WorkspaceSetupError({
        detail: `There is no key for ${name} here. Add it with \`roamspace cloud add ${name} --key <file>\`.`,
      });
    return yield* connect(key).pipe(Effect.provideContext(context));
  });
  const addCloud = Effect.fn("WorkspaceMachine.addCloud")(function* (name: string, key: string) {
    const connect = CLOUDS[name];
    if (connect === undefined)
      return yield* new WorkspaceSetupError({
        detail: `roamspace cannot rent from ${name}. Known: ${Object.keys(CLOUDS).join(", ")}.`,
      });
    const cloud = yield* connect(key).pipe(Effect.provideContext(context));
    yield* cloud.find("roamspace-key-check");
    yield* store(files.clouds, Clouds, { ...(yield* load(files.clouds, Clouds)), [name]: { key } });
  });

  // One file each: a command and the service can both be busy with one.
  const rentalFile = (machine: string) => path.join(files.rentals, `${machine}.json`);
  const keepRental = (rental: Rental) => store(rentalFile(rental.machine), Rental, rental);
  const rentals = Effect.gen(function* () {
    const entries = yield* fs.readDirectory(files.rentals).pipe(Effect.orElseSucceed(() => []));
    const found: Rental[] = [];
    for (const entry of entries.filter((file) => file.endsWith(".json"))) {
      const rental = yield* load(path.join(files.rentals, entry), Rental).pipe(
        Effect.catch((error) => Effect.as(Effect.logWarning(error.message), undefined)),
      );
      if (rental !== undefined) found.push(rental);
    }
    return found;
  });

  /** Deletes a rented machine and brings the workspace back. Safe to repeat until it succeeds. */
  const endRental = Effect.fn("WorkspaceMachine.endRental")(function* (rental: Rental) {
    const ports = yield* built;
    const workspaces = Context.get(ports, WorkspaceHost.WorkspaceHost);
    const cloud = yield* cloudOf(rental.cloud);
    const id = rental.id ?? (yield* cloud.find(rental.machine));
    if (id !== undefined) yield* cloud.remove(id);
    // Only a machine that is really gone may lose the workspace without having given it back.
    for (let attempt = 0; (yield* cloud.find(rental.machine)) !== undefined; attempt += 1) {
      if (attempt === 30)
        return yield* new CloudError({ detail: `${rental.cloud} still lists ${rental.machine}.` });
      yield* Effect.sleep("2 seconds");
    }
    const { record } = yield* workspaces.status(rental.name);
    if (record === undefined)
      return yield* new WorkspaceSetupError({ detail: "The bucket cannot be reached." });
    const lost = record?.state === "active" && record.machine === rental.machine;
    if (lost || (rental.home && record?.state === "saved"))
      yield* workspaces.start({ name: rental.name, gone: rental.machine }).pipe(
        // Someone else was first.
        Effect.catchTag("WorkspaceRefusedError", (error) => Effect.logInfo(error.message)),
      );
    yield* Effect.ignore(
      Context.get(ports, WorkspaceRecords.WorkspaceRecords).forgetReport(rental.machine),
    );
    yield* fs
      .remove(rentalFile(rental.machine), { force: true })
      .pipe(Effect.mapError(failed("Could not forget a rented machine.")));
  });

  /** One look at a rented machine, by the service. */
  const tendRental = Effect.fn("WorkspaceMachine.tendRental")(function* (rental: Rental) {
    const { record } = yield* Effect.flatMap(host, (workspaces) => workspaces.status(rental.name));
    const now = yield* Clock.currentTimeMillis;
    if (record === undefined && now < rental.until) return;
    const there = record?.state === "active" && record.machine === rental.machine;
    if (there && !rental.claimed) yield* keepRental({ ...rental, claimed: true });
    if (now > rental.until || (!there && (rental.claimed || now > rental.startBy)))
      return yield* endRental(rental);
    // It saves every five minutes. When it does not, it may have died before its time.
    if (there && now - Date.parse(record.savedAt ?? "") > SILENT_MS) {
      const cloud = yield* cloudOf(rental.cloud);
      if ((yield* cloud.find(rental.machine)) === undefined) yield* endRental(rental);
    }
  });

  const burst: WorkspaceMachine["Service"]["burst"] = Effect.fn("WorkspaceMachine.burst")(
    function* (input) {
      const { name } = input;
      const refuse = (detail: string) => new WorkspaceSetupError({ detail });
      if (!isSea())
        return yield* refuse("This is not the packaged program, so another machine cannot get it.");
      const { storage } = yield* configured;
      const ports = yield* built;
      const workspaces = Context.get(ports, WorkspaceHost.WorkspaceHost);
      const records = Context.get(ports, WorkspaceRecords.WorkspaceRecords);
      const added = Object.keys((yield* load(files.clouds, Clouds)) ?? {});
      const cloudName = input.cloud ?? (added.length === 1 ? added[0]! : null);
      if (cloudName === null)
        return yield* refuse(
          added.length === 0
            ? "Add a cloud first, with `roamspace cloud add`."
            : `Choose one with --cloud: ${added.join(", ")}.`,
        );
      const cloud = yield* cloudOf(cloudName);
      const { record, owned } = yield* workspaces.status(name);
      if (record === undefined) return yield* refuse("The bucket cannot be reached.");
      if (record === null || record.state === "deleting" || record.state === "deleted")
        return yield* refuse(`There is no workspace named ${name} in this bucket.`);
      if (record.state === "active" && !owned)
        return yield* refuse(`${name} is on ${record.machine}. Run this there.`);
      const already = (yield* rentals).find((one) => one.name === name);
      if (already !== undefined)
        return yield* refuse(`${already.machine} is already rented for ${name}.`);
      // The move would refuse this too, but only after paying for a machine.
      if (record.state === "active" && (yield* workspaces.runs(name)).busy > 0)
        return yield* refuse(
          `A turn in ${name} is running or waiting for you. Finish or stop it first.`,
        );
      if (record.version === 1 && record.state === "saved")
        return yield* refuse(
          `The last save of ${name} is from an older roamspace. Run \`roamspace start ${name}\` here first.`,
        );

      const now = yield* Clock.currentTimeMillis;
      const seconds = input.hours * 3600;
      const limited = limitStorage(storage, reachWorkspace(name, record.workspace), now, seconds);
      const images = limitStorage(storage, REACH_IMAGES, now, seconds);
      if (limited === undefined || images === undefined)
        return yield* refuse(
          storage.sessionToken === undefined
            ? "roamspace can make a key for one workspace only on Cloudflare R2. It does not give a rented machine the key of your whole bucket."
            : "This machine's bucket key is itself temporary, and cannot make one for a rented machine. Run `roamspace setup` with a permanent key.",
        );
      const read = (file: string) =>
        fs.readFileString(file).pipe(Effect.mapError(failed(`Could not read ${file}.`)));
      const saveKey = yield* read(files.saveKey);
      const login = input.shareLogin ? yield* read(files.login) : null;
      const suffix = NodeCrypto.randomBytes(4).toString("hex");
      const until = now + seconds * 1000;
      const reportSeconds = Math.floor((PREPARED_WITHIN_MS + STARTED_WITHIN_MS) / 1000);
      const machine = `roamspace-${suffix}`;
      const invite = yield* Schema.encodeEffect(Schema.fromJsonString(MachineInvite))({
        storage: limited,
        saveKey: WorkspaceSaves.workspaceKey(saveKey, record.workspace),
        login,
        // Those of this machine's network mean nothing there.
        dns: [],
        taken: [],
        rented: { until, idleMs: input.idleMinutes * 60_000 },
        images: { storage: images, key: WorkspaceSaves.imagesKey(saveKey) },
      }).pipe(Effect.mapError(failed("Could not prepare the machine.")));
      const boot = bootScript({
        machine,
        name,
        image: record.image,
        docker: record.docker === true,
        program: {
          url:
            process.env.ROAMSPACE_PROGRAM_URL ??
            `https://github.com/rhernaus/roamspace/releases/download/v${packageJson.version}/roamspace-linux-x64`,
          sha256: NodeCrypto.createHash("sha256")
            .update(NodeFS.readFileSync(process.execPath))
            .digest("hex"),
        },
        reportLink: yield* records.reportLink(machine, reportSeconds),
        invite,
      });

      let rental: Rental = {
        machine,
        name,
        cloud: cloudName,
        id: null,
        until,
        startBy: now + PREPARED_WITHIN_MS + STARTED_WITHIN_MS,
        claimed: false,
        home: record.state === "active",
      };
      /** Waits for the machine to report `wanted`. Any other report is a failure. */
      const reported = Effect.fn("WorkspaceMachine.reported")(function* (
        wanted: string,
        withinMs: number,
      ) {
        const end = (yield* Clock.currentTimeMillis) + withinMs;
        while ((yield* Clock.currentTimeMillis) < end) {
          const report = yield* records.report(machine).pipe(Effect.orElseSucceed(() => undefined));
          if (report === wanted) return;
          if (report !== undefined && report !== READY)
            return yield* refuse(`The rented machine could not start ${name}: ${report}`);
          yield* Effect.sleep("2 seconds");
        }
        return yield* refuse(`The rented machine did not get ${wanted} in time.`);
      });

      // Before it exists, so that the service finds it if this command dies.
      yield* keepRental(rental);
      return yield* Effect.gen(function* () {
        yield* input.tell(`Renting a machine from ${cloudName}…`);
        const id = yield* cloud.create({ name: machine, size: input.size, seconds, boot });
        rental = { ...rental, id };
        yield* keepRental(rental);
        yield* input.tell("It gets the workspace image. This takes a few minutes.");
        yield* reported(READY, PREPARED_WITHIN_MS);
        if (rental.home) {
          yield* input.tell(`Moving ${name}…`);
          yield* workspaces.release(name);
        }
        yield* reported(RUNNING, STARTED_WITHIN_MS);
        rental = { ...rental, claimed: true };
        yield* keepRental(rental);
        return rental;
      }).pipe(
        Effect.onError(() =>
          Effect.andThen(
            input.tell("That did not work. Deleting the rented machine…"),
            Effect.catch(endRental(rental), (error) =>
              input.tell(`It is not deleted yet. The service keeps trying. ${error.message}`),
            ),
          ),
        ),
      );
    },
  );

  const problemFile = (name: string) => path.join(files.workspaces, name, "problem.json");
  const problem = (name: string) =>
    load(problemFile(name), Problem).pipe(
      Effect.map((stored) => stored?.detail),
      Effect.orElseSucceed(() => undefined),
    );

  const run = Effect.gen(function* () {
    const ports = yield* built;
    const { machine } = yield* configured;
    const workspaces = Context.get(ports, WorkspaceHost.WorkspaceHost);
    interface Progress extends SaveProgress {
      stepping: boolean;
      savingSince: number | null;
      failures: number;
      retryAt: number;
      reported: string | null | undefined;
      /** The workspace works, but not all of it. */
      docker: string | null;
      without: string | null;
      /** Turns seen, and when one last ran, on a rented machine. */
      seenRuns: number;
      activeAt: number;
    }
    const trouble = (state: Progress) =>
      [state.docker, state.without].filter((text) => text !== null).join(" ") || null;
    const progress = new Map<string, Progress>();

    const report = Effect.fn("WorkspaceMachine.report")(function* (
      name: string,
      state: Progress,
      detail: string | null,
    ) {
      if (state.reported === detail) return;
      state.reported = detail;
      if (detail === null) return yield* Effect.ignore(fs.remove(problemFile(name)));
      yield* Effect.logWarning("Workspace needs attention", { name, detail });
      yield* Effect.ignore(store(problemFile(name), Problem, { detail }));
    });

    const save = Effect.fn("WorkspaceMachine.save")(function* (
      name: string,
      state: Progress,
      runs: WorkspaceRuns,
    ) {
      const result = yield* Effect.result(workspaces.save(name));
      const now = yield* Clock.currentTimeMillis;
      if (result._tag === "Failure") {
        // A restart or an image change here. The next step saves the new copy.
        if (
          result.failure._tag === "WorkspaceRefusedError" &&
          result.failure.reason !== "local-state"
        )
          return;
        state.failures += 1;
        // Every attempt freezes the workspace for a moment.
        state.retryAt = now + Math.min(SAVE_RETRY_MAX_MS, 10_000 * 2 ** state.failures);
        return yield* report(name, state, result.failure.message);
      }
      Object.assign(state, { savedAt: now, failures: 0, retryAt: 0 });
      // A turn that was running is saved again when it ends.
      if (runs.busy === 0) state.savedRuns = runs.total;
      yield* Effect.logInfo("Workspace saved", { name, snapshot: result.success.snapshot.slice(0, 12) });
      const [first] = result.success.without;
      state.without =
        first === undefined
          ? null
          : `Containers made files that you cannot read, so they are in no save and do not move: ${first}${result.success.without.length > 1 ? ` and ${result.success.without.length - 1} more` : ""}.`;
      yield* report(name, state, trouble(state));
    });

    /** True once a rented machine gave the workspace back. Its owner then deletes the machine. */
    const giveBack = Effect.fn("WorkspaceMachine.giveBack")(function* (
      name: string,
      state: Progress,
      rented: Rented,
      now: number,
    ) {
      const runs = yield* workspaces.runs(name);
      if (runs.busy > 0 || runs.total !== state.seenRuns)
        Object.assign(state, { seenRuns: runs.total, activeAt: now });
      const over = now >= rented.until - GIVE_BACK_MS;
      const { record } = yield* workspaces.status(name);
      if (!over && record?.recall !== true && now - state.activeAt < rented.idleMs) return false;
      if (!over && runs.busy > 0) return false;
      yield* Effect.logInfo("Giving the workspace back", { name });
      yield* workspaces.release(name, { cut: over });
      return true;
    });

    const step = Effect.fn("WorkspaceMachine.step")(function* (name: string, state: Progress) {
      const now = yield* Clock.currentTimeMillis;
      const supervised = yield* workspaces.supervise(name);
      if (supervised === "offline")
        return yield* report(
          name,
          state,
          "The bucket cannot be reached. Work continues, but nothing is saved.",
        );
      if (supervised === "storage-refused")
        return yield* report(
          name,
          state,
          "The bucket refuses this machine's credentials. Work continues, but nothing is saved. Run `roamspace setup` with new ones.",
        );
      if (supervised === "record-missing")
        return yield* report(name, state, "Its ownership record is gone from the bucket.");
      if (supervised === "fenced" || supervised === "released" || supervised === "not-here") {
        state.savedAt = 0;
        state.savedRuns = -1;
        return yield* report(name, state, null);
      }
      if (supervised === "started") yield* Effect.logInfo("Workspace started", { name });
      state.docker =
        supervised === "no-docker"
          ? "Docker does not start in it. See `journalctl --user -u roamspace`."
          : null;
      if (state.savingSince === null && state.failures === 0)
        yield* report(name, state, trouble(state));
      if (machine.rented !== undefined && (yield* giveBack(name, state, machine.rented, now)))
        return;
      if (state.savingSince !== null) {
        if (now - state.savingSince > SLOW_SAVE_MS)
          yield* report(name, state, "A save has been uploading for more than 15 minutes.");
        return;
      }
      if (now < state.retryAt) return;
      const runs = yield* workspaces.runs(name);
      if (!isSaveDue(state, runs, now)) return;
      state.savingSince = now;
      yield* Effect.forkDetach(
        save(name, state, runs).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              state.savingSince = null;
            }),
          ),
        ),
      );
    });

    // The next machine then does not have to build it. Work on this one does not wait for that.
    const shared = new Set<string>();
    const shareImages = Effect.gen(function* () {
      for (const name of yield* workspaces.local) {
        const { record, owned } = yield* workspaces.status(name);
        if (!record || !owned || shared.has(record.image)) continue;
        if (yield* workspaces.shareImage(record.image))
          yield* Effect.logInfo("The bucket has a copy of the workspace image", { name });
        shared.add(record.image);
      }
    }).pipe(
      Effect.catch((error) => Effect.logWarning(error.message)),
      Effect.andThen(Effect.sleep(SHARE_IMAGES_EVERY)),
      Effect.forever,
    );
    if (machine.rented === undefined) yield* Effect.forkDetach(shareImages);

    const tending = new Set<string>();
    return yield* Effect.gen(function* () {
      for (const rental of yield* rentals) {
        if (tending.has(rental.machine)) continue;
        tending.add(rental.machine);
        yield* Effect.forkDetach(
          tendRental(rental).pipe(
            Effect.catch((error) =>
              Effect.logWarning(error.message, { rented: rental.machine, cloud: rental.cloud }),
            ),
            Effect.ensuring(Effect.sync(() => tending.delete(rental.machine))),
          ),
        );
      }
      for (const name of yield* workspaces.local) {
        const state: Progress = progress.get(name) ?? {
          stepping: false,
          savingSince: null,
          savedRuns: -1,
          savedAt: 0,
          failures: 0,
          retryAt: 0,
          reported: undefined,
          docker: null,
          without: null,
          seenRuns: -1,
          activeAt: 0,
        };
        progress.set(name, state);
        // A start or a stop can outlast the interval.
        if (state.stepping) continue;
        state.stepping = true;
        // One workspace's trouble must not hold up the others.
        yield* Effect.forkDetach(
          step(name, state).pipe(
            Effect.catch((error) => report(name, state, error.message)),
            Effect.ensuring(
              Effect.sync(() => {
                state.stepping = false;
              }),
            ),
          ),
        );
      }
      yield* Effect.sleep(SUPERVISE_EVERY);
    }).pipe(Effect.forever);
  });

  const command = ["env", `ROAMSPACE_HOME=${options.home}`, ...program].map(quoteShell).join(" ");

  return WorkspaceMachine.of({
    setup,
    invite,
    host,
    prepareImage,
    peers,
    addPeer,
    ensureService,
    run,
    problem,
    addCloud,
    burst,
    rentals,
    command,
    executable: isSea() ? process.execPath : null,
    saveKeyFile: files.saveKey,
  });
});

export const layer = (options: { readonly home: string }) =>
  Layer.effect(WorkspaceMachine, make(options));
