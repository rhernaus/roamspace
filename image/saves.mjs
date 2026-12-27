#!/usr/local/bin/node
// `workspace-save` and `workspace-restore`: an agent makes a save, or gets a file or folder back from one.
//
// Only the service on the owner's machine can read and make saves. It puts what this asks for in a folder that the
// workspace can only read, and this copies it from there. So nothing in a workspace decides where the service writes.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

const ASKS = process.env.AWAY_ASKS ?? "/run/away";
const STATE = process.env.SAVES_STATE ?? "/state";
/** The service says every ten seconds that it is still busy. */
const SILENT_MS = Number(process.env.SAVES_SILENT_MS ?? 45_000);
const TELL_MS = 60_000;
const NOT_DONE = 75;
const isSave = path.basename(process.argv[1]).startsWith("workspace-save");
const USAGE = isSave
  ? `Usage: workspace-save

Saves this whole workspace now, and waits until that is done. Use it before something that could go wrong and that Git
does not cover, such as a change to a database. It is also saved by itself: when all agents are done, and about every
five minutes. The save has every file, wherever it is, except in /tmp.

To get something back from a save: workspace-restore --help`
  : `Usage: workspace-restore <path>
       workspace-restore --list <path>
       workspace-restore --save <id> <path>
       workspace-restore --before <time> <path>

Gets a file or folder back from the last save that has it. It never replaces anything: if it is still there, the one of
the save comes beside it, as <path>.from-<id>. Then compare them, such as with diff -r, and take what you need.
It can be any file, wherever it is. Only what is in /tmp is in no save.

  --list         show the versions of a file, or the saves that can have a folder, with their IDs
  --save <id>    from this save, such as one from before something in a folder was deleted
  --before <time>  from the newest save before this time that has it, such as "2026-12-20 15:00", yesterday or "3 hours ago"

It is saved about every five minutes. For a save right now: workspace-save`;

class Failure extends Error {}
/** Also for a link that leads nowhere. */
const isAt = (file) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const say = (text) => process.stderr.write(`${text}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const time = (ms) => {
  const at = new Date(ms);
  const two = (n) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
};

/** Waits as long as the service works on it. */
const ask = async (question, slow) => {
  const id = randomUUID();
  const file = path.join(ASKS, "in", `${id}.json`);
  try {
    fs.writeFileSync(`${file}.new`, JSON.stringify({ at: Date.now(), ...question }));
    fs.renameSync(`${file}.new`, file);
  } catch (error) {
    throw new Failure(
      error.code === "ENOENT"
        ? "This workspace cannot ask for that yet. The user has to restart it once, on the machine: `roamspace restart`."
        : `This cannot ask the service from here (${error.code}). A thread without full access cannot.`,
    );
  }
  let [heard, last, told] = [Date.now(), "", false];
  const start = Date.now();
  for (; ; await sleep(200)) {
    let text = "";
    let changed = 0;
    try {
      const answer = path.join(ASKS, "out", `${id}.json`);
      changed = fs.statSync(answer).mtimeMs;
      text = fs.readFileSync(answer, "utf8");
    } catch {}
    if (`${changed}` !== last) [heard, last] = [Date.now(), `${changed}`];
    const answer = text === "" ? undefined : JSON.parse(text);
    if (answer !== undefined && answer.state !== "working") {
      if (answer.state !== "done") throw new Failure(answer.text ?? "That did not work.");
      return { ...answer, id };
    }
    if (Date.now() - heard > SILENT_MS) {
      const waiting = fs.existsSync(file);
      fs.rmSync(file, { force: true });
      throw new Failure(`The service on the user's machine does not answer.${waiting ? " Nothing happened." : ""} Try again in a minute. If that does not help, the user can look on the machine: \`roamspace doctor\`.`);
    }
    if (!told && Date.now() - start > TELL_MS) say(slow);
    told ||= Date.now() - start > TELL_MS;
  }
};

/** Where it really is, also behind a link such as a project's folder, as far as that still exists. */
const realPath = (given) => {
  const full = path.resolve(given);
  for (let [there, rest] = [path.dirname(full), [path.basename(full)]]; ; ) {
    try {
      return path.join(fs.realpathSync(there), ...rest);
    } catch {
      rest = [path.basename(there), ...rest];
      there = path.dirname(there);
    }
  }
};

const save = async (args) => {
  if (args.length > 0) throw new Failure(USAGE);
  const { saved, text } = await ask({ ask: "save" }, "Still saving. It goes on, also if you stop waiting.");
  console.log(`Saved, with all work until ${time(saved.until)}.${saved.save === undefined ? "" : ` This is save ${saved.save}.`}${text === undefined ? "" : ` ${text}`}`);
};

