/** What `roamspace doctor` looks at on the machine itself. It changes nothing. `image/doctor.sh` does the same in a workspace. */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

export interface Finding {
  readonly state: "ok" | "info" | "warn" | "fail";
  readonly about: string;
  /** What to do, unless it is fine. */
  readonly detail: string;
}

/** What roamspace has on a disk. */
export type Use = "workspaces" | "saves" | "images" | "settings";
/** What goes wrong there without room. */
const FULL: Record<Use, string> = {
  workspaces: "Work in the workspaces can fail.",
  saves: "All machines save here, and that can fail.",
  images: "New images can fail.",
  settings: "Saving and restoring can fail.",
};
/** What still needs room there. */
const NEEDS: Partial<Record<Use, string>> = {
  workspaces: "Each workspace has a system of about 5 GB, and grows with its work.",
  saves: "The saves of all machines are here, and grow. To keep fewer old ones, use `roamspace thin`.",
  images: "A new image needs about 15 GB for a moment.",
};
const list = new Intl.ListFormat("en-GB");

export interface Facts {
  readonly engine: string;
  readonly answers: boolean;
  readonly service: boolean;
  /** Whether the storage of all workspaces runs. Undefined if this machine does not keep it. */
  readonly storage?: boolean | undefined;
  readonly watches: number;
  readonly instances: number;
  readonly controllers: string;
  /** Each once, also if more of this is on the same one. */
  readonly disks: ReadonlyArray<{ readonly at: string; readonly free: number; readonly has: ReadonlyArray<Use> }>;
  /** Of which it could not find the disk. */
  readonly unseen: ReadonlyArray<{ readonly has: Use; readonly why: string }>;
  readonly freeMemory: number;
  readonly memory: number;
  /** In seconds, compared with a server on the internet. */
  readonly clock: number | undefined;
  /** Why a start could not make the disk of a workspace here, in the words of that start. */
  readonly noDisk: string | null;
  /** It has workspaces, and does not only lend. */
  readonly runs: boolean;
}

const GB = 1024 ** 3;
const gb = (bytes: number) => `${Math.floor(bytes / GB)} GB`;

export const judge = (facts: Facts): ReadonlyArray<Finding> => {
  const ok = (about: string): Finding => ({ state: "ok", about, detail: "" });
  const bad = (state: "warn" | "fail", about: string, detail: string): Finding => ({ state, about, detail });
  return [
    !facts.answers
      ? bad("fail", `${facts.engine} does not answer`, `No workspace can start. See what \`${facts.engine.toLowerCase()} info\` says.`)
      : ok(facts.engine),
    // One that only lends needs neither.
    ...(!facts.runs
      ? []
      : [
          facts.engine === "Podman"
            ? ok("Podman, for workspaces")
            : bad("fail", "no Podman", "Workspaces cannot start here. Run `roamspace release` for each, install `podman` and `crun`, run `roamspace setup`, and start them."),
          facts.noDisk === null ? ok("btrfs") : bad("fail", "btrfs", `Workspaces cannot start here. ${facts.noDisk}`),
        ]),
    facts.service
      ? ok("the service runs")
      : bad("fail", "the service does not run", "Nothing is saved. See `systemctl --user status roamspace`."),
    ...(facts.storage === undefined
      ? []
      : facts.storage
        ? [ok("the storage runs")]
        : [bad("fail", "the storage does not run", "No machine can save or start a workspace. Run `systemctl --user start roamspace-storage`.")]),
    /\bmemory\b/u.test(facts.controllers)
      ? ok("control groups")
      : bad("warn", "control groups", "This user may not divide memory between programs, so agents may have no screens."),
    facts.watches >= 524_288 && facts.instances >= 1024
      ? ok("file watchers")
      : bad(
          "warn",
          `file watchers: ${facts.watches} files in ${facts.instances} programs`,
          "Dev servers can stop with \"too many open files\". Run `printf 'fs.inotify.max_user_watches=524288\\nfs.inotify.max_user_instances=1024\\n' | sudo tee /etc/sysctl.d/60-watches.conf && sudo sysctl --system`.",
        ),
    ...facts.disks.map(({ at, free, has }) => {
      const about = `disk at ${at}, with ${list.format(has)}: ${gb(free)} free`;
      if (free < 5 * GB) return bad("fail", about, `${has.map((use) => FULL[use]).join(" ")} Make room.`);
      const needs = has.flatMap((use) => NEEDS[use] ?? []);
      return free < 20 * GB && needs.length > 0 ? bad("warn", about, needs.join(" ")) : ok(about);
    }),
    ...facts.unseen.map(({ has, why }): Finding => ({ state: "info", about: `disk with ${has}: not checked. ${why}`, detail: "" })),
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
/** `MemAvailable` counts what the kernel can give back, and `os.freemem` in Node does so too on Linux. */
export const memory = () => ({ memory: NodeOS.totalmem(), freeMemory: NodeOS.freemem() });

export const show = ({ state, about, detail }: Finding) =>
  `${{ ok: "ok  ", info: "-   ", warn: "WARN", fail: "FAIL" }[state]}  ${about}${detail === "" ? "" : `\n      ${detail}`}`;
