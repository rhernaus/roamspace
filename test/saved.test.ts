/** The commands of image/saves.mjs, with what the service answers. */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";

import { afterAll, assert, beforeEach, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeAsks } from "../src/asks.ts";
import type { Cancelled } from "../src/restarts.ts";
import { answerSaved, placeOf, type SavedPorts, someOf } from "../src/saved.ts";
import { surplusOf } from "../src/Saves.ts";
import { WorkspaceRefusedError } from "../src/Host.ts";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "saved-")));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));
const bin = path.join(base, "bin");
fs.mkdirSync(bin);
for (const name of ["workspace-save", "workspace-restore", "workspace-restart", "roamspace"]) {
  fs.writeFileSync(path.join(bin, `${name}.mjs`), fs.readFileSync("image/saves.mjs"));
}

const SAVE = "ab".repeat(32);
const AT = Date.parse("2026-12-26T12:00:00Z");
let count = 0;
let root: string;
let state: string;
/** Until when each list of names was asked for. */
let looked: Array<number | undefined>;
/** What the save has. */
let saved: string;
let asks: ReturnType<typeof makeAsks>;
let ports: SavedPorts;
let brought: Array<{ file: string | ReadonlyArray<string>; save: string | undefined; before?: number }>;
const put = (folder: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  fs.writeFileSync(path.join(folder, file), text);
  fs.utimesSync(path.join(folder, file), 1000, 1000);
};
const read = (file: string) => fs.readFileSync(path.join(state, file), "utf8");
const erase = (folder: string) =>
  Effect.sync(() => void execFileSync("sh", ["-c", 'chmod -R u+rwX "$1" 2> /dev/null; rm -rf "$1"', "sh", folder]));
const refuse = (detail: string) => new WorkspaceRefusedError({ reason: "missing", detail });

