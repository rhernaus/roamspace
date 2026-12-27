import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../package.json" with { type: "json" };
import { ASKS, type Asks, RESTORED } from "./asks.ts";
import { staysInside } from "./Contents.ts";
import { HELPER_IMAGE, HELPER_RECIPE, localImage, RECIPE } from "./image.ts";
import { acquireLock } from "./lock.ts";
import * as ProcessRunner from "./ProcessRunner.ts";
import * as T3 from "./t3.ts";

export class ContainerError extends Schema.TaggedError<ContainerError>()("ContainerError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The container engine could not ${this.operation}: ${this.detail}`;
  }
}

export interface BuiltImage {
  readonly tag: string;
  readonly present: boolean;
  readonly save: ReadonlyArray<string>;
  readonly load: ReadonlyArray<string>;
}

export interface ContainerSpec {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  /** Its disk: `system` is `/` in the workspace, `state` is `/state`, and `volumes` has those of its Docker. */
  readonly directory: string;
  /** Its `/tmp`, which no save has. */
  readonly tmp: string;
  readonly docker: boolean;
  /** Gives it KVM and the GPU, as far as this machine has them. */
  readonly devices?: boolean | undefined;
  readonly timeZone?: string | undefined;
}

export interface Devices {
  /** For the engine, when it makes a container. */
  readonly flags: ReadonlyArray<string>;
  /** Such as `KVM`. */
  readonly found: ReadonlyArray<string>;
  /** What this machine has, but a workspace cannot get, and what its owner can do about that. */
  readonly problems: ReadonlyArray<string>;
}

/** In the workspace's `/tmp`, which the helper has at another place. The image's DOCKER_HOST names it too. */
const DOCKER_SOCKET = "docker.sock";
const SHARED = "/shared";
// Ubuntu lets rootlesskit make user namespaces only at this path, and only when a shell starts it.
const ROOTLESSKIT = "exec rootlesskit --net=slirp4netns --mtu=65520 --disable-host-loopback --copy-up=/etc --copy-up=/run";
// In a file, because rootlesskit names the command that failed, and the log then ends with all of the script.
const HELPER = `mkdir -p /tmp/run && grep ^nameserver /etc/resolv.conf > /tmp/dns
printf %s "$1" > /tmp/start && ${ROOTLESSKIT} --port-driver=builtin sh /tmp/start`;
/** Where Docker looks for volumes, and where the helper has the ones on the disk of the workspace. */
const [IN_DOCKER, ON_DISK] = ["/images/volumes", "/volumes"];
/** What has to stay free for the other workspaces, in kB. As ROOM_LEFT in Host.ts. */
const ROOM_LEFT_KB = 1024 ** 2;
/**
 * Before 0.19.0, volumes were beside the images, where no save had them. This takes them along to the disk, one by one, before
 * Docker starts. A stop at any moment loses nothing, and the next start goes on: a volume only goes once the disk has all of it.
 * A name does not tell that, because another machine can have made one with the same. So each gets a mark, which its copy has too.
 * Docker's own list has the labels, which Compose looks at. If the disk has a list already, the other one stays where it is:
 * volumes work without. It goes first, because nobody would miss it once the volumes are there.
 */
export const takeAlong = (from: string, to: string) => `at=${from} new=${to}
fail() { rm -rf $new/.next; echo "$1"; exit 1; }
# An agent could put anything there.
[ ! -L $at ] && [ -d $at ] || { rm -rf $at && mkdir $at; } || exit 1
cd $at && rm -rf .gone .try $new/.next || fail "The volumes from before 0.19.0 cannot be read."
[ -L metadata.db ] || [ ! -f metadata.db ] || [ -e $new/metadata.db ] ||
  { cp -a metadata.db $new/.next && sync -f $new/.next && mv -T $new/.next $new/metadata.db; } ||
  fail "Docker's list of volumes cannot be copied to the disk of the workspace. Is that full?"
# On the same file system, a copy shares its room.
shares=
echo 1 > .try && cp --reflink=always .try $new/.next 2> /dev/null && shares=yes
rm -rf .try $new/.next
take() {
  # Not for each file, such as one that btrfs does not copy on write.
  if [ -z "$shares" ] || ! cp -a --reflink=always "$1" $new/.next 2> /dev/null; then
    rm -rf $new/.next
    need=$(du -sk "$1") && all=$(du -sck ./* | tail -n 1) && free=$(df -k --output=avail $new | tail -n 1) ||
      fail "The volume \${1#./} from before 0.19.0 cannot be measured."
    # Behind the number is a name, which can be anything.
    need=\${need%%[!0-9]*} all=\${all%%[!0-9]*}
    [ $((need + ${ROOM_LEFT_KB})) -le $((free)) ] ||
      fail "The volume \${1#./} from before 0.19.0 needs $((need / 1024 + 1)) MB on the disk of the workspace, and all that are left need $((all / 1024 + 1)) MB. There, ${ROOM_LEFT_KB / 1024} MB have to stay free, and only $((free / 1024)) MB are free now."
    cp -a --reflink=auto "$1" $new/.next || fail "The volume \${1#./} from before 0.19.0 cannot be copied to the disk of the workspace. Is that full?"
  fi
  sync -f $new/.next && mv -T $new/.next "$2" || fail "The volume \${1#./} from before 0.19.0 cannot be written to the disk of the workspace."
}
for one in ./*; do
  [ ! -L "$one" ] && [ -d "$one/_data" ] || continue
  # On the disk first, or a loss of power makes a second copy.
  { [ -s "$one/.roamspace" ] || { cat /proc/sys/kernel/random/uuid > "$one/.new" && mv -T "$one/.new" "$one/.roamspace"; }; } && sync -f . || fail "The volume \${one#./} cannot be marked. Is the disk of Podman full?"
  copy=
  for made in $new/*; do ! cmp -s "$one/.roamspace" "$made/.roamspace" || copy=$made; done
  if [ -z "$copy" ]; then
    copy=$new/\${one#./} n=0
    while [ -e "$copy" ] || [ -L "$copy" ]; do n=$((n + 1)) copy=$new/\${one#./}.old-$n; done
    take "$one" "$copy"
  fi
  # Also if an earlier try made the copy: only this says that it is there. Without its mark, an old one that comes back is another.
  sync -f $new && mv -T "$one" .gone && sync -f . && rm -rf .gone "$copy/.roamspace" || fail "The volume \${one#./} cannot be moved to the disk of the workspace."
done`;
// Its own DNS relay only asks the first server, so the workspace's servers come before it.
const DOCKERD = `{ cat /tmp/dns; grep -v ^nameserver /etc/resolv.conf; echo nameserver 10.0.2.3; } > /tmp/resolv
cat /tmp/resolv > /etc/resolv.conf
${takeAlong(IN_DOCKER, ON_DISK)}
mount --bind ${ON_DISK} ${IN_DOCKER} || exit 1
exec dockerd --data-root=/images --exec-root=/tmp/run/docker --pidfile=/tmp/run/docker.pid \\
  --host=unix://${SHARED}/${DOCKER_SOCKET}`;