const list = async (question, file) => {
  const { history } = await ask({ ask: "saves", ...question }, "Still looking.");
  const { kind, versions, saves, more } = history;
  if (versions.length > 0) {
    console.log(`Versions of ${file}, the newest first:`);
    for (const { id, at, size } of versions) console.log(`  ${id}  saved ${time(at)}  ${size} bytes`);
  } else {
    console.log(`The newest save with this ${kind === "folder" ? "folder" : "item"} is the first one. Some that are older:`);
    for (const { id, at } of saves) console.log(`  ${id}  saved ${time(at)}`);
  }
  if (more) console.log("  There are older ones too.");
  console.log(`Get one with: workspace-restore --save <id> ${file}`);
};

/** Which save the options mean, for a question to the service. Empty for the newest one. */
const chosen = ({ save, before }) => {
  if (save !== undefined && before !== undefined) throw new Failure(USAGE);
  if (save !== undefined && !/^[0-9a-f]{8,64}$/u.test(save))
    throw new Failure(`${save} is not the ID of a save. See them with: workspace-restore --list <path>`);
  if (before === undefined) return save === undefined ? {} : { save };
  // It knows many ways to say a time, and the time zone. src/cli.ts does the same.
  const { status, stdout } = spawnSync("date", [`--date=${before}`, "+%s"], { encoding: "utf8" });
  if (status !== 0) throw new Failure(`${before} is not a time. Use one such as "2026-12-20 15:00", yesterday or "3 hours ago".`);
  return { before: Number(stdout) * 1000 };
};

const restore = async (args) => {
  let given;
  try {
    given = parseArgs({ args, allowPositionals: true, options: { list: { type: "boolean" }, save: { type: "string" }, before: { type: "string" } } });
  } catch {
    throw new Failure(USAGE);
  }
  const { values, positionals } = given;
  const [file] = positionals;
  if (positionals.length !== 1 || file === "" || (values.list && values.before !== undefined)) throw new Failure(USAGE);
  const which = chosen(values);
  const real = realPath(file);
  const question = { path: `${real}/`.startsWith(`${STATE}/`) ? `/state${real.slice(STATE.length)}` : real };
  if (values.list) return list(question, file);
  const { restored, id } = await ask({ ask: "restore", ...question, ...which }, "Still restoring.");
  try {
    const isThere = isAt(real);
    const target = isThere ? `${real}.from-${restored.save}` : real;
    const parent = path.dirname(target);
    const first = fs.mkdirSync(parent, { recursive: true });
    if (first !== undefined) {
      // This runs as root, and whoever has the folder above should have these too.
      const { uid, gid } = fs.statSync(path.dirname(first));
      for (let made = parent; made.length >= first.length; made = path.dirname(made)) fs.chownSync(made, uid, gid);
    }
    const part = `${target}.part-${randomUUID()}`;
    // It gets its name when it is whole, and never in place of something that came meanwhile.
    const { status, stderr } = spawnSync(
      "sh",
      ["-c", 'cp -aT --reflink=auto -- "$1" "$2" && mv -nT -- "$2" "$3"', "sh", path.join(ASKS, "out/restored", restored.id, restored.name), part, target],
      { encoding: "utf8" },
    );
    const isLeft = isAt(part);
    if (isLeft) spawnSync("sh", ["-c", 'chmod -R u+rwX "$1"; rm -rf "$1"', "sh", part]);
    if (status !== 0) throw new Failure(`It could not be copied. ${stderr.trim().slice(-500)}`);
    if (isLeft) throw new Failure(`${target} is there already.`);
    const from = `the save of ${time(restored.at)} (${restored.save})`;
    console.log(isThere ? `${file} is still there, so the one from ${from} is in ${target}` : `Restored ${file} from ${from}.`);
  } finally {
    // It takes room on the disk. Without this, the service deletes it later.
    await ask({ ask: "restored", id }, "").catch(() => {});
  }
};

// The files of a system belong to root and to other users.
const root = ["-n", "SAVES_ROOT=1", process.execPath, ...process.argv.slice(1)];
if (!isSave && process.getuid() !== 0 && process.env.SAVES_ROOT === undefined && spawnSync("sudo", ["-n", "true"]).status === 0)
  process.exit(spawnSync("sudo", root, { stdio: "inherit" }).status ?? NOT_DONE);

try {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) console.log(USAGE);
  else await (isSave ? save : restore)(args);
} catch (error) {
  // Such as a folder in the path that is a file now.
  if (!(error instanceof Failure) && error.code === undefined) throw error;
  say(error.message);
  process.exitCode = error.message === USAGE ? 64 : NOT_DONE;
}
