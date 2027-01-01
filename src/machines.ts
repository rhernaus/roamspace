/**
 * What each of the owner's machines says of itself, in one object in the storage. So `roamspace status` on one of them knows about all.
 * The storage can be with a provider, and this is not encrypted. So it only has names, versions, times, numbers and the sentences in `SAYS`:
 * never a path, the message of an error or the title of a thread.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import packageJson from "../package.json" with { type: "json" };
import { LOCAL } from "./Containers.ts";
import { type CopyState, wrongWithCopy } from "./copying.ts";
import type { WorkspaceStatus } from "./Host.ts";
import { describeImage } from "./image.ts";
import type { Lender } from "./pool.ts";
import { StorageUnavailableError } from "./Records.ts";
import { makeShared, type SharedRecords } from "./shared.ts";
import { isNewer } from "./update.ts";

/** All that a machine says. A newer one can say more, which is shown as it is. */
export const SAYS = {
  down: "It does not run",
  saves: "Something is wrong with its saves",
  docker: "Docker does not work in it",
  restart: "It did not restart by itself",
  kept: "It can have work that is in no save",
  record: "Its record is missing from the storage",
  extra: "Something is wrong with this extra machine",
  waits: "It restarts once no agent is busy",
  waitsT3: "T3 Code in it restarts once no agent is busy",
} as const;

/** With how many threads hold it up, if that is known. */
export const waitsNow = (brief: string | undefined, onlyT3 = false) => `${onlyT3 ? SAYS.waitsT3 : SAYS.waits}${brief === undefined ? "" : `. Now ${brief}`}`;
/** What of that is news, in the storage and in a terminal. Agents start and end all day, so how many they are is none. */
export const kindOf = (what: string) => /your answer|at work|background|job/u.exec(what)?.[0] ?? what;

const Note = Schema.Struct({
  /** A workspace, or an extra machine. */
  about: Schema.NonEmptyString,
  what: Schema.NonEmptyString,
});
const Said = Schema.Struct({
  /** When it wrote this. */
  at: Schema.Finite,
  version: Schema.NonEmptyString,
  problems: Schema.Array(Note),
  /** What it still does by itself. */
  waits: Schema.Array(Note),
  /** Workspaces that only get all of its version with a restart. */
  outdated: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The last update of all machines that it saw. An older version of this program can follow it, so it does not go by the sentences. */
  update: Schema.optionalKey(
    Schema.Struct({
      /** Which one: when someone asked for it. */
      at: Schema.Finite,
      to: Schema.NonEmptyString,
      /** Why this machine does not have that version. One of `FAILS`. */
      problem: Schema.optionalKey(Schema.NonEmptyString),
      /** Workspaces that still have to restart, and those that could not. */
      left: Schema.Array(Schema.String),
      failed: Schema.Array(Schema.String),
    }),
  ),
});
export type Said = typeof Said.Type;
export type AllSaid = Readonly<Record<string, Said>>;

/** Why an update did not work. */
export const FAILS = {
  download: "the download did not work",
  start: "the new version did not start",
  byHand: "it has to be done by hand there, with `roamspace update`",
} as const;
export type Fails = keyof typeof FAILS;

/** Without a change, a machine writes this often. */
export const SAY_EVERY_MS = 10 * 60_000;
/** After this, it is off, or cannot reach the storage. */
export const SILENT_MS = 25 * 60_000;

export const makeMachines = (records: SharedRecords) => {
  const shared = makeShared({
    records,
    key: "machines",
    what: "list of what your machines say",
    schema: Schema.Record(Schema.String, Said),
    empty: {},
    failed: (detail, rejected, cause) => new StorageUnavailableError({ detail, rejected, cause }),
  });
  return {
    read: shared.read,
    /** Each machine only writes about itself. Undefined takes it out. */
    set: (machine: string, said: Said | undefined) =>
      shared.change((all) => {
        const { [machine]: before, ...others } = all;
        if (said === undefined) return Effect.succeed(before === undefined ? all : others);
        return Effect.succeed({ ...others, [machine]: said });
      }),
  };
};