/**
 * Docker makes its socket before all else, and can still fail then. So only an answer counts. In its helper, because an agent can
 * put anything in place of the socket. Until it has this file, the script above still copies.
 */
const ASK = `[ -e /tmp/run/docker.pid ] || { echo copying; exit; }
timeout 5 docker --host=unix://${SHARED}/${DOCKER_SOCKET} version > /dev/null 2>&1 && echo ready || echo silent`;
/** How long to wait for Docker, or before looking again at what a machine misses for it. Someone can have installed that. */
const LOOK_AGAIN_MS = 5 * 60_000;
/** What getting Docker needs on the disk of Podman: it unpacks all of it, and can make a copy for its users. */
const HELPER_NEEDS = 2 * 1024 ** 3;

/** `stopped` still occupies its name. An engine that cannot answer is an error, never `absent`. */
export type ContainerStatus = "absent" | "stopped" | "paused" | "running";
export type DockerState = "starting" | "ready";

export class WorkspaceContainers extends Context.Service<
  WorkspaceContainers,
  {
    readonly status: (id: string) => Effect.Effect<ContainerStatus, ContainerError>;
    /**
     * For an image that is built here, not pulled: its name in the engine, whether this machine has
     * it, and the commands that write and read it as one file. Null for any other image.
     */
    readonly built: (image: string) => Effect.Effect<BuiltImage | null, ContainerError>;
    /** Call this after `load` has read an image. */
    readonly loaded: (tag: string) => Effect.Effect<void, ContainerError>;
    /** Makes an image available here, building or pulling it if it is missing. */
    readonly fetch: (image: string) => Effect.Effect<void, ContainerError>;
    /** That, and all else that a workspace needs for a start. */
    readonly prepare: (image: string) => Effect.Effect<void, ContainerError>;
    /** Gets what Docker in a workspace needs, or tells what this machine misses for it. */
    readonly prepareDocker: Effect.Effect<void, ContainerError>;
    /** Fails if this machine's engine cannot run a workspace. It may still lend. */
    readonly canRun: Effect.Effect<void, ContainerError>;
    /**
     * What to put before a command, so that it runs as the root of this user's containers. That one can read, keep and delete
     * the files of all users in them, and is nobody on this machine. Empty with Docker.
     */
    readonly asRoot: ReadonlyArray<string>;
    /** Copies the system of an image to a new folder `system` in `directory`. */
    readonly furnish: (image: string, name: string, directory: string) => Effect.Effect<void, ContainerError>;
    /** Copies the files of a workspace from before 0.18.0 to a new folder `state`. They share their room on the disk. */
    readonly adopt: (from: string, state: string) => Effect.Effect<void, ContainerError>;
    /** Returns once T3 inside serves requests. Docker comes after that, with `attachDocker`. */
    readonly launch: (spec: ContainerSpec) => Effect.Effect<void, ContainerError>;
    /** What a workspace with `devices` gets on this machine. */
    readonly devices: Effect.Effect<Devices, ContainerError>;
    /**
     * Starts the Docker helper of a running workspace, unless it runs. Never waits for it. Fails with why it ended until it is
     * ready again, or until a start of the workspace, which has another `claim`.
     */
    readonly attachDocker: (
      spec: Pick<ContainerSpec, "id" | "directory" | "tmp"> & { readonly claim: string },
    ) => Effect.Effect<DockerState, ContainerError>;
    /** Of the helper of a workspace. */
    readonly dockerStatus: (id: string) => Effect.Effect<ContainerStatus, ContainerError>;
    /** The volumes from before 0.19.0 that Docker did not take along to the disk of the workspace yet. No save has them. */
    readonly leftVolumes: (id: string) => Effect.Effect<ReadonlyArray<string>, ContainerError>;
    /** Deletes the images and containers that a workspace's helper kept here. Its volumes are on the disk of the workspace. */
    readonly forgetDocker: (id: string) => Effect.Effect<void, ContainerError>;
    /** Deletes a folder, also with files that a container made as another user. */
    readonly erase: (directory: string) => Effect.Effect<void, ContainerError>;
    /** Gives a folder, with all that is in it, to this machine's own user. */
    readonly own: (directory: string) => Effect.Effect<void, ContainerError>;
    /** For one that an older version held still for a save, when it was stopped. */
    readonly unpause: (id: string) => Effect.Effect<void, ContainerError>;
    /** Returns only after the engine confirms the container is gone. */
    readonly stop: (id: string) => Effect.Effect<void, ContainerError>;
    readonly exec: (
      id: string,
      args: ReadonlyArray<string>,
      options?: { readonly stdin?: string; readonly show?: boolean },
    ) => Effect.Effect<string, ContainerError>;
    /** Runs a command with this program's own input and output, however long it takes. Gives its exit code. */
    readonly enter: (
      id: string,
      args: ReadonlyArray<string>,
      terminal: boolean,
    ) => Effect.Effect<number, ContainerError>;
    /**
     * Starts an empty container that only the owner of `publicKey` can enter, over SSH. It gets
     * nothing of this machine. Gives its port on `address`, and the key of its SSH server.
     */
    readonly lend: (spec: {
      readonly machine: string;
      readonly host: string;
      readonly image: string;
      readonly address: string;
      readonly seconds: number;
      readonly idleMinutes: number;
      readonly publicKey: string;
      readonly memoryBytes: number;
    }) => Effect.Effect<{ readonly port: number; readonly hostKey: string }, ContainerError>;
    readonly lent: Effect.Effect<
      ReadonlyArray<{ readonly machine: string; readonly running: boolean }>,
      ContainerError
    >;
    readonly endLent: (machine: string) => Effect.Effect<void, ContainerError>;
    /** Copies one file out of an image. */
    readonly extract: (
      image: string,
      source: string,
      target: string,
    ) => Effect.Effect<void, ContainerError>;
  }
>()("roamspace/WorkspaceContainers") {}

export interface ContainerOptions {
  /** Such as `["podman"]` or `["sudo", "-n", "docker"]`. */
  readonly engine: ReadonlyArray<string>;
  readonly dns: ReadonlyArray<string>;
  /** Provider sign-in for this machine. Never part of a save. */
  readonly loginFile: string;
  readonly asks: Asks;
  /** Where image builds get their files. */
  readonly buildDir: string;
  /** Where the Docker helper gets its user and group files. */
  readonly helperDir: string;
  /** Where the programs of roamspace and T3 Code are, for each version. */
  readonly programsDir: string;
  readonly user: string;
  /** Where the devices and NVIDIA's description of its files are. Only tests have another one than `/`. */
  readonly root?: string;
}

