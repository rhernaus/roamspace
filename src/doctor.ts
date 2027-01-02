/** What `roamspace doctor` looks at on the machine itself. It changes nothing. `image/doctor.sh` does the same in a workspace. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { TURN_ON_DIRECT } from "./disk.ts";
import { isNewer } from "./update.ts";

export interface Finding {
  readonly state: "ok" | "warn" | "fail";
  readonly about: string;
  /** What to do, unless it is fine. */
  readonly detail: string;
}

/** What has to be there before `setup`, and what workspaces need. For `setup`, `machine add` and `doctor`. */
export interface Needs {
  readonly engine: string;
  readonly isInstalled: boolean;
  readonly answers: boolean;
  readonly isRoot: boolean;
  /** Of Podman. Empty if it does not say. */
  readonly runtime: string;
  /** Of Podman, such as 4.9.3. Empty if it does not say. */
  readonly version: string;
  /** Whether Podman has numbers of this user for the other users in a container. */
  readonly hasIds: boolean;
  /** The first of those that nobody has yet. */
  readonly freeId: number;
  readonly session: Session;
  readonly lingers: boolean;
  /** Whether this user may turn that on without `sudo`. Then `setup` does it. */
  readonly canLinger: boolean;
  /** Whether `btrfs-progs` is there. */
  readonly hasTools: boolean;
  /** Why a start could not make the disk of a workspace here, in the words of that start. */
  readonly noDisk: string | null;
}
export type Session = "works" | "none" | "no systemd";

export interface Facts extends Needs {
  /** Undefined before `setup`. */
  readonly service: boolean | undefined;
  /** Whether the storage of all workspaces runs. Undefined if this machine does not keep it. */
  readonly storage?: boolean | undefined;
  readonly watches: number;
  readonly instances: number;
  readonly controllers: string;
  /** Each once, also if more of this is on the same one. */
  readonly disks: ReadonlyArray<{ readonly at: string; readonly free: number; readonly has: ReadonlyArray<"workspaces" | "images" | "settings" | "storage"> }>;
  /** Whether the file with the workspaces has direct I/O. Undefined if they are not in a file. */
  readonly direct?: boolean | undefined;
  readonly freeMemory: number;
  readonly memory: number;
  /** In seconds, compared with a server on the internet. */
  readonly clock: number | undefined;
  /** It has workspaces, and does not only lend. */
  readonly runs: boolean;
  /** Why the storage of all workspaces does not answer. */
  readonly silence?: string | undefined;
  /** How much room a workspace needs that is about to move here, in bytes. */
  readonly comes?: number | undefined;
}

const GB = 1024 ** 3;
const gb = (bytes: number) => `${Math.floor(bytes / GB)} GB`;

const ok = (about: string): Finding => ({ state: "ok", about, detail: "" });
const bad = (state: "warn" | "fail", about: string, detail: string): Finding => ({ state, about, detail });

export const judgeSession = ({ session, lingers, canLinger }: Pick<Needs, "session" | "lingers" | "canLinger">): Finding =>
  session === "no systemd"
    ? bad("fail", "no systemd", "It keeps workspaces running and saved. In WSL, put `systemd=true` below `[boot]` in `/etc/wsl.conf`, and run `wsl --shutdown` in Windows. Elsewhere, use a Linux that runs systemd.")
    : session === "none"
      ? bad("fail", "no systemd session of this user", "It keeps workspaces running and saved. Log in as this user itself, with SSH or on the screen of this machine, and not with `su` or `sudo`. Is it the same there? Then run `sudo apt-get install -y dbus-user-session`, and log in again.")
      : lingers
        ? ok("a systemd session of this user")
        : bad(canLinger ? "warn" : "fail", "this user's programs end at log-out", "Workspaces would stop when this user logs out. Run `sudo loginctl enable-linger \"$(id -un)\"`.");

/** Containers get the numbers of their users with `--userns=keep-id:uid=…`, also the one for what a machine lends. */
const isTooOld = ({ version }: Needs) => version !== "" && isNewer("4.3.0", version);

/** Without these, `setup` cannot do its work. */
export const judgeBase = (needs: Needs): ReadonlyArray<Finding> => [
  needs.answers
    ? isTooOld(needs)
      ? bad("fail", `Podman ${needs.version} is too old`, "roamspace needs Podman 4.3 or newer. That comes with a newer version of your Linux. On Ubuntu 22.04, update Ubuntu to 24.04 with `sudo do-release-upgrade`.")
      : ok(needs.engine)
    : needs.isInstalled
      ? bad("fail", `${needs.engine} does not answer`, `No workspace can start. See what \`${needs.engine.toLowerCase()} info\` says.`)
      : bad("fail", `no ${needs.engine}`, "Run `sudo apt-get install -y podman crun`."),
  ...(needs.hasIds
    ? []
    : [bad("fail", "users in a container", `Podman has no numbers for the other users in a container. Run \`sudo usermod --add-subuids ${needs.freeId}-${needs.freeId + 65_535} --add-subgids ${needs.freeId}-${needs.freeId + 65_535} "$(id -un)" && podman system migrate\`.`)]),
  judgeSession(needs),
];