export const clockTime = (at: number) =>
  // With the time zone: a server is often in another one than whoever reads this.
  new Date(at).toLocaleString("en-GB", {
    ...{ day: "numeric", month: "short", year: "numeric" },
    ...{ hour: "2-digit", minute: "2-digit", timeZoneName: "short" },
  });
type Stored = WorkspaceStatus["record"];
export const isGone = (record: Stored): record is null => record === null || record?.state === "deleted" || record?.state === "deleting";
/** Of a folder that no save has, for whoever is not on its machine. How large it is, only that one can tell. */
export const notSaved = ({ record }: Pick<WorkspaceStatus, "record">) =>
  record?.local === true && !isGone(record) ? [`  in no save: ${LOCAL} on ${record.machine}. \`roamspace status\` there says how large it is`] : [];
export const lastSave = (record: Stored) => (record?.savedAt ? `work until ${clockTime(Date.parse(record.savedAt))}` : "never");

/** Without agents at work, there is one every half hour, and a save itself takes some minutes at most. */
export const OVERDUE_MS = 45 * 60_000;
const isLate = (record: Stored, now: number) => now - Date.parse(record?.savedAt ?? "") > OVERDUE_MS;
/** Of a machine that does not say how it is, only this shows. */
export const noNews = ({ record, owned }: WorkspaceStatus, now: number) =>
  !owned && record?.state === "active" && isLate(record, now)
    ? `No newer save came from ${record.machine}. If that machine is on, run \`roamspace status\` there.`
    : undefined;

export interface Wrong {
  /** One of `SAYS`, for all machines. */
  readonly what: string;
  /** For this machine only. Of unsaved work and a container that does not run, `status` here shows more itself. */
  readonly detail?: string;
}
/**
 * What is wrong with what this machine has of a workspace: for `status` here, and for what the others hear. Without what all machines see
 * in the record itself.
 */
export const wrongWith = (
  { name, record, owned, container, kept }: WorkspaceStatus,
  { saves, docker, restart }: { readonly saves?: string | undefined; readonly docker?: string | undefined; readonly restart?: string | undefined },
  now: number,
): ReadonlyArray<Wrong> => {
  const late =
    // Seen from outside the service, so it also shows when that is dead or the disk is full.
    owned && container === "running" && isLate(record, now) ? "No newer save is done yet: it takes long, or it fails. See `journalctl --user -u roamspace`." : undefined;
  const detail = saves ?? late;
  return [
    ...(owned && record?.state === "active" && container !== "running" && container !== "paused" ? [{ what: SAYS.down }] : []),
    ...(detail === undefined ? [] : [{ what: SAYS.saves, detail }]),
    ...(docker === undefined ? [] : [{ what: SAYS.docker, detail: docker }]),
    ...(restart === undefined ? [] : [{ what: SAYS.restart, detail: `It did not restart by itself. ${restart} Solve that, and run: roamspace restart ${name} --wait` }]),
    ...(kept.length === 0 ? [] : [{ what: SAYS.kept }]),
    ...(record === null ? [{ what: SAYS.record }] : []),
  ];
};

/** Where a workspace is, and how to go on if something is not right with that. */
export const whereIs = ({ name, record, owned, container }: WorkspaceStatus) =>
  record === undefined
    ? `the storage does not answer. Here: ${container}`
    : record === null
      ? "its record is missing from the storage"
      : record.state === "deleting"
        ? `its deletion was interrupted. Finish it with \`roamspace delete ${name}\``
        : record.state === "deleted"
          ? `deleted, but this machine still has files of it. Remove them with \`roamspace delete ${name}\``
          : record.state === "moved"
            ? "moved with the whole storage. To use that here, run `roamspace machine add` for this machine on one that has it"
            : record.state === "saved"
              ? `saved, not running, with ${describeImage(record.image)}`
              : owned
                ? `here (${container}), with ${describeImage(record.image)}`
                : `on ${record.machine}, with ${describeImage(record.image)}`;