beforeEach(async () => {
  root = path.join(base, String((count += 1)));
  [state, saved] = [path.join(root, "state"), path.join(root, "saved")];
  for (const one of [state, saved]) fs.mkdirSync(one, { recursive: true });
  asks = makeAsks(path.join(root, "asks"));
  await Effect.runPromise(asks.prepare("demo"));
  [brought, looked] = [[], []];
  const inSave = (file: string) => path.join(saved, file.replace(/^\/state\//u, ""));
  const found = (file: string) => {
    const stat = fs.lstatSync(inSave(file), { throwIfNoEntry: false });
    return stat && { id: SAVE, at: AT, whole: true, kind: stat.isDirectory() ? ("folder" as const) : ("file" as const), size: stat.size, changed: "" };
  };
  ports = {
    workspaces: {
      status: () => Effect.succeed({ owned: true, record: { state: "active", epoch: 7 } } as never),
      history: (_name, file) => {
        const newest = found(file!);
        return Effect.succeed({
          saves: [{ id: "cd".repeat(32), at: AT - 1000, whole: true }, { id: SAVE, at: AT, whole: true }],
          newest,
          versions: newest?.kind === "file" ? [newest] : [],
          hasOlder: false,
        });
      },
      bring: ({ file, save, before, directory }) =>
        Effect.suspend(() => {
          brought.push({ file, save, ...(before === undefined ? {} : { before }) });
          if (typeof file !== "string") {
            fs.mkdirSync(path.join(directory, "state"));
            execFileSync("cp", ["-a", "--parents", "-t", path.join(directory, "state"), "--", ...file.map((one) => path.relative(saved, inSave(one)))], { cwd: saved });
            return Effect.succeed({ id: SAVE, at: AT, whole: true, kind: "folder" as const, size: 0, changed: "" });
          }
          const one = found(file);
          if (one === undefined) return Effect.fail(refuse(`No save has ${file}.`));
          execFileSync("cp", ["-a", inSave(file), directory]);
          return Effect.succeed(one);
        }),
      names: ({ target, before }) =>
        Effect.sync(() => {
          looked.push(before);
          const all = (folder: string): object[] =>
            fs.readdirSync(path.join(saved, folder), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((one) => {
              const file = path.join(folder, one.name);
              const { size } = fs.lstatSync(path.join(saved, file));
              const type = one.isDirectory() ? "dir" : one.isFile() ? "file" : "symlink";
              return [{ path: `/state/${file}`, type, ...(type === "file" ? { size } : {}) }, ...(type === "dir" ? all(file) : [])];
            });
          const lines = [{ struct_type: "snapshot" }, { path: "/system/tmp/gone", type: "file", size: 1 }, { path: "/volumes/db", type: "dir" }, ...all("")];
          fs.writeFileSync(target, gzipSync(lines.map((one) => `${JSON.stringify(one)}\n`).join("")));
          return { id: SAVE, at: AT, whole: true };
        }),
      erase,
      busy: () => Effect.succeed(null),
      canRestartT3: () => Effect.succeed(true),
    },
    save: () => Effect.succeed({ until: AT, problem: null, save: SAVE }),
    restart: () => Effect.die("not asked for"),
    cancel: () => Effect.die("not asked for"),
    out: (name) => asks.folders(name).out,
  };
});

const run = async (command: "workspace-save" | "workspace-restore" | "workspace-restart" | "roamspace", args: string[], { cwd = state, serves = true, silentMs = 300_000, first = "", zone = "UTC" } = {}) => {
  const child = spawn(process.execPath, [path.join(bin, `${command}.mjs`), ...args], {
    cwd,
    env: { ...process.env, PATH: `${first}:${process.env.PATH}`, TZ: zone, AWAY_ASKS: path.join(root, "asks/demo"), T3CODE_THREAD_ID: "t1", SAVES_STATE: state, SAVES_SILENT_MS: String(silentMs), SAVES_ROOT: "0" },
  });
  let [out, errors] = ["", ""];
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (errors += chunk));
  let isOver = false;
  const over = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(((isOver = true), code))));
  while (!isOver && serves) {
    for (const { id, ask } of Effect.runSync(asks.take("demo", Date.now())))
      await Effect.runPromise(ask?.ask === "overview" ? asks.answer("demo", id, { state: "done", text: "demo: on my-server\n✓ All is well." }) : ask?.ask === "update" ? asks.answer("demo", id, { state: "refused", text: JSON.stringify([ask.restart, ask.thread]) }) : answerSaved(ports, "demo", id, ask!, (answer) => asks.answer("demo", id, answer)));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return { code: await over, out, errors };
};
const leftovers = () => fs.readdirSync(path.join(root, "asks/demo/out/restored"));

it("an agent asks for a restart, and hears that its turn has to end first", async () => {
  const asked: Array<unknown> = [];
  let canOnly = true;
  ports = { ...ports, workspaces: { ...ports.workspaces, canRestartT3: () => Effect.sync(() => canOnly) }, restart: (...of) => Effect.sync(() => (asked.push(of), of[2])) };
  const { code, out } = await run("workspace-restart", []);
  assert.strictEqual(code, 0);
  assert.match(out, /^T3 Code restarts as soon as no turn runs in this workspace, and your turn counts too\. So finish your work and end your turn/u);
  assert.include(out, "goes on after the restart with the next message");
  assert.include(out, "\nIt ends what agents started, also with & or nohup. Services, jobs of systemd-run, Docker, screens and /tmp go on.\n");
  assert.notInclude(out, "It does not only wait for your turn");
  // The user asks for all of it, or the container is of an older version.
  const all = await run("workspace-restart", ["--all"]);
  assert.match(all.out, /^This whole workspace restarts as soon as no turn and no job runs in it, .*\nIt ends all that runs, such as dev servers, and empties \/tmp\./u);
  canOnly = false;
  assert.strictEqual((await run("workspace-restart", [])).out, all.out);
  assert.deepStrictEqual(asked, [["demo", 7, true], ["demo", 7, false], ["demo", 7, false]]);
  for (const args of [["now"], ["--all", "--cancel"]]) assert.strictEqual((await run("workspace-restart", args)).code, 64);
  assert.lengthOf(asked, 3);
});

it("an agent hears what else a restart waits for, and can take it back", async () => {
  let how: Cancelled = "cancelled";
  const text = '1 thread waits for your answer ("Fix the login").';
  const left: Array<unknown> = [];
  ports = {
    ...ports,
    workspaces: { ...ports.workspaces, busy: (...of) => Effect.sync(() => (left.push(of), { text, brief: "" })) },
    restart: () => Effect.succeed(true),
    cancel: (...of) => Effect.sync(() => (left.push(of), how)),
  };
  const asked = await run("workspace-restart", []);
  assert.include(asked.out, `\nIt does not only wait for your turn. Tell the user what else it waits for: ${text}\nTo take it back before that: workspace-restart --cancel\n`);
  assert.deepInclude(await run("workspace-restart", ["--cancel"]), { code: 0, out: "✓ demo does not restart by itself anymore.\n" });
  // Its own turn is over by then.
  assert.deepStrictEqual(left, [["demo", { but: "t1", onlyT3: true }], ["demo", 7]]);
  how = "none";
  assert.deepInclude(await run("workspace-restart", ["--cancel"]), { code: 0, out: "No restart of demo waits.\n" });
  how = "begun";
  assert.deepInclude(await run("workspace-restart", ["--cancel"]), { code: 75, errors: "The restart of demo has begun, so nobody can take it back.\n" });
});

it("an agent can tell if all is well, and hears where all else of roamspace runs", async () => {
  for (const args of [["status"], ["list"]]) assert.deepInclude(await run("roamspace", args), { code: 0, out: "demo: on my-server\n✓ All is well.\n" });
  const refused = await run("roamspace", ["restart", "demo", "--wait"]);
  assert.deepInclude(refused, { code: 75, out: "", errors: "This runs on the user's machine itself, and not in a workspace. Type there: roamspace restart demo --wait\n" });
  const help = await run("roamspace", ["--help"]);
  assert.strictEqual(help.code, 0);
  // The service answers with how to ask the user, whose yes is in this thread.
  assert.deepInclude(await run("roamspace", ["update", "--all", "--restart"]), { code: 75, out: "", errors: '[true,"t1"]\n' });
  assert.strictEqual((await run("roamspace", ["update"])).code, 64);
  assert.match(help.out, /^Usage: roamspace status\n[^]*run on the user's machine itself, and not in a workspace\.\n$/u);
  assert.strictEqual((await run("roamspace", [])).code, 64);
});

it("a deleted folder comes back, also by a path from inside the project or through a link", async () => {
  put(saved, "workspaces/site/docs/a.md", "a");
  put(saved, "workspaces/site/docs/deep/b.md", "b");
  // As Go does it.
  for (const one of ["docs/deep", "docs"]) fs.chmodSync(path.join(saved, "workspaces/site", one), 0o555);
  fs.mkdirSync(path.join(state, "workspaces/site"), { recursive: true });
  fs.symlinkSync("workspaces/site", path.join(state, "link"));
  const { code, out } = await run("workspace-restore", ["docs"], { cwd: path.join(state, "workspaces/site") });
  assert.deepStrictEqual([code, out], [0, "Restored docs from the save of 2026-12-26 12:00:00 (abababab).\n"]);
  assert.deepStrictEqual([read("workspaces/site/docs/a.md"), read("workspaces/site/docs/deep/b.md")], ["a", "b"]);
  // The project folder is gone too.
  for (const one of ["docs", "docs/deep"]) fs.chmodSync(path.join(state, "workspaces/site", one), 0o755);
  fs.rmSync(path.join(state, "workspaces/site/docs"), { recursive: true });
  assert.strictEqual((await run("workspace-restore", [path.join(state, "link/docs/deep/b.md")])).code, 0);
  assert.strictEqual(read("workspaces/site/docs/deep/b.md"), "b");
  assert.deepStrictEqual(brought.map(({ file }) => file), ["/state/workspaces/site/docs", "/state/workspaces/site/docs/deep/b.md"]);
  // The copy that the service made is gone.
  assert.deepStrictEqual(leftovers(), []);
  for (const one of ["docs", "docs/deep"]) fs.chmodSync(path.join(saved, "workspaces/site", one), 0o755);
});

it("nothing that is there is ever replaced: the older one comes beside it", async () => {
  put(saved, "site/a", "old");
  put(state, "site/a", "new work");
  for (const [args, file] of [[["site/a"], "site/a.from-abababab"], [["--save=abababab", "site"], "site.from-abababab/a"]] as const) {
    const { code, out } = await run("workspace-restore", [...args]);
    assert.strictEqual(code, 0);
    assert.include(out, "is still there, so the one from the save of 2026-12-26 12:00:00 (abababab) is in ");
    assert.deepStrictEqual([read(file), read("site/a")], ["old", "new work"]);
  }
  assert.deepStrictEqual(brought, [{ file: "/state/site/a", save: undefined }, { file: "/state/site", save: "abababab" }]);
  const again = await run("workspace-restore", ["site"]);
  assert.strictEqual(again.code, 75);
  assert.include(again.errors, "site.from-abababab is there already");
  // A link that leads nowhere is there too, and comes back like all else.
  fs.symlinkSync("nowhere", path.join(saved, "link"));
  assert.deepInclude(await run("workspace-restore", ["link"]), { code: 0, errors: "" });
  assert.include((await run("workspace-restore", ["link"])).out, "is still there");
  // A file where the folder was.
  put(saved, "was/a", "a");
  put(state, "was", "a file now");
  const { code, errors } = await run("workspace-restore", ["was/a"]);
  assert.deepStrictEqual([code, errors.split("\n").length, read("was")], [75, 2, "a file now"]);
  assert.deepStrictEqual(leftovers(), []);
});

it("does not replace what another program makes meanwhile, and leaves nothing half done", async () => {
  put(saved, "site/file", "old");
  put(saved, "site/folder/a", "old");
  // A `cp` that is slow, so that something else is faster.
  const slow = path.join(root, "slow");
  fs.mkdirSync(slow);
  for (const [one, make] of [["site/file", "echo new > "], ["site/folder", "mkdir "]] as const) {
    const target = path.join(state, one);
    fs.writeFileSync(path.join(slow, "cp"), `#!/bin/sh\nPATH=/usr/bin:/bin\ncp "$@" && ${make}'${target}'\n`, { mode: 0o755 });
    const { code } = await run("workspace-restore", [one], { first: slow });
    assert.strictEqual(code, 75, one);
  }
  assert.strictEqual(read("site/file"), "new\n");
  assert.deepStrictEqual(fs.readdirSync(path.join(state, "site/folder")), []);
  assert.deepStrictEqual(fs.readdirSync(path.join(state, "site")).sort(), ["file", "folder"]);
});

it("finds what is gone, and puts back only that", async () => {
  for (const file of ["site/docs/a.md", "site/docs/deep/b.md", "site/kept", "site/odd *[x] -> $y", "notes", "shop/.git/refs/old", "shop/data.db", "shop/data.db-wal", "lost/data.db", "lost/data.db-wal"]) put(saved, file, "old");
  put(state, "site/kept", "new work");
  put(state, "shop/.git/HEAD", "new");
  put(state, "shop/data.db", "new");
  fs.symlinkSync("nowhere", path.join(saved, "site/link"));
  const { code, out } = await run("workspace-restore", ["--missing"]);
  const list = `Gone since the save of 2026-12-26 12:00:00 (abababab):
  /state/lost/  2 files, 6 bytes
  /state/notes  1 file, 3 bytes
  /state/site/docs/  2 files, 6 bytes
  /state/site/link  1 file, 0 bytes
  /state/site/odd *[x] -> $y  1 file, 3 bytes
Together 7 files, 18 bytes.
`;
  assert.deepStrictEqual([code, out.replace(/^Look.*\n/mu, "")], [0, list]);
  assert.include(out, "workspace-restore --missing --apply --save abababab\n");
  assert.deepStrictEqual(brought, []);
  // Only a part, also from inside it.
  const part = await run("workspace-restore", ["--missing", "--apply", "docs/deep"], { cwd: path.join(state, "site") });
  assert.include(part.out, "Gone from docs/deep since the save of 2026-12-26 12:00:00 (abababab):\n  /state/site/docs/deep/  1 file, 3 bytes\n");
  assert.deepStrictEqual(fs.readdirSync(path.join(state, "site")).sort(), ["docs", "kept"]);
  const all = await run("workspace-restore", ["--missing", "--apply", "--save", "abababab"]);
  assert.deepStrictEqual([all.code, all.errors], [0, ""]);
  assert.deepStrictEqual(["site/docs/a.md", "site/odd *[x] -> $y", "notes", "lost/data.db-wal", "site/kept", "shop/data.db"].map(read), ["old", "old", "old", "old", "new work", "new"]);
  assert.strictEqual(fs.readlinkSync(path.join(state, "site/link")), "nowhere");
  // What Git and SQLite tidied up would do harm beside their newer files.
  assert.deepStrictEqual([fs.readdirSync(path.join(state, "shop")).sort(), fs.readdirSync(path.join(state, "shop/.git"))], [[".git", "data.db"], ["HEAD"]]);
  assert.match((await run("workspace-restore", ["--missing", "--before", "2026-12-27 15:00"])).out, /^All that the save of .* has is still here\./u);
  assert.deepStrictEqual(looked, [undefined, undefined, undefined, Date.parse("2026-12-27T15:00:00Z")]);
  // Not "still here" about a folder that the save does not have, such as with a typing mistake.
  const wrong = await run("workspace-restore", ["--missing", "sit"]);
  assert.deepStrictEqual([wrong.code, wrong.out], [75, ""]);
  assert.match(wrong.errors, /^That save has no \/state\/sit\. Is that where it was\?/u);
  assert.deepStrictEqual(leftovers(), []);
});

it("puts thousands of single files back with few questions", async () => {
  const names = Array.from({ length: 2600 }, (_, i) => `many/${"long".repeat(50)}-${i}`);
  put(state, "many/kept", "kept");
  for (const name of names) put(saved, name, "x");
  const { code, out, errors } = await run("workspace-restore", ["--missing", "--apply", "many"]);
  assert.deepStrictEqual([code, errors], [0, ""]);
  assert.include(out, "Together 2,600 files, 2.6 kB.\nAll of it is back.");
  assert.lengthOf(brought, 2);
  assert.lengthOf(fs.readdirSync(path.join(state, "many")), 2601);
}, 300_000);

it("lists the versions of a file and the saves of a folder", async () => {
  put(saved, "site/a", "old");
  assert.include((await run("workspace-restore", ["--list", "site/a"])).out, "  abababab  saved 2026-12-26 12:00:00  3 bytes\n");
  const { out } = await run("workspace-restore", ["--list", "site"]);
  assert.include(out, "  abababab  saved 2026-12-26 12:00:00\n  cdcdcdcd  saved 2026-12-26 11:59:59\n");
});

it("takes the newest save before a time, in the time zone of the workspace", async () => {
  put(saved, "site/a", "old");
  const { code, out } = await run("workspace-restore", ["--before", "2026-12-27 15:00", "site/a"], { zone: "America/New_York" });
  assert.deepStrictEqual([code, out], [0, "Restored site/a from the save of 2026-12-26 07:00:00 (abababab).\n"]);
  assert.strictEqual(brought[0]!.before, Date.parse("2026-12-27T20:00:00Z"));
  const now = Date.now();
  await run("workspace-restore", ["--before", "yesterday", "site/a"]);
  assert.closeTo(brought[1]!.before!, now - 24 * 3_600_000, 60_000);
  assert.deepInclude(await run("workspace-restore", ["--before", "some day", "site/a"]), { code: 75, errors: 'some day is not a time. Use one such as "2026-12-20 15:00", yesterday or "3 hours ago".\n' });
  for (const other of [["--list"], ["--save", "abababab"]]) assert.strictEqual((await run("workspace-restore", ["--before", "yesterday", ...other, "site/a"])).code, 64);
  assert.lengthOf(brought, 2);
});

it("refuses what no save has", async () => {
  for (const [file, why] of [
    ["/run/x", "is in no save"],
    ["/etc/nothing", "No save has /etc/nothing"],
    [".", "Name a file or folder"],
    ["nothing", "No save has /state/nothing"],
  ] as const)
    for (const args of [[file], ["--list", file]]) {
      const { code, errors } = await run("workspace-restore", args);
      assert.strictEqual(code, 75, args.join(" "));
      assert.include(errors, why, args.join(" "));
    }
  assert.deepStrictEqual(leftovers(), []);
});

it("saves at once, and says what went wrong", async () => {
  const { code, out } = await run("workspace-save", []);
  assert.deepStrictEqual([code, out], [0, "Saved, with all work until 2026-12-26 12:00:00. This is save abababab.\n"]);
  ports = { ...ports, save: () => Effect.succeed({ until: 0, problem: "The bucket cannot be reached." }) };
  assert.deepInclude(await run("workspace-save", []), { code: 75, errors: "Not saved. The bucket cannot be reached.\n" });
  ports = { ...ports, workspaces: { ...ports.workspaces, status: () => Effect.die("a mistake") } };
  assert.include((await run("workspace-save", [])).errors, "The owner's log says why");
  const silent = await run("workspace-save", [], { serves: false, silentMs: 1500 });
  assert.strictEqual(silent.code, 75);
  assert.include(silent.errors, "does not answer. Nothing happened.");
  fs.rmSync(path.join(root, "asks/demo"), { recursive: true });
  assert.include((await run("workspace-save", [], { serves: false, silentMs: 1500 })).errors, "restart it once");
  for (const args of [["demo"], ["--now"]]) assert.strictEqual((await run("workspace-save", args)).code, 64);
  for (const args of [[], ["a", "b"], ["--save"], ["--to", "b", "a"], ["--apply", "a"], ["--missing", "--list", "a"]]) assert.strictEqual((await run("workspace-restore", args)).code, 64);
});

it("a save with a note says how to go back to it, or that the service is too old for that", async () => {
  const asked: Array<string | undefined> = [];
  const note = "before the upgrade, to Postgres 19";
  ports = { ...ports, save: (_name, given) => Effect.sync(() => (asked.push(given), { until: AT, problem: null, save: SAVE, ...(given === undefined ? {} : { note: given }) })) };
  assert.deepStrictEqual((await run("workspace-save", ["--note", note])).out.split("\n"), [
    `Saved, with all work until 2026-12-26 12:00:00. This is save abababab, "${note}".`,
    `If it goes wrong, the user can take the whole workspace back to it, on the machine: roamspace start ${os.hostname()} --save abababab`,
    "",
  ]);
  assert.deepStrictEqual(asked, [note]);
  for (const wrong of ["", "  ", "two\nlines", "x".repeat(201), "\u202eback"]) {
    const { code, errors } = await run("workspace-save", ["--note", wrong]);
    assert.deepStrictEqual([code, errors], [75, "A note is one line of at most 200 characters. Nothing was saved.\n"], wrong);
  }
  assert.lengthOf(asked, 1);
  // It has its own check, because a workspace can write anything.
  fs.writeFileSync(path.join(root, "asks/demo/in/00000000-0000-4000-8000-000000000001.json"), JSON.stringify({ at: Date.now(), ask: "save", note: "two\nlines" }));
  assert.deepStrictEqual(Effect.runSync(asks.take("demo", Date.now())).map(({ ask }) => ask), [null]);
  // A service from before this does not know what a note is.
  ports = { ...ports, save: () => Effect.succeed({ until: AT, problem: null, save: SAVE }) };
  const old = (await run("workspace-save", ["--note", note])).out;
  assert.include(old, "This is save abababab.\nThe save has no note:");
  assert.notInclude(old, "roamspace start");

  // The list shows them too.
  fs.mkdirSync(path.join(saved, "docs"));
  const { history } = ports.workspaces;
  ports = { ...ports, workspaces: { ...ports.workspaces, history: (...args) => Effect.map(history(...args), (found) => ({ ...found, saves: found.saves.map((one) => (one.id === SAVE ? { ...one, note } : one)) })) } };
  assert.include((await run("workspace-restore", ["--list", "docs"])).out, `  abababab  saved 2026-12-26 12:00:00  ${note}\n`);
});

it("files that nobody fetched do not stay", async () => {
  const folder = path.join(root, "asks/demo/out/restored");
  for (const one of ["one/deep", "two.part"]) fs.mkdirSync(path.join(folder, one), { recursive: true });
  fs.chmodSync(path.join(folder, "one"), 0o500);
  const after = async (hours: number) => {
    for (const old of await Effect.runPromise(asks.left("demo", Date.now() + hours * 3_600_000))) await Effect.runPromise(erase(old));
    return fs.readdirSync(folder);
  };
  assert.deepStrictEqual([await after(0.9), await after(1.1)], [["one", "two.part"], []]);
});

it("a path can be anywhere but where nothing stays, and is in one line", () => {
  assert.deepStrictEqual(placeOf("workspaces/../t3/x"), { file: "/state/t3/x" });
  for (const file of ["/state/cache", "/etc/hosts", "/var/lib/postgresql", "/tmpfiles", "/stately"]) assert.deepStrictEqual(placeOf(file), { file });
  assert.deepStrictEqual(placeOf("../srv/a"), { file: "/srv/a" });
  for (const text of ["", "/", "/state", "/tmp", "/tmp/a", "/state/../run/x", "/dev/null", "/proc/1", "a\nb", "\ufffd"]) assert.property(placeOf(text), "problem", text);
});

it("keeps every save of the last days, then the last of each day, then of each month", () => {
  const hour = 3_600_000;
  const newest = Date.parse("2026-12-26T18:00:00Z");
  // Every six hours, for more than a year.
  const saves = Array.from({ length: 1700 }, (_, i) => ({ id: String(i), at: newest - (1699 - i) * 6 * hour, whole: i % 2 === 0 }));
  const left = (keep: Parameters<typeof surplusOf>[1], from = saves, now = newest) => {
    const gone = new Set(surplusOf(from, keep, now));
    return from.filter((one) => !gone.has(one));
  };
  const kept = left({ days: 2, daily: 30, monthly: 12 }).map(({ at }) => new Date(at).toISOString().slice(0, 13));
  assert.lengthOf(kept.filter((at) => at >= "2026-12-24T18"), 9);
  assert.deepStrictEqual(kept.filter((at) => at < "2026-12-24T18" && at >= "2026-12-22"), ["2026-12-22T18", "2026-12-23T18", "2026-12-24T12"], "the last of each day, and the last one from before the two days");
  assert.deepStrictEqual(kept.slice(0, 3), ["2025-12-31T18", "2026-01-31T18", "2026-02-28T18"]);
  assert.strictEqual(left({ days: 1, daily: 0, monthly: 0 }).at(-1)!.at, newest);
  // One with a date in the future does not make the others old, and after a long rest the newest one stays.
  assert.strictEqual(left({ days: 2, daily: 30, monthly: 12 }, [...saves, { id: "later", at: newest + 40 * 24 * hour, whole: true }]).length, kept.length + 1);
  assert.deepStrictEqual(left({ days: 1, daily: 0, monthly: 0 }, saves, newest + 9000 * hour).map(({ id }) => id), ["1699"]);
  // After ten days of rest, someone starts it, and an agent deletes something. The save from before that has to stay.
  const rested = [...saves.slice(-40).map((one) => ({ ...one, at: one.at - 240 * hour })), { id: "mistake", at: newest, whole: true }];
  assert.deepStrictEqual(left({ days: 7, daily: 0, monthly: 0 }, rested).map(({ id }) => id), ["1699", "mistake"]);
  // Doing it every day leaves the same as doing it once.
  let daily = saves.slice(0, 1000);
  for (let i = 1000; i <= saves.length; i += 4) daily = left({ days: 2, daily: 30, monthly: 12 }, [...daily, ...saves.slice(i, i + 4)], saves[Math.min(i + 3, saves.length - 1)]!.at);
  assert.deepStrictEqual(daily.map(({ id }) => id), left({ days: 2, daily: 30, monthly: 12 }).map(({ id }) => id));
  assert.deepStrictEqual(surplusOf([], { days: 1, daily: 0, monthly: 0 }, newest), []);

  // One with a note stays as long as the oldest of the others.
  const noted = saves.map((one, i) => (i % 100 === 1 ? { ...one, note: "a note" } : one));
  const days = (keep: Parameters<typeof surplusOf>[1]) => left(keep, noted).flatMap((one) => ("note" in one ? [(newest - one.at) / 24 / hour] : []));
  const all = noted.flatMap((one) => ("note" in one ? [(newest - one.at) / 24 / hour] : []));
  assert.deepStrictEqual(days({ days: 2, daily: 30, monthly: 12 }), all.filter((age) => age <= 372));
  assert.deepStrictEqual(days({ days: 2, daily: 90, monthly: 0 }), all.filter((age) => age <= 90));
  assert.deepStrictEqual(days({ days: 120, daily: 0, monthly: 0 }), all.filter((age) => age <= 120));

  // The list always has the last ones with a note, each once and in order.
  const listed = someOf(saves.map((one, i) => (i % 50 === 1 ? { ...one, note: "a note" } : one)));
  assert.lengthOf(listed.filter((one) => one.note !== undefined), 20);
  assert.includeMembers(listed.map(({ id }) => id), someOf(saves).map(({ id }) => id));
  assert.deepStrictEqual(listed.map(({ at }) => at), [...new Set(listed.map(({ at }) => at))].sort((a, b) => b - a));

  const some = someOf(saves);
  assert.lengthOf(some, 20);
  assert.deepStrictEqual(some.slice(0, 8), saves.toReversed().slice(0, 8));
  assert.isAbove(newest - some.at(-1)!.at, 100 * 24 * hour);
});
