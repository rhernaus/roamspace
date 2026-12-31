/** The disk with btrfs that `roamspace setup --disk` makes for the workspaces, in a file. */
import * as NodeFS from "node:fs";

import type { Disk } from "./Contents.ts";

const GB = 1024 ** 3;
const OPTIONS = "loop,noatime,nofail,user_subvol_rm_allowed,flushoncommit";
/**
 * Without direct I/O, reads through the file reach the disk almost one at a time, and all that writes waits for them. `mount` has no
 * option for it, so udev turns it on each time that the file gets its loop device.
 */
const RULE = 'KERNEL=="loop*", ATTR{loop/backing_file}=="*/workspaces.btrfs", ATTR{loop/dio}=="0", RUN+="/usr/sbin/losetup --direct-io=on $devnode"';
const RULE_FILE = "/etc/udev/rules.d/60-roamspace.rules";
const ADD_RULE = [`echo '${RULE}' | sudo tee ${RULE_FILE} > /dev/null`, "sudo udevadm control --reload"];
/** For a disk that is in use already. Nothing has to stop for it. */
export const TURN_ON_DIRECT = [...ADD_RULE, "sudo udevadm trigger --settle --sysname-match='loop*'"].join(" && ");

/** Whether the file with the workspaces has direct I/O. Undefined if they are not in such a file, or if it is not mounted. */
export const isDirect = (file: string, devices = "/sys/block"): boolean | undefined => {
  const read = (device: string, what: string) => {
    try {
      return NodeFS.readFileSync(`${devices}/${device}/loop/${what}`, "utf8").trim();
    } catch {
      return undefined; // no loop device, or one without a file
    }
  };
  const device = NodeFS.existsSync(file) ? NodeFS.readdirSync(devices).find((one) => read(one, "backing_file") === NodeFS.realpathSync(file)) : undefined;
  return device === undefined ? undefined : read(device, "dio") === "1";
};

/** What a new image needs for a moment. */
const STAYS_FREE = 15 * GB;

/** In bytes. Undefined if it is not a size such as 100G or 1T. */
export const sizeIn = (text: string): number | undefined => {
  const [, count, unit] = /^([1-9]\d{0,5})(G|T)B?$/iu.exec(text) ?? [];
  return count === undefined ? undefined : Number(count) * (unit!.toUpperCase() === "T" ? 1024 : 1) * GB;
};

/** The largest that fits, in GB. */
const mostIn = (free: number) => Math.floor((free - STAYS_FREE) / GB);
/** In GB. A workspace starts with about 5. */
const LEAST = 10;

/** What to do where there is no btrfs. */
export const propose = ({ at, free }: Pick<Disk, "at" | "free">) => {
  const most = mostIn(free);
  return most >= LEAST
    ? `Workspaces need a disk with btrfs. \`roamspace setup\` makes one if you add \`--disk ${Math.min(most, 100)}G\` to it, in a file of that size.`
    : `Workspaces need a disk with btrfs. \`roamspace setup --disk ${LEAST}G\` makes a small one, in a file, and 15 GB more has to stay free for images. The disk at ${at} has ${Math.floor(free / GB)} GB free, so first make ${LEAST - most} GB of room.`;
};

export const tooLarge = (size: number, { at, free }: Pick<Disk, "at" | "free">): string | undefined => {
  if (free - size >= STAYS_FREE) return undefined;
  const most = mostIn(free);
  return `The disk at ${at} has ${Math.floor(free / GB)} GB free, and 15 GB of that has to stay free for images. So ${size / GB} GB does not fit. ${most >= LEAST ? `Choose at most ${most}G, or make` : "Make"} room first.`;
};

/** A space ends a field there. */
const forFstab = (name: string) => name.replace(/[ \t\n\\]/gu, (one) => `\\${one.charCodeAt(0).toString(8).padStart(3, "0")}`);
export const isInFstab = (fstab: string, directory: string) =>
  fstab.split("\n").some((line) => !line.trimStart().startsWith("#") && line.trim().split(/\s+/u)[1] === forFstab(directory));

export interface DiskPlan {
  /** What the owner sees, and what runs: the same. */
  readonly commands: ReadonlyArray<string>;
  /** Puts all back if one of them failed. */
  readonly undo: string;
  readonly old: string | null;
  readonly names: ReadonlyArray<string>;
}

const quote = (value: string) => (/^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

export const planOf = (disk: {
  readonly directory: string;
  readonly file: string;
  /** Where the files of now go. Null if there are none. */
  readonly old: string | null;
  /** The workspaces that this machine had. All are released. */
  readonly names: ReadonlyArray<string>;
  readonly size: number;
  readonly user: string;
}): DiskPlan => {
  const [directory, file] = [quote(disk.directory), quote(disk.file)];
  const old = disk.old === null ? null : quote(disk.old);
  return {
    old: disk.old,
    names: disk.names,
    commands: [
      // Asks for a password before anything changes.
      "sudo true",
      `fallocate -l ${disk.size / GB}G ${file}`,
      `mkfs.btrfs -q ${file}`,
      old === null ? `rmdir ${directory}` : `mv -T ${directory} ${old}`,
      // Of root, so nothing gets in here while the disk is not mounted.
      `sudo mkdir -m 755 ${directory}`,
      ...ADD_RULE,
      `sudo mount -t btrfs -o ${OPTIONS} ${file} ${directory}`,
      `sudo chown ${disk.user} ${directory}`,
      `chmod 700 ${directory}`,
      ...disk.names.flatMap((name) => [`mkdir -m 700 ${directory}/${name}`, `cp ${old}/${name}/lease.json ${directory}/${name}/`]),
      // Not `echo`, which can change the backslashes. The last line in there can be without an end.
      `printf '\\n%s\\n' ${quote(`${forFstab(disk.file)} ${forFstab(disk.directory)} btrfs ${OPTIONS} 0 0`)} | sudo tee -a /etc/fstab > /dev/null`,
    ],
    undo: [
      `if mountpoint -q ${directory}; then sudo umount ${directory} || exit; fi`,
      old === null
        ? `[ -O ${directory} ] || { sudo rmdir ${directory} || true; mkdir -m 700 ${directory}; }`
        : `[ ! -e ${old} ] || { sudo rmdir ${directory} || true; mv -T ${old} ${directory}; }`,
      `rm -f ${file}`,
      `[ ! -e ${RULE_FILE} ] || sudo rm -f ${RULE_FILE}`,
    ].join("\n"),
  };
};