const DAY_MS = 24 * 60 * 60_000;
const howLong = (ms: number) => {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 120 ? `${minutes} minutes` : minutes < 48 * 60 ? `${Math.floor(minutes / 60)} hours` : `${Math.floor(minutes / 1440)} days`;
};
const moreOn = (machine: string) => `More about it: \`roamspace status\` on ${machine}`;

/** What the machines say, for whoever looks from `here`. */
export const hear = ({ here, all, workspaces, lenders, keeper, now }: {
  /** Of this one, `status` shows more itself. Null shows it like the others. */
  readonly here: string | null;
  readonly all: AllSaid;
  readonly workspaces: ReadonlyArray<WorkspaceStatus>;
  readonly lenders: ReadonlyArray<string>;
  readonly keeper: string | null;
  readonly now: number;
}) => {
  const isHere = (name: string) => name.toLowerCase() === here?.toLowerCase();
  const said = new Map(Object.entries(all).filter(([name]) => !isHere(name)));
  const names = [...workspaces.flatMap(({ owned, record }) => (!owned && record?.state === "active" ? [record.machine] : [])), ...lenders];
  // It comes from an address, which has no capitals. The name of a machine can.
  if (keeper !== null) names.push([...names, ...said.keys()].find((name) => name.toLowerCase() === keeper.toLowerCase()) ?? keeper);
  /** With one of these off, something does not work. */
  const matter = [...new Set(names)].filter((name) => !isHere(name));
  const recent = [...said].filter(([, { at }]) => now - at <= SILENT_MS);
  const silent = matter.filter((name) => said.has(name) && !recent.some(([one]) => one === name));
  /** They have an older roamspace. */
  const unheard = matter.filter((name) => !said.has(name));
  const shown = new Set(workspaces.map(({ name }) => name));
  const versions = Map.groupBy([...(here === null ? [] : [[here, packageJson.version] as const]), ...recent.map(([name, { version }]) => [name, version] as const)], ([, version]) => version);
  return {
    silent,
    /** What others say of this workspace. It can be about an older copy, on a machine that had it. */
    of: (workspace: WorkspaceStatus) => {
      const { name, record } = workspace;
      const late = record?.state === "active" && !said.has(record.machine) ? noNews(workspace, now) : undefined;
      const found = recent.flatMap(([machine, { problems, waits }]) => {
        const wrong = problems.filter(({ about }) => about === name);
        return [
          ...wrong.map(({ what }) => `  problem: ${what}.`),
          ...waits.flatMap(({ about, what }) => (about === name ? [`  ${what}.`] : [])),
          ...(wrong.length === 0 ? [] : [`  ${moreOn(machine)}`]),
        ];
      });
      return {
        lines: [...(late === undefined ? [] : [`  problem: ${late}`]), ...found],
        isUnwell: late !== undefined || recent.some(([, { problems }]) => problems.some(({ about }) => about === name)),
      };
    },
    /** Such as a rented machine, or files of a workspace that is deleted. */
    others: recent.flatMap(([machine, { problems }]) =>
      problems.flatMap(({ about, what }) => (shown.has(about) ? [] : [{ about, line: `${about}: ${what}. ${moreOn(machine)}` }])),
    ),
    silence: silent.map((name) => {
      const ms = now - said.get(name)!.at;
      return `Nothing was heard of ${name} for ${howLong(ms)}. Is it on?${ms < DAY_MS ? "" : ` If you do not use it anymore: roamspace machine remove ${name}`}`;
    }),
    updates: Object.entries(all).flatMap(([name, { at, version, update }]) =>
      update === undefined || !isNewer(update.to, version) || now - at > SILENT_MS
        ? []
        : [
            update.problem === undefined
              ? { about: name, isWrong: false, line: `${name} updates to ${update.to}.` }
              : { about: name, isWrong: true, line: `${name}: its update to ${update.to} failed: ${update.problem}.${isHere(name) ? "" : ` ${moreOn(name)}`}` },
          ],
    ),
    versions:
      versions.size < 2 ? [] : [`Versions of roamspace: ${[...versions].map(([version, which]) => `${version} on ${which.map(([name]) => name).join(", ")}`).join("; ")}`],
    /** The end of `status`. */
    verdict: (unwell: ReadonlySet<string>, well: string) => [
      unwell.size > 0 ? `✗ Not all is well. Look above at: ${[...unwell].join(", ")}.` : unheard.length > 0 ? "No problem was found, but not all is known." : well,
      ...(unheard.length === 0
        ? []
        : [`  ${unheard.join(", ")} can have a problem that only shows with \`roamspace status\` there. With the newest roamspace, a machine says that by itself.`]),
    ],
  };
};