/** What a machine that only lends can do without. */
export const judgeWorkspaces = (needs: Needs): ReadonlyArray<Finding> => [
  needs.isRoot
    ? bad("fail", "root", "Workspaces cannot run as root. Log in as an ordinary user. As root, this machine can only lend.")
    : !needs.answers || isTooOld(needs)
      ? undefined
      : needs.engine === "Podman"
        ? ok("Podman, for workspaces")
        : bad("fail", "no Podman", "Workspaces need it, and only lending works without. Run `sudo apt-get install -y podman crun`, and then `roamspace setup`. Does this machine have workspaces with Docker? Then first run `roamspace release` for each, and start them after."),
  needs.runtime === "" || needs.runtime === "crun"
    ? undefined
    : bad("warn", `Podman uses ${needs.runtime}`, "Docker in a workspace needs crun. Run `sudo apt-get install -y crun`. Is it the same after that? Then put `runtime = \"crun\"` below `[engine]` in `~/.config/containers/containers.conf`."),
  needs.hasTools ? undefined : bad("fail", "no btrfs-progs", "Workspaces need it. Run `sudo apt-get install -y btrfs-progs`."),
  needs.noDisk === null ? (needs.hasTools ? ok("btrfs") : undefined) : bad("fail", "btrfs", needs.noDisk),
].filter((one) => one !== undefined);

/** What to do about all that fails. */
export const failsIn = (findings: ReadonlyArray<Finding>) => findings.filter(({ state }) => state === "fail").map(({ detail }) => detail);

export const judge = (facts: Facts): ReadonlyArray<Finding> => {
  return [
    ...judgeBase(facts),
    ...(facts.runs ? judgeWorkspaces(facts) : []),
    ...(facts.service === undefined
      ? []
      : [
          facts.service
            ? ok("the service runs")
            : bad("fail", "the service does not run", "Nothing is saved. See `systemctl --user status roamspace`."),
        ]),
    ...(facts.storage !== false && facts.silence !== undefined
      ? [bad("fail", "the storage does not answer", facts.silence)]
      : facts.storage === undefined
        ? facts.service === undefined ? [] : [ok("the storage answers")]
        : facts.storage
          ? [ok("the storage runs")]
          : [bad("fail", "the storage does not run", "No machine can save or start a workspace. Run `systemctl --user start roamspace-storage`.")]),
    /\bmemory\b/u.test(facts.controllers)
      ? ok("control groups")
      : bad("warn", "control groups", "This user may not divide memory between programs, so workspaces can take all of it, and agents may have no screens."),
    facts.watches >= 524_288 && facts.instances >= 1024
      ? ok("file watchers")
      : bad(
          "warn",
          `file watchers: ${facts.watches} files in ${facts.instances} programs`,
          "Dev servers can stop with \"too many open files\". Run `printf 'fs.inotify.max_user_watches=524288\\nfs.inotify.max_user_instances=1024\\n' | sudo tee /etc/sysctl.d/60-watches.conf && sudo sysctl --system`.",
        ),
    ...facts.disks.map(({ at, free, has }) => {
      const about = `disk at ${at}, with ${has.join(" and ")}: ${gb(free)} free`;
      const comes = has.includes("workspaces") ? (facts.comes ?? 0) : 0;
      if (comes > 0 && free < comes + 5 * GB)
        return bad("fail", about, `The workspace needs ${Math.ceil(comes / GB)} GB, and 5 GB more has to stay free. Make room.`);
      if (free < 5 * GB) return bad("fail", about, has.includes("workspaces") ? "Work in the workspaces, and saves, can fail. Make room." : "Saves and new images can fail. Make room.");
      if (free >= 20 * GB) return ok(about);
      if (has.includes("images")) return bad("warn", about, "A new image needs about 15 GB for a moment.");
      if (has.includes("workspaces")) return bad("warn", about, "Each workspace has a system of about 5 GB, and grows with its work.");
      return has.includes("storage") ? bad("warn", about, "All saves go there, and nothing is saved anymore once it is full.") : ok(about);
    }),
    ...(facts.direct === undefined
      ? []
      : [
          facts.direct
            ? ok("direct I/O for the disk of the workspaces")
            : bad("warn", "no direct I/O for the disk of the workspaces", `Workspaces can stop for a minute when programs read a lot at the same time. Run this once. They go on meanwhile:\n      ${TURN_ON_DIRECT}\n      Does this warning stay? Then the disk below refuses it, such as one with sectors of 4096 bytes. All works as before.`),
        ]),
    facts.freeMemory < facts.memory / 10
      ? bad("warn", `memory: ${gb(facts.freeMemory)} of ${gb(facts.memory)} free`, "Programs can be ended. Run less, or use `roamspace burst`.")
      : ok(`memory: ${gb(facts.freeMemory)} of ${gb(facts.memory)} free`),
    facts.clock === undefined
      ? bad("warn", "clock", "No server answered, so it is not checked. Is this machine online?")
      : Math.abs(facts.clock) > 60
        ? bad("fail", `clock: ${Math.round(facts.clock)} seconds off`, "The storage refuses this machine if it is far off. Run `sudo timedatectl set-ntp true`.")
        : ok("clock"),
  ];
};

export const numberIn = (file: string) => {
  try {
    return Number(NodeFS.readFileSync(file, "utf8").trim());
  } catch {
    return 0;
  }
};
export const textIn = (file: string) => {
  try {
    return NodeFS.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
};
/** After those that `/etc/subuid` and `/etc/subgid` give away. */
export const freeIdIn = (text: string) =>
  Math.max(100_000, ...[...text.matchAll(/^[^:\n]+:(\d+):(\d+)$/gmu)].map(([, from, count]) => Number(from) + Number(count)));
/** `MemAvailable` counts what the kernel can give back, and `os.freemem` in Node does so too on Linux. */
export const memory = () => ({ memory: NodeOS.totalmem(), freeMemory: NodeOS.freemem() });

export const show = ({ state, about, detail }: Finding) =>
  `${{ ok: "ok  ", warn: "WARN", fail: "FAIL" }[state]}  ${about}${detail === "" ? "" : `\n      ${detail}`}`;