const containerName = (id: string) => `roamspace-${id}`;
const helperName = (id: string) => `${containerName(id)}-docker`;
/** Where a workspace has the programs of roamspace. It can only read them, so they work whatever an agent changes. */
const PROGRAMS = "/opt/roamspace";
/** In a workspace, its user has this number on each machine. So the numbers in a save mean the same everywhere. */
const INSIDE = "1000:1000";
const AS_INSIDE = "--userns=keep-id:uid=1000,gid=1000";
/**
 * What a container may ask of the kernel: all, for browsers with a sandbox of their own and programs that debug others.
 * But for some things, the kernel does not look at which container asks:
 * - Deleting a btrfs subvolume by its number, also one of another workspace. `protect` in Contents.ts does not stop root.
 * - Making one, which the snapshot for a save would leave out without a word.
 * - Keys, such as that of an encrypted disk. Docker's root shares them with the machine. ENOSYS, because then programs
 *   go on without.
 */
const SYSTEM_CALLS = {
  defaultAction: "SCMP_ACT_ALLOW",
  architectures: ["SCMP_ARCH_X86_64", "SCMP_ARCH_X86", "SCMP_ARCH_X32"],
  syscalls: [
    // BTRFS_IOC_SNAP_DESTROY_V2, and SUBVOL_CREATE and SNAP_CREATE, each also as V2. The kernel only looks at the lower half.
    ...[0x5000943f, 0x5000940e, 0x50009418, 0x50009401, 0x50009417].map((valueTwo) => ({
      names: ["ioctl"],
      action: "SCMP_ACT_ERRNO",
      errnoRet: 1,
      args: [{ index: 1, value: 0xffffffff, valueTwo, op: "SCMP_CMP_MASKED_EQ" }],
    })),
    { names: ["add_key", "keyctl", "request_key"], action: "SCMP_ACT_ERRNO", errnoRet: 38 },
  ],
};
/**
 * How often to look if something is ready, twice or four times a second: for five minutes, because a busy disk can make anything
 * slow. Each place stops at once if the container has ended.
 */
const UNTIL_READY = 1200;
const LENT = "-lent";
const LENT_NETWORK = "roamspace-lent-apart";

const parseContainerStatus = (states: ReadonlyArray<string>): ContainerStatus | undefined => {
  if (states.length === 0) return "absent";
  if (states.length > 1) return undefined;
  const state = states[0]!.trim().toLowerCase();
  if (state === "paused") return "paused";
  if (["created", "configured", "initialized", "exited", "stopped", "dead"].includes(state))
    return "stopped";
  // Also restarting, stopping and removing: its processes may still write.
  return "running";
};