/** What the owner has to hear if nobody makes a second copy. A bucket has no keeper, and copies of its own. */
export const withoutCopy = (keeper: string | null, copies: Readonly<Record<string, CopyState>>, workspaces: ReadonlyArray<WorkspaceStatus>) =>
  keeper !== null && Object.keys(copies).length === 0 && workspaces.some(({ record }) => record?.savedAt && !isGone(record))
    ? `Second copy: none, so all saves are only on ${keeper}. If its disk breaks, they are gone. Make a copy on another disk, or better on another machine:\n  roamspace storage copy --to <folder> --nightly`
    : undefined;

/** What `roamspace status` says in a workspace: nothing of folders, of money, or of where the storage is. */
export const overview = ({ workspaces, copies, lenders, ...input }: {
  readonly all: AllSaid;
  readonly workspaces: ReadonlyArray<WorkspaceStatus>;
  readonly lenders: ReadonlyArray<readonly [name: string, lender: Lender | undefined]>;
  readonly keeper: string | null;
  readonly copies: Readonly<Record<string, CopyState>>;
  readonly now: number;
}) => {
  // From in there, each machine is another one.
  const seen = workspaces.filter(({ record }) => record?.state !== "deleted").map((one) => ({ ...one, owned: false }));
  const heard = hear({ ...input, here: null, workspaces: seen, lenders: lenders.map(([name]) => name) });
  const unwell = new Set<string>();
  const lines = seen.flatMap((one) => {
    const { lines, isUnwell } = heard.of(one);
    if (isUnwell || !one.record || one.record.state === "deleting") unwell.add(one.name);
    return [`${one.name}: ${one.record === undefined ? "its record cannot be read" : whereIs(one)}`, ...(isGone(one.record) || !one.record ? [] : [`  last save: ${lastSave(one.record)}`]), ...notSaved(one), ...lines];
  });
  for (const { about, line } of heard.others) {
    lines.push(line);
    unwell.add(about);
  }
  for (const [name, lender] of lenders)
    if (lender?.loans.some(({ problem }) => problem !== null)) {
      lines.push(`${name}: It could not start a container that it lends. ${moreOn(name)}`);
      unwell.add(name);
    }
  lines.push(...heard.silence, ...heard.updates.map(({ line }) => line), ...heard.versions);
  for (const { about, isWrong } of heard.updates) if (isWrong) unwell.add(about);
  for (const name of heard.silent) unwell.add(name);
  const wrong = Object.entries(copies).flatMap(
    ([name, state]) => wrongWithCopy(name, { ...state, problem: state.problem === null ? null : "It could not make a newer one. `roamspace status` there says why." }, input.now) ?? [],
  );
  const none = withoutCopy(input.keeper, copies, workspaces);
  if (none !== undefined) wrong.push(none);
  if (wrong.length > 0) unwell.add("the second copy");
  return [...(seen.length === 0 ? ["No workspaces yet."] : lines), ...wrong, ...heard.verdict(unwell, "✓ All is well.")].join("\n");
};