const make = Effect.fn("WorkspaceContainers.make")(function* (options: ContainerOptions) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const [command, ...prefix] = options.engine;
  const podman = options.engine.at(-1) === "podman";

  const call = Effect.fn("WorkspaceContainers.call")(function* (
    operation: string,
    args: ReadonlyArray<string>,
    timeout: "2 minutes" | "30 minutes" = "2 minutes",
  ) {
    const result = yield* runner
      .run({ command: command!, args: [...prefix, ...args], timeout })
      .pipe(
        Effect.mapError(
          (cause) => new ContainerError({ operation, detail: "it did not answer", cause }),
        ),
      );
    if (result.code !== 0)
      return yield* new ContainerError({ operation, detail: result.stderr.trim().slice(-400) });
    return result.stdout.trim();
  });

  /** For use in a container, where another user may read them. */
  const writeFiles = (
    operation: string,
    directory: string,
    files: Readonly<Record<string, string>>,
  ) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      for (const [name, text] of Object.entries(files)) {
        const file = path.join(directory, name);
        // A container that runs can have it as one of its own. So nobody ever sees half of it, and one that is right stays.
        if ((yield* Effect.orElseSucceed(fs.readFileString(file), () => undefined)) !== text) {
          const next = `${file}.${NodeCrypto.randomUUID()}`;
          yield* fs.writeFileString(next, text);
          yield* fs.chmod(next, 0o644);
          yield* fs.rename(next, file);
        }
        // The owner's umask can be stricter.
        yield* fs.chmod(file, 0o644);
      }
    }).pipe(
      Effect.mapError(
        (cause) => new ContainerError({ operation, detail: cause.message, cause }),
      ),
    );

  /** The workspace's own container and its Docker helper. */
  const both = Effect.fn("WorkspaceContainers.both")(function* (id: string) {
    const output = yield* call("list containers", [
      "ps",
      "-a",
      "--filter",
      `label=roamspace=${id}`,
      "--format",
      "{{.Names}}\t{{.State}}\t{{.ID}}",
    ]);
    const found = output.split("\n").flatMap((line) => {
      const [name, state, run] = line.trim().split("\t");
      return state === undefined ? [] : [{ helper: name === helperName(id), state, run }];
    });
    const of = (helper: boolean) =>
      parseContainerStatus(found.filter((one) => one.helper === helper).map(({ state }) => state));
    const [workspace, helper] = [of(false), of(true)];
    if (workspace === undefined || helper === undefined)
      return yield* new ContainerError({
        operation: "list containers",
        detail: `more than one container belongs to workspace ${id}`,
      });
    return { workspace, helper, run: found.find((one) => one.helper)?.run };
  });
  const status = (id: string) => Effect.map(both(id), ({ workspace }) => workspace);

  const unpause = Effect.fn("WorkspaceContainers.unpause")(function* (id: string) {
    const { helper } = yield* both(id);
    if (helper === "paused")
      yield* call("unpause the workspace's Docker", ["unpause", helperName(id)]);
    yield* call("unpause the workspace", ["unpause", containerName(id)]);
  });

  /** Returns only after the engine confirms that `which` is gone. */
  const removeOne = Effect.fn("WorkspaceContainers.removeOne")(function* (
    id: string,
    which: "workspace" | "helper",
  ) {
    const name = which === "workspace" ? containerName(id) : helperName(id);
    const current = Effect.map(both(id), (found) => found[which]);
    const before = yield* current;
    if (before === "absent") return;
    if (before === "paused") yield* call("unpause a container", ["unpause", name]);
    if (before !== "stopped") yield* call("stop the workspace", ["stop", "-t", "30", name]);
    // Podman can report a dead container as stopping, and a removal can commit before it fails.
    // With the unnamed volumes that the helper's image makes for each container. The one with its images has a name, and stays.
    const removed = yield* Effect.result(call("remove the container", ["rm", "-f", "-v", name]));
    if ((yield* current) === "absent") return;
    if (removed._tag === "Failure") return yield* removed.failure;
    return yield* new ContainerError({
      operation: "remove the container",
      detail: "it is still listed",
    });
  });
  const stop = Effect.fn("WorkspaceContainers.stop")(function* (id: string) {
    const { workspace, helper } = yield* both(id);
    // The agents first, so that none asks something while the helper stops. That can take half a minute.
    if (helper !== "absent" && workspace === "running")
      yield* Effect.ignore(call("stop the workspace", ["stop", "-t", "30", containerName(id)]));
    // It uses the workspace's network, so it is removed first.
    if (helper !== "absent") yield* removeOne(id, "helper");
    if (workspace !== "absent") yield* removeOne(id, "workspace");
  });

  /**
   * How the helper runs. Its Docker makes its own namespaces, which the engine's default filters
   * forbid, so it has the one of `rights`. The two capabilities are for mapping users. It is not privileged, and sees nothing of
   * this machine but the workspace's folder. A user in Docker gets the same number in each workspace, on each machine, so the
   * volumes in a save fit everywhere.
   */
  const helperFlags = Effect.gen(function* () {
    // Its user has the same number as the workspace's. Under rootless Podman only 65,536 exist, and it may use all others.
    const others = "docker:1:999\ndocker:1001:64535\n";
    const files = {
      passwd: "root:x:0:0::/root:/bin/sh\ndocker:x:1000:1000::/tmp:/bin/sh\n",
      group: "root:x:0:\ndocker:x:1000:\n",
      subuid: others,
      subgid: others,
    };
    yield* writeFiles("prepare Docker", options.helperDir, files);
    yield* rights;
    return [
      "--pull=never",
      AS_INSIDE,
      `--user=${INSIDE}`,
      "--cap-drop=ALL",
      "--cap-add=SETUID",
      "--cap-add=SETGID",
      `--security-opt=seccomp=${path.join(options.buildDir, "seccomp.json")}`,
      "--security-opt=apparmor=unconfined",
      "--security-opt=label=disable",
      "--security-opt=unmask=ALL",
      "--device=/dev/net/tun",
      "--env=HOME=/tmp",
      "--env=XDG_RUNTIME_DIR=/tmp/run",
      "--tmpfs=/tmp:rw,exec,mode=1777",
      ...Object.keys(files).flatMap((name) => [
        "-v",
        `${path.join(options.helperDir, name)}:/etc/${name}:ro`,
      ]),
    ];
  });

  /** What this process knows of each helper, for one start of its workspace. */
  const helpers = new Map<string, {
    readonly claim: string;
    /** What went wrong the last time, how often it did, and until when nobody tries again. */
    detail?: string | undefined;
    count: number;
    until: number;
    /** The first time that a socket is gone, Docker only starts again. */
    isQuiet?: boolean;
    /** Which container it is. A command can have started another one. */
    run?: string | undefined;
    /** What it does, and since when. */
    how?: string | undefined;
    since: number;
    /** The socket where it answered. */
    answered?: number | undefined;
  }>();
  /** Only a socket counts. An agent can put anything there, and a link would tell it what this machine has. */
  const socketAt = (file: string) => {
    try {
      const found = NodeFS.lstatSync(file);
      return found.isSocket() ? found.ino : undefined;
    } catch {
      return undefined;
    }
  };
  const attachDocker: WorkspaceContainers["Service"]["attachDocker"] = Effect.fn("WorkspaceContainers.attachDocker")(function* ({ id, claim, directory, tmp }) {
    const name = helperName(id);
    const socket = path.join(tmp, DOCKER_SOCKET);
    const failed = (detail: string) => new ContainerError({ operation: "start Docker in the workspace", detail });
    const now = yield* Clock.currentTimeMillis;
    const before = helpers.get(id);
    const known = before?.claim === claim ? before : { claim, count: 0, until: 0, since: now };
    helpers.set(id, known);
    /** Tried again later and later, because each try costs the machine a few seconds of work. That starts when this one is over. */
    const note = (detail: string) =>
      Effect.map(Clock.currentTimeMillis, (over) => {
        known.count += 1;
        Object.assign(known, { detail, isQuiet: false, until: over + Math.min(LOOK_AGAIN_MS, 5_000 * 2 ** known.count) });
        return failed(detail);
      });
    const logs = Effect.map(logOf(name), (text) => text.split("\n").filter((line) => !line.includes("[rootlesskit:")).join("\n"));
    const work = Effect.gen(function* () {
      const { workspace, helper, run } = yield* both(id);
      // It is starting, or the supervisor starts it again.
      if (workspace !== "running") return "starting";
      if (known.run !== run) Object.assign(known, { run, how: undefined, answered: undefined });
      let isLost = false;
      if (helper === "running") {
        const there = socketAt(socket);
        const answer = there !== undefined && there === known.answered ? "ready" : yield* Effect.orElseSucceed(call("look at Docker", ["exec", name, "sh", "-c", ASK]), () => "silent");
        const how = answer === "ready" && there === undefined ? "silent" : answer;
        if (known.how !== how) Object.assign(known, { how, since: now });
        const isLong = now - known.since >= LOOK_AGAIN_MS;
        if (how === "ready") {
          known.answered = there;
          // Not at once: one that ends each time after it was ready is a problem too.
          if (isLong) Object.assign(known, { detail: undefined, count: 0 });
          return "ready";
        }
        // Docker makes its socket only when it starts. So it is gone, such as after `rm -rf /tmp/*`.
        isLost = known.answered !== undefined;
        if (!isLost && !(how === "silent" && isLong)) {
          if (isLong) return yield* failed(`it has been copying volumes from before 0.19.0 for more than five minutes. That can be right for large ones. See the log of container ${name}`);
          if (known.detail === undefined || known.isQuiet) return "starting";
          return yield* failed(how === "copying" ? `it starts again now. Before that, ${known.detail}` : known.detail);
        }
      }
      if (now < known.until) return yield* failed(known.detail!);
      const ended =
        helper === "stopped" ? `it stopped. ${yield* logs}` : isLost ? "its socket in /tmp was gone" : helper === "running" ? `it did not answer for five minutes. ${yield* logs}` : undefined;
      const isFirst = isLost && known.count === 0;
      yield* removeOne(id, "helper");
      yield* Effect.gen(function* () {
        // Also a folder, which a container makes that wants to mount the socket too early. `rm` follows no link.
        if (yield* Effect.sync(() => NodeFS.lstatSync(socket, { throwIfNoEntry: false }) !== undefined)) yield* runAsRoot("start Docker", ["rm", "-rf", socket]);
        const volumes = path.join(directory, "volumes");
        yield* fs.makeDirectory(volumes, { recursive: true }).pipe(Effect.mapError((cause) => failed(cause.message)));
        const flags = yield* helperFlags;
        yield* call("start Docker", [
          "run",
          "-d",
          "--name",
          name,
          "--label",
          `roamspace=${id}`,
          "--restart=no",
          "--network",
          `container:${containerName(id)}`,
          ...flags,
          // Not on the workspace's disk: images are large, and Docker can get them again. The engine makes it for the right user.
          "-v",
          `${name}:/images`,
          // Beside `/images`, not in it. There, an agent could put a link in place of the folder.
          "-v",
          `${volumes}:${ON_DISK}`,
          // The same path as in the workspace, so a project can mount its own folders.
          "-v",
          `${path.join(directory, "state")}:/state`,
          "-v",
          `${tmp}:${SHARED}`,
          HELPER_IMAGE,
          "sh",
          "-c",
          HELPER,
          "sh",
          DOCKERD,
        ]);
      }).pipe(
        Effect.catch((error) => {
          // Such as that someone removed its image.
          dockerHere = undefined;
          return Effect.flip(note(error.detail));
        }),
      );
      if (ended === undefined) return "starting";
      const problem = yield* note(ended);
      if (!isFirst) return yield* problem;
      known.isQuiet = true;
      return "starting";
    });
    // Saves of the workspace wait for this.
    return yield* work.pipe(Effect.timeoutOrElse({ duration: "1 minute", orElse: () => Effect.flip(note("the container engine needs more than a minute for it")) }));
  });
  const dockerStatus = (id: string) => Effect.map(both(id), ({ helper }) => helper);

  const leftVolumes = Effect.fn("WorkspaceContainers.leftVolumes")(function* (id: string) {
    const operation = "look for volumes from before 0.19.0";
    const place = yield* call(operation, ["volume", "ls", "--filter", `name=^${helperName(id)}$`, "--format", "{{.Mountpoint}}"]);
    if (place === "") return [];
    // Those are in a folder of Docker, which only root can read. It had one only for a workspace that asked for Docker.
    if (!podman) return ["all that it had with the Docker engine of this machine"];
    // As `takeAlong` looks for them, and it needs no Docker.
    const script = 'cd "$1" || exit 1; [ ! -L volumes ] && [ -d volumes ] || exit 0; cd volumes || exit 1; for one in *; do [ -L "$one" ] || [ ! -d "$one/_data" ] || printf "%s\\n" "$one"; done';
    return (yield* runAsRoot(operation, ["sh", "-c", script, "sh", place])).split("\n").filter((name) => name !== "");
  });
  const forgetDocker = (id: string) =>
    Effect.asVoid(call("remove Docker's files", ["volume", "rm", "-f", helperName(id)]));

  const asRoot = podman ? [...options.engine, "unshare"] : [];
  const runAsRoot = Effect.fn("WorkspaceContainers.runAsRoot")(function* (operation: string, args: ReadonlyArray<string>) {
    const [first, ...rest] = [...asRoot, ...args];
    const { code, stdout, stderr } = yield* runner
      .run({ command: first!, args: rest, timeout: "30 minutes", group: true })
      .pipe(Effect.mapError((cause) => new ContainerError({ operation, detail: "it did not finish", cause })));
    if (code !== 0) return yield* new ContainerError({ operation, detail: stderr.trim().slice(-400) });
    return stdout;
  });
  // Tools such as Go leave folders that nobody may change, not even their owner. `chmod` would follow a link.
  const erase = (directory: string) =>
    Effect.asVoid(runAsRoot("remove files", ["sh", "-c", '[ -L "$1" ] || chmod -R u+rwX "$1" 2> /dev/null; rm -rf "$1"', "sh", directory]));
  // There, this machine's user is root.
  const own = (directory: string) => Effect.asVoid(runAsRoot("give files to you", ["chown", "-hR", podman ? "0:0" : options.user, directory]));
  const adopt = (from: string, state: string) =>
    runAsRoot("copy the workspace's files", [
      // With the old cache, which no save had: agents also did their work in there. The list tells as-root.sh that the system is a
      // new one, also if nobody had installed something.
      "sh", "-c", 'mkdir -m 700 "$2" && cd "$1" && find . -mindepth 1 -maxdepth 1 -exec cp -a --reflink=auto -t "$2" {} + && { if [ -f "$2/packages" ]; then mv -n "$2/packages" "$2/.packages-before-0.18.0"; else touch "$2/.packages-before-0.18.0"; fi; }', "sh", from, state,
    ]);

  const canRun = Effect.suspend(() =>
    podman && !options.user.startsWith("0:")
      ? Effect.void
      : Effect.fail(
          new ContainerError({
            operation: "run a workspace",
            detail: "since 0.18.0, workspaces need Podman, for a user who is not root. This machine can still lend. Does it have a workspace? Then run `roamspace release <workspace>`, install podman and crun, run `roamspace setup`, and start it again",
          }),
        ),
  );
  const furnish = Effect.fn("WorkspaceContainers.furnish")(function* (image: string, name: string, directory: string) {
    const system = path.join(directory, "system");
    yield* fs.makeDirectory(system).pipe(
      Effect.mapError((cause) => new ContainerError({ operation: "make a disk", detail: cause.message, cause })),
    );
    // A rented machine writes its own user in these two files, so there they are open. The names of a workspace stay as
    // someone writes them, so not the engine's file.
    const script = `cp -ax /. /mnt/ && chmod 644 /mnt/etc/passwd /mnt/etc/group && rm -rf /mnt${PROGRAMS}/* &&
      printf '127.0.0.1 localhost %s\n::1 localhost ip6-localhost ip6-loopback\n' "$1" > /mnt/etc/hosts`;
    yield* call(
      "make a disk",
      ["run", "--rm", "--pull=never", AS_INSIDE, "--user=0:0", "--network=none", "--security-opt=label=disable",
        "-v", `${system}:/mnt`, "--entrypoint", "/bin/sh", localImage(image).tag, "-c", script, "sh", name],
      "30 minutes",
    );
  });

  /** The programs of roamspace and T3 Code in an image, and what it sets for all programs. Once for each image. */
  const programsOf = (image: string) =>
    path.join(options.programsDir, NodeCrypto.createHash("sha256").update(localImage(image).tag).digest("hex").slice(0, 16));
  const preparePrograms = Effect.fn("WorkspaceContainers.preparePrograms")(function* (image: string) {
    const operation = "prepare the programs of roamspace";
    const target = programsOf(image);
    const failed = Effect.mapError((cause: { readonly message: string }) => new ContainerError({ operation, detail: cause.message, cause }));
    if (yield* failed(fs.exists(target))) return;
    const { tag } = localImage(image);
    const env = yield* call(operation, ["image", "inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", tag]);
    yield* failed(fs.makeDirectory(options.programsDir, { recursive: true, mode: 0o700 }));
    // Two can do this at the same time, and one can be cut off.
    const next = `${target}.${NodeCrypto.randomUUID()}`;
    yield* extract(tag, PROGRAMS, next).pipe(
      Effect.andThen(failed(fs.writeFileString(path.join(next, "env"), `${env}\n`))),
      Effect.andThen(Effect.catch(failed(fs.rename(next, target)), (error) => Effect.flatMap(failed(fs.exists(target)), (isThere) => (isThere ? Effect.void : Effect.fail(error))))),
      Effect.ensuring(Effect.ignore(fs.remove(next, { recursive: true, force: true }))),
    );
  });

  /**
   * Agents are root in their container, and may do there what they want. These rights are only for the container itself:
   * - With rootless Podman, its root is nobody on this machine.
   * - With Docker, it is root in what it sees, which is nothing of this machine but the workspace's folder.
   * Never SYS_ADMIN, which --privileged and --cap-add=ALL include. With it, an agent makes `asks.out` writable, puts a
   * link there, and the service then writes to any file of this machine's user. And never run anything from the image
   * with more rights than these: an agent can have changed it.
   */
  const rights = Effect.gen(function* () {
    const file = path.join(options.buildDir, "seccomp.json");
    yield* writeFiles("prepare a container", options.buildDir, { "seccomp.json": JSON.stringify(SYSTEM_CALLS) });
    return [
      ...(podman && !options.user.startsWith("0:")
        ? ["--cap-add=NET_ADMIN", "--cap-add=NET_RAW", "--cap-add=SYS_PTRACE"]
        : // All containers share a network there. With NET_RAW, one can pretend to be another.
          ["--cap-add=SYS_PTRACE", "--cap-drop=MKNOD", "--cap-drop=NET_RAW"]),
      `--security-opt=seccomp=${file}`,
      // Podman stops at 2,048, which several agents with browsers can reach.
      "--pids-limit=16384",
    ];
  });

  /**
   * Looked up for each start, because a workspace moves between machines. Only what computes and draws: the device that
   * controls the monitors of this machine (`card0`) stays out.
   */
  const devices = Effect.gen(function* () {
    const root = options.root ?? "/";
    const list = (directory: string) =>
      Effect.orElseSucceed(fs.readDirectory(path.join(root, directory)), (): Array<string> => []);
    const flags: Array<string> = [];
    const found = new Set<string>();
    const problems: Array<string> = [];
    let needsGroups = false;
    const wanted = [
      { device: "/dev/kvm", name: "KVM", group: "kvm" },
      ...(yield* list("dev/dri"))
        .filter((name) => /^renderD\d+$/u.test(name))
        .sort()
        .map((name) => ({ device: `/dev/dri/${name}`, name: "GPU", group: "render" })),
    ];
    for (const { device, name, group } of wanted) {
      const info = yield* Effect.orElseSucceed(fs.stat(path.join(root, device)), () => undefined);
      if (info === undefined) continue;
      const isOpen = (info.mode & 0o006) === 0o006;
      // Rootless Podman can only hand on the groups that this user has.
      if (!isOpen) {
        const mine = yield* Effect.result(fs.access(path.join(root, device), { readable: true, writable: true }));
        if (mine._tag === "Failure") {
          problems.push(
            `This user may not use ${device}. Run \`sudo usermod -aG ${group} "$USER"\`, restart this machine, and then the workspace.`,
          );
          continue;
        }
      }
      needsGroups ||= !isOpen;
      flags.push(`--device=${device}`);
      found.add(name);
    }
    if (needsGroups) flags.push("--group-add=keep-groups");
    // Programs also need the files of NVIDIA's driver, in exactly its version. Its own tool describes them for engines.
    if ((yield* list("dev")).includes("nvidiactl")) {
      let isDescribed = false;
      for (const directory of ["etc/cdi", "var/run/cdi"])
        for (const name of yield* list(directory))
          isDescribed ||= (yield* Effect.orElseSucceed(
            fs.readFileString(path.join(root, directory, name)),
            () => "",
          )).includes("nvidia.com/gpu");
      if (isDescribed) {
        flags.push("--device=nvidia.com/gpu=all");
        found.add("NVIDIA");
      } else
        problems.push(
          "For its NVIDIA GPU, install NVIDIA's container toolkit, run `sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml`, and restart the workspace.",
        );
    }
    return { flags, found: [...found], problems };
  });

  const launch = Effect.fn("WorkspaceContainers.launch")(function* (spec: ContainerSpec) {
    yield* stop(spec.id);
    yield* canRun;
    // Podman makes files in `/dev`. If an agent left a link there, that would be in a folder of this machine.
    yield* runAsRoot("start the workspace: its /dev is not a folder", ["sh", "-c", '[ ! -L "$1" ] && [ -d "$1" ]', "sh", path.join(spec.directory, "system/dev")]);
    const programs = programsOf(spec.image);
    const groups = yield* rights;
    const extra = spec.devices === true ? yield* devices : undefined;
    // Written again once this start is ready. A crash or a restore leaves an older one.
    const state = path.join(spec.directory, "state");
    const runtime = path.join(state, ...T3.RUNTIME);
    if (!staysInside(state, runtime))
      return yield* new ContainerError({
        operation: "start the workspace",
        detail: `a link in ${state} leads out of the workspace, where T3 Code keeps its data`,
      });
    yield* fs
      .remove(runtime, { force: true })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ContainerError({ operation: "start the workspace", detail: cause.message, cause }),
        ),
      );
    yield* options.asks.prepare(spec.name);
    yield* options.asks.tell(spec.name, "version", packageJson.version);
    yield* options.asks.tell(spec.name, "docker", spec.docker ? "starting" : "off");
    const asks = options.asks.folders(spec.name);
    yield* erase(path.join(asks.out, RESTORED));
    // Created first: that can take a while, and a created container does not run.
    const run = Effect.fnUntraced(function* (given: ReadonlyArray<string>) {
      yield* call(
        "create the workspace's container",
        [
          "create",
          "--name",
          containerName(spec.id),
          "--hostname",
          spec.name,
          "--label",
          `roamspace=${spec.id}`,
          // Only the workspace host may start it again, after checking who owns it.
          "--restart=no",
          AS_INSIDE,
          `--user=${INSIDE}`,
          ...options.dns.map((server) => `--dns=${server}`),
          // What someone adds to /etc/hosts is in its disk, and stays.
          "--no-hosts",
          ...groups,
          // It divides its own control group, for screens.
          "--cgroupns=private",
          "--security-opt=unmask=ALL",
          ...given,
          // Browsers and databases need more than the usual 64 MB.
          "--shm-size=1g",
          "--tmpfs=/run:rw,exec,mode=755",
          // A disk has no settings of its own, as an image has.
          `--env-file=${path.join(programs, "env")}`,
          `--env-file=${options.loginFile}`,
          ...(spec.timeZone === undefined ? [] : ["-e", `TZ=${spec.timeZone}`]),
          // It sees that it runs in a container, and would look for its own at another address.
          ...(spec.docker ? ["-e", "TESTCONTAINERS_HOST_OVERRIDE=localhost"] : []),
          ...[
            `${state}:/state`,
            // On the disk of this machine, because agents put large files there.
            `${spec.tmp}:/tmp`,
            `${programs}:${PROGRAMS}:ro`,
            // `away` asks the service here. It can only read the answers.
            `${asks.in}:${ASKS}/in`,
            `${asks.out}:${ASKS}/out:ro`,
          ].flatMap((mount) => ["-v", mount]),
          "--rootfs",
          path.join(spec.directory, "system"),
          `${PROGRAMS}/bin/tini`,
          "--",
          `${PROGRAMS}/bin/start-workspace`,
        ],
        "2 minutes",
      );
      yield* call("start the workspace", ["start", containerName(spec.id)]);
    });
    yield* extra === undefined || extra.flags.length === 0
      ? run([])
      : run(extra.flags).pipe(
          // Such as when NVIDIA's description is of an older driver. The workspace is worth more than its GPU.
          Effect.catch((error) =>
            Effect.logWarning(`It starts without devices. ${error.detail}`, { name: spec.name }).pipe(
              Effect.andThen(removeOne(spec.id, "workspace")),
              Effect.andThen(run([])),
            ),
          ),
        );
    for (let attempt = 0; attempt < UNTIL_READY; attempt += 1) {
      if (yield* fs.exists(runtime).pipe(Effect.orElseSucceed(() => false))) return;
      if (attempt % 8 === 7 && (yield* status(spec.id)) !== "running")
        return yield* new ContainerError({
          operation: "start the workspace",
          detail: `it stopped during startup. See the log of container ${containerName(spec.id)}`,
        });
      yield* Effect.sleep("250 millis");
    }
    return yield* new ContainerError({
      operation: "start the workspace",
      detail: "T3 Code inside it was not ready in time",
    });
  });

  /** Podman copies an image for this user on first use. Not while a workspace waits to start. */
  const mapUsers = Effect.fn("WorkspaceContainers.mapUsers")(function* (tag: string) {
    if (!podman) return;
    const args = ["create", "--pull=never", AS_INSIDE, "--user", INSIDE, tag];
    const id = (yield* call("prepare the image", args, "30 minutes")).split("\n").at(-1)!;
    yield* call("remove a container", ["rm", "-v", id]);
  });

  const isPresent = (tag: string) =>
    Effect.map(
      Effect.result(call("look for an image", ["image", "inspect", tag])),
      ({ _tag }) => _tag === "Success",
    );

  const builtImage = Effect.fn("WorkspaceContainers.built")(function* (image: string) {
    const { tag, build } = localImage(image);
    if (build === null) return null;
    return {
      tag,
      present: yield* isPresent(tag),
      save: [...options.engine, "save", tag],
      load: [...options.engine, "load"],
    };
  });
  const loaded = Effect.fn("WorkspaceContainers.loaded")(function* (tag: string) {
    if (!(yield* isPresent(tag)))
      return yield* new ContainerError({ operation: "read the image", detail: "it is not there" });
    yield* mapUsers(tag);
  });

  const prepareHelper = Effect.fn("WorkspaceContainers.prepareHelper")(function* (store: string | undefined) {
    if (yield* isPresent(HELPER_IMAGE)) return;
    // Or it is downloaded again and again.
    const free = yield* Effect.sync(() => {
      try {
        const { bavail, bsize } = NodeFS.statfsSync(store!);
        return bavail * bsize;
      } catch {
        return Infinity;
      }
    });
    if (free < HELPER_NEEDS)
      return yield* new ContainerError({
        operation: "get Docker for the workspaces",
        detail: `that needs 2 GB on the disk of Podman, and ${store} has only ${Math.floor(free / 1024 ** 2)} MB free`,
      });
    yield* Effect.logInfo("Getting Docker for the workspaces on this machine. This takes a minute, once per version.");
    yield* writeFiles("build the Docker helper", options.helperDir, HELPER_RECIPE);
    yield* call("build the Docker helper", ["build", "-t", HELPER_IMAGE, options.helperDir], "30 minutes");
    yield* mapUsers(HELPER_IMAGE);
  });

  const checkDocker = Effect.gen(function* () {
    const operation = "run Docker in a workspace on this machine";
    // With the runc that Docker brings along, Podman cannot start the helper in the network of a workspace.
    const [runtime, store] = (yield* call("tell its runtime", ["info", "--format", "{{.Host.OCIRuntime.Name}}\t{{.Store.GraphRoot}}"])).split("\t");
    if (runtime !== "crun")
      return yield* new ContainerError({
        operation,
        detail: `Podman uses ${runtime} here, and needs crun for that. Install it with \`sudo apt-get install crun\``,
      });
    const tunnel = yield* Effect.result(fs.access(path.join(options.root ?? "/", "dev/net/tun"), { readable: true, writable: true }));
    if (tunnel._tag === "Failure")
      return yield* new ContainerError({
        operation,
        detail: "/dev/net/tun is missing, or this user may not use it. Run `sudo modprobe tun`, and `echo tun | sudo tee /etc/modules-load.d/tun.conf` for after a restart",
      });
    yield* prepareHelper(store);
    const flags = yield* helperFlags;
    yield* call(operation, ["run", "--rm", "--network=none", ...flags, HELPER_IMAGE, "sh", "-c", `mkdir -p /tmp/run && ${ROOTLESSKIT} true`]).pipe(
      Effect.mapError((error) => new ContainerError({ operation, detail: `it may not make namespaces of its own. See "Docker in a workspace" in the guide. ${error.detail}` })),
    );
  });
  /** What this machine misses for Docker, if anything. The service asks every ten seconds, for each workspace. */
  let dockerHere: { readonly problem: ContainerError | null; readonly until: number } | undefined;
  /** False if someone else does it now, which can be another process. Then it does not wait, so that whoever does can stop. */
  const alone = (work: Effect.Effect<void>) =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => {
          let isBusy = false;
          const waitForRetry = () => {
            isBusy = true;
            return Promise.reject(new Error("busy"));
          };
          return acquireLock(options.helperDir, { waitForRetry }).catch((cause) => {
            if (!isBusy) throw cause;
          });
        },
        catch: (cause) => new ContainerError({ operation: "prepare Docker", detail: cause instanceof Error ? cause.message : "", cause }),
      }),
      (release) => (release === undefined ? Effect.succeed(false) : Effect.as(work, true)),
      // One that cannot be removed names this process, so it dies with it.
      (release) =>
        Effect.sync(() => {
          try {
            release?.();
          } catch {}
        }),
    );
  const prepareDocker = Effect.gen(function* () {
    while (dockerHere === undefined || (yield* Clock.currentTimeMillis) >= dockerHere.until) {
      const check = Effect.gen(function* () {
        const checked = yield* Effect.result(checkDocker);
        dockerHere = checked._tag === "Success" ? { problem: null, until: Infinity } : { problem: checked.failure, until: (yield* Clock.currentTimeMillis) + LOOK_AGAIN_MS };
      });
      if (!(yield* alone(check))) yield* Effect.sleep("1 second");
    }
    if (dockerHere.problem !== null) return yield* dockerHere.problem;
  });

  const prepare = Effect.fn("WorkspaceContainers.prepare")(function* (image: string) {
    yield* prepareImage(image);
    yield* preparePrograms(image);
  });

  const prepareImage = Effect.fn("WorkspaceContainers.prepareImage")(function* (image: string) {
    const { tag, build } = localImage(image);
    if (yield* isPresent(tag)) return;
    if (build === null) {
      yield* call(`get the image ${tag}`, ["pull", tag], "30 minutes");
      return yield* mapUsers(tag);
    }
    yield* Effect.logInfo("Building the workspace image. This takes a few minutes, once per version.");
    yield* writeFiles("build the image", options.buildDir, RECIPE);
    yield* call("build the image", ["build", ...build, "-t", tag, options.buildDir], "30 minutes");
    yield* mapUsers(tag);
  });

  const exec: WorkspaceContainers["Service"]["exec"] = Effect.fn("WorkspaceContainers.exec")(
    function* (id, args, { stdin, show = false } = {}) {
      const operation = "run a command in the workspace";
      const input = {
        command: command!,
        args: [
          ...prefix,
          "exec",
          ...(stdin === undefined ? [] : ["-i"]),
          containerName(id),
          ...args,
        ],
        timeout: "10 minutes",
        ...(stdin === undefined ? {} : { stdin }),
      } as const;
      const result = yield* (show
        ? Effect.map(runner.show(input), (code) => ({ code, stdout: "", stderr: "" }))
        : runner.run(input)
      ).pipe(Effect.mapError((cause) => new ContainerError({ operation, detail: "it did not finish", cause })));
      if (result.code === 0) return result.stdout.trim();
      return yield* new ContainerError({ operation, detail: show ? "see above" : result.stderr.trim().slice(-400) });
    },
  );

  const enter: WorkspaceContainers["Service"]["enter"] = (id, args, terminal) =>
    runner
      .show({
        command: command!,
        args: [...prefix, "exec", terminal ? "-it" : "-i", containerName(id), ...args],
        timeout: Duration.infinity,
        stdin: { caller: true },
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ContainerError({
              operation: "run a command in the workspace",
              detail: "it did not finish",
              cause,
            }),
        ),
      );

  const lent = Effect.gen(function* () {
    const args = ["ps", "-a", "--filter", "label=roamspace-lent", "--format", "{{.Names}}\t{{.State}}"];
    return (yield* call("list containers", args)).split("\n").flatMap((line) => {
      const [name, state] = line.trim().split("\t");
      return name === undefined || state === undefined || !name.endsWith(LENT)
        ? []
        : [{ machine: name.slice(0, -LENT.length), running: parseContainerStatus([state]) === "running" }];
    });
  });
  const endLent = Effect.fn("WorkspaceContainers.endLent")(function* (machine: string) {
    const found = (yield* lent).find((one) => one.machine === machine);
    if (found === undefined) return;
    const name = `${machine}${LENT}`;
    // Such as that the disk was full. Afterwards nobody can tell.
    if (!found.running)
      yield* Effect.logInfo("A lent container ended", { machine, log: yield* logOf(name) });
    yield* call("delete a lent container", ["rm", "-f", "-v", name]);
  });
  const logOf = (name: string) =>
    runner
      .run({ command: command!, args: [...prefix, "logs", "--tail=5", name], timeout: "20 seconds" })
      .pipe(
        Effect.map(({ stdout, stderr }) => `${stdout}${stderr}`.trim().slice(-600)),
        Effect.orElseSucceed(() => ""),
      );
  const lend: WorkspaceContainers["Service"]["lend"] = Effect.fn("WorkspaceContainers.lend")(
    function* ({ machine, host, image, address, seconds, idleMinutes, publicKey, memoryBytes }) {
      const operation = "start a container to lend";
      const allowed = yield* rights;
      yield* endLent(machine);
      // Without this, it could reach the other containers here, also those for other workspaces. With Podman,
      // each is alone already.
      if (!podman && (yield* Effect.result(call(operation, ["network", "inspect", LENT_NETWORK])))._tag === "Failure") {
        const apart = "com.docker.network.bridge.enable_icc=false";
        // Two can be started at the same time.
        yield* Effect.ignore(call(operation, ["network", "create", "--opt", apart, LENT_NETWORK]));
      }
      const name = `${machine}${LENT}`;
      yield* call(operation, [
        "run",
        "-d",
        "--pull=never",
        "--name",
        name,
        // So that commands can tell where they are.
        "--hostname",
        host,
        "--label",
        "roamspace-lent=yes",
        "--restart=no",
        // As a workspace, so that Podman makes only one copy of the image for its users.
        ...(podman ? [AS_INSIDE] : []),
        ...options.dns.map((server) => `--dns=${server}`),
        "--user",
        podman ? INSIDE : options.user,
        ...allowed,
        ...(podman ? [] : [`--network=${LENT_NETWORK}`]),
        // The owner's own work goes first, also when memory runs out.
        "--cpu-shares=128",
        "--oom-score-adj=500",
        `--memory=${memoryBytes}`,
        `--memory-swap=${memoryBytes}`,
        // What it writes to its log is on this machine's disk too.
        `--log-driver=${podman ? "k8s-file" : "json-file"}`,
        "--log-opt=max-size=10m",
        "--shm-size=1g",
        "-e",
        `LENT_TO=${publicKey}`,
        "-e",
        `LENT_SECONDS=${seconds}`,
        "-e",
        `LENT_IDLE_SECONDS=${Math.ceil(idleMinutes * 60)}`,
        "-p",
        `${address}::2222`,
        "--entrypoint",
        "/usr/bin/tini",
        localImage(image).tag,
        "--",
        `${PROGRAMS}/bin/start-lent`,
      ]);
      for (let attempt = 0; attempt < UNTIL_READY / 2; attempt += 1) {
        const script = ": < /dev/tcp/127.0.0.1/2222 && cut -d' ' -f1,2 /state/ssh/host.pub";
        const answer = yield* Effect.result(call(operation, ["exec", name, "bash", "-c", script]));
        if (answer._tag === "Success") {
          const port = /:(\d+)$/mu.exec(yield* call(operation, ["port", name, "2222"]))?.[1];
          if (port !== undefined) return { port: Number(port), hostKey: answer.success };
        }
        if (!(yield* lent).some((one) => one.machine === machine && one.running)) break;
        yield* Effect.sleep("500 millis");
      }
      const log = yield* logOf(name);
      return yield* new ContainerError({ operation, detail: `it does not answer. ${log}` });
    },
  );

  const extract = Effect.fn("WorkspaceContainers.extract")(function* (
    image: string,
    source: string,
    target: string,
  ) {
    const id = (yield* call("fetch an image", ["create", image], "30 minutes")).split("\n").at(-1)!;
    yield* call("copy a tool", ["cp", `${id}:${source}`, target]).pipe(
      Effect.ensuring(Effect.ignore(call("remove a container", ["rm", id]))),
    );
  });

  return WorkspaceContainers.of({
    status,
    built: builtImage,
    loaded,
    fetch: prepareImage,
    prepare,
    prepareDocker,
    launch,
    devices,
    attachDocker,
    dockerStatus,
    leftVolumes,
    forgetDocker,
    erase,
    own,
    canRun,
    asRoot,
    furnish,
    adopt,
    unpause,
    stop,
    exec,
    enter,
    lend,
    lent,
    endLent,
    extract,
  });
});

export const layer = (options: ContainerOptions) =>
  Layer.effect(WorkspaceContainers, make(options));
