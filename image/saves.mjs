#!/opt/roamspace/lib/node
// `workspace-save`, `workspace-restore` and `workspace-restart`: an agent makes a save, gets a file or folder back from one, or
// restarts its workspace. `workspace-sign-in` and `workspace-secret`, to use what the user saved. And `roamspace`, for if the user asks whether all is well, or wants the newest version.
//
// Only the service on the owner's machine can read and make saves. It puts what this asks for in a folder that the
// workspace can only read, and this copies it from there. So nothing in a workspace decides where the service writes.
//
// It has a Node of its own, which nobody here can delete: the one in /usr/local can be what has to come back.
import { spawn, spawnSync } from "node:child_process";
import { createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { createGunzip } from "node:zlib";

const ASKS = process.env.AWAY_ASKS ?? "/run/away";
const STATE = process.env.SAVES_STATE ?? "/state";
/** The service says every ten seconds that it is still busy. */
const SILENT_MS = Number(process.env.SAVES_SILENT_MS ?? 45_000);
const TELL_MS = 60_000;
const NOT_DONE = 75;
const called = path.basename(process.argv[1]);
const [isSave, isRestart, isSignIn, isSecret, isRoamspace] = ["workspace-save", "workspace-restart", "workspace-sign-in", "workspace-secret", "roamspace"].map((name) => called.startsWith(name));
const USAGE = isRoamspace
  ? `Usage: roamspace status
       roamspace update --all [--restart]

status   shows if all is well with roamspace: all workspaces of the user, on all their machines, with the last save and any
         problem. \`roamspace list\` does the same
update   gives all machines of the user the newest roamspace, and with --restart also restarts the workspaces that need it, each once
         no agent in it is busy. It needs their yes in this chat, and says how to ask for that

All other commands of roamspace run on the user's machine itself, and not in a workspace.`
  : isSignIn
  ? `Usage: workspace-sign-in [<name>]
       workspace-sign-in --list
       workspace-sign-in --save <name> --site <website> --user <file> --password <file> [--code <file>] [--account <text>] [--ask]
       workspace-sign-in --change <name> [--user <file>] [--password <file>] [--code <file>]
       workspace-sign-in --passkey <name> [--site <website>] [--ask]
       workspace-sign-in --no-passkey [<name>]

Fills in a login that the user saved, on the page that is in front in the browser on your screen, and sends it. You do not see the
password, and nobody can read it back. Run it again if the next page asks for more, such as a code. With a name, it takes that login.

  --list            the logins for this workspace
  --save <name>     saves one for the next time. Ask the user for it on one card, and never in the chat: \`request_secret\` with
                    \`delivery: "file"\`, a label that names the website, and three fields: user (User name or email address, with
                    \`secret: false\`), password (Password), and code (Secret for codes, with \`optional: true\`: the text beside the QR code
                    of an app for codes, and not a code of six digits). Give the files of that card to this. It deletes them once
                    the login is saved
  --site <website>  where it is filled in, and nowhere else, such as github.com. Sites below it are fine too
  --account <text>  for a site with a third field, such as the account ID or alias of AWS
  --ask             the user approves each sign-in, on a card. Use it if they want that
  --change <name>   saves another password, user name or secret for codes, from a card like that
  --passkey <name>  lets a website make a passkey for this login. The user approves that on a card, and this says how. Then press the button
                    to add a passkey in the settings of the account. From then on, most websites need no password or code. Some want it
                    after the password, such as AWS: then first use --no-passkey. For a login that is not there yet, name the website
                    too. Suggest this if the website has passkeys: nobody can take one from here
  --no-passkey      fills in the password, if a page has no button for a passkey or wants the password first

The user can let other workspaces use a login, and remove it, on a machine: \`roamspace secret\`. Keys for commands: \`workspace-secret --help\``
  : isSecret
  ? `Usage: workspace-secret <name>[,<name>] -- <command>
       workspace-secret --list
       workspace-secret --save <name> --env <variable> --value <file> [--file]
       workspace-secret --change <name> --value <file>

Gives one command a key, token or file that the user saved, in the variable that it is saved with. It is then in no file of the project, no
save and not in the chat: what the command prints goes through a filter that hides it. So never print it another way, or write it down,
and do not put it in an argument, which other programs can see.

  workspace-secret stripe -- stripe customers list
  workspace-secret github -- git push
  workspace-secret github -- bash -c 'curl -H @- https://api.github.com/user <<< "Authorization: Bearer $GH_TOKEN"'
  workspace-secret stripe -- away --env STRIPE_API_KEY pnpm test

  --list            what there is for this workspace, also logins for websites
  --save <name>     saves one for the next time. Ask the user for it with \`request_secret\` and \`delivery: "file"\`, and never in the chat.
                    Give the file of that card to this. It deletes it once the secret is saved
  --env <variable>  what the command wants it in, such as STRIPE_API_KEY
  --file            the variable gets the path of a file with it, such as for GOOGLE_APPLICATION_CREDENTIALS. That file is gone after the command
  --change <name>   saves another value

The user can let other workspaces use one, and remove it, on a machine: \`roamspace secret\``
  : isRestart
  ? `Usage: workspace-restart [--all | --cancel]

Restarts T3 Code once no turn runs in this workspace anymore. That goes for your turn too, so this only asks for it, and you go on until
you are done. Use it for what T3 Code only reads at its start. It is away for some seconds, and ends what agents started, also with & or
nohup. All else goes on: services, jobs of systemd-run, Docker, screens and /tmp.

  --all          restarts the whole workspace, also once no job of systemd-run runs. That ends all that runs, and empties /tmp.
                 Services that you enabled start again. Use it for /state/startup.sh, or if the user has to restart it for an update
  --cancel       takes back a restart that waits, whoever asked for it. What it waits for: roamspace status`
  : isSave
  ? `Usage: workspace-save [--note <text>]

Saves this whole workspace now, and waits until that is done. Use it before something that could go wrong and that Git
does not cover, such as a change to a database. It is also saved by itself: when all agents are done, about every five
minutes while they work, and every half hour while they do not. The save has every file, wherever it is, except in /tmp.

  --note <text>  what this save is, such as "before the upgrade to Postgres 19". It is then easy to find, and stays for as long as
                 the oldest saves that the user keeps. The user can take the whole workspace back to it

To get something back from a save: workspace-restore --help`
  : `Usage: workspace-restore <path>
       workspace-restore --list <path>
       workspace-restore --save <id> <path>
       workspace-restore --before <time> <path>
       workspace-restore --missing [--apply] [--save <id> | --before <time>] [<path>]

Gets a file or folder back from the last save that has it. It never replaces anything: if it is still there, the one of
the save comes beside it, as <path>.from-<id>. Then compare them, such as with diff -r, and take what you need.
It can be any file, wherever it is. Only what is in /tmp is in no save.

  --list         show the versions of a file, or the saves that can have a folder, with their IDs
  --save <id>    from this save, such as one from before something in a folder was deleted
  --before <time>  from the newest save before this time that has it, such as "2026-12-20 15:00", yesterday or "3 hours ago"
  --missing      after something was deleted by accident, and you do not know what: lists all that the last save has and this
                 workspace has not. Without a path, that is everywhere. There can be a save from after the accident already:
                 with --before, name a time before it. The list does not have what Git tidied up in a .git that is still
                 there, unless you name that folder
  --apply        with --missing: puts all of that back, and nothing else. Look at the list first, and name a path if you
                 only want a part. What is there stays as it is

It is saved about every five minutes while agents work, and else every half hour. For a save right now: workspace-save`;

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

/** Asks for something from a save, and uses the copy that the service makes. */
const handedOver = async (question, slow, use) => {
  const { restored, id } = await ask(question, slow);
  try {
    return await use(path.join(ASKS, "out/restored", restored.id, restored.name), restored);
  } finally {
    // It takes room on the disk. Without this, the service deletes it later.
    await ask({ ask: "restored", id }, "").catch(() => {});
  }
};

const putAt = (copy, target) => {
  const parent = path.dirname(target);
  const first = fs.mkdirSync(parent, { recursive: true });
  if (first !== undefined) {
    // This runs as root, and whoever has the folder above should have these too.
    const { uid, gid } = fs.statSync(path.dirname(first));
    for (let made = parent; made.length >= first.length; made = path.dirname(made)) fs.chownSync(made, uid, gid);
  }
  const part = `${target}.part-${randomUUID()}`;
  // It gets its name when it is whole, and never in place of something that came meanwhile.
  const { status, stderr } = spawnSync("sh", ["-c", 'cp -aT --reflink=auto -- "$1" "$2" && mv -nT -- "$2" "$3"', "sh", copy, part, target], { encoding: "utf8" });
  const isLeft = isAt(part);
  if (isLeft) spawnSync("sh", ["-c", 'chmod -R u+rwX "$1"; rm -rf "$1"', "sh", part]);
  if (status !== 0) throw new Failure(`It could not be copied. ${stderr.trim().slice(-500)}`);
  if (isLeft) throw new Failure(`${target} is there already.`);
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

/** One line, without signs that hide something on a screen. src/asks.ts has the same. */
const NOTE = /^(?=.*\S)[^\p{C}\p{Zl}\p{Zp}]{1,200}$/u;
const noted = ({ note }) => (note === undefined ? "" : `  ${note}`);
const save = async (args) => {
  let given;
  try {
    given = parseArgs({ args, options: { note: { type: "string" } } }).values.note;
  } catch {
    throw new Failure(USAGE);
  }
  if (given !== undefined && !NOTE.test(given)) throw new Failure("A note is one line of at most 200 characters. Nothing was saved.");
  const { saved, text } = await ask({ ask: "save", ...(given === undefined ? {} : { note: given }) }, "Still saving. It goes on, also if you stop waiting.");
  const called = saved.note === undefined ? "" : `, "${saved.note}"`;
  console.log(`Saved, with all work until ${time(saved.until)}.${saved.save === undefined ? "" : ` This is save ${saved.save}${called}.`}${text === undefined ? "" : ` ${text}`}`);
  if (given === undefined) return;
  if (saved.note === undefined) console.log("The save has no note: roamspace on the user's machine is older than this. The user can update it.");
  else console.log(`If it goes wrong, the user can take the whole workspace back to it, on the machine: roamspace start ${os.hostname()} --save ${saved.save}`);
};

const restart = async (args) => {
  const [option] = args;
  if (args.length > 1 || ![undefined, "--all", "--cancel"].includes(option)) throw new Failure(USAGE);
  if (option === "--cancel") return console.log((await ask({ ask: "cancel-restart" }, "Still asking.")).text);
  const thread = process.env.T3CODE_THREAD_ID;
  const { text, whole } = await ask({ ask: "restart", all: option === "--all", ...(thread && { thread }) }, "Still asking.");
  console.log(`${whole ? "This whole workspace restarts as soon as no turn and no job runs in it" : "T3 Code restarts as soon as no turn runs in this workspace"}, and your turn counts too. So finish your work and end your turn: do not wait for it. Your thread stays, and goes on after the restart with the next message of the user.`);
  console.log(whole ? "It ends all that runs, such as dev servers, and empties /tmp. Services that you enabled start again." : "It ends what agents started, also with & or nohup. Services, jobs of systemd-run, Docker, screens and /tmp go on.");
  if (text !== undefined) console.log(`It does not only wait for your turn. Tell the user what else it waits for: ${text}`);
  console.log("To take it back before that: workspace-restart --cancel");
};

/** What the user typed on a card is in files, so that it is in no command and no chat. */
const signIn = async (args) => {
  const [text, is] = [{ type: "string" }, { type: "boolean" }];
  let given;
  try {
    given = parseArgs({ args, allowPositionals: true, options: { list: is, save: text, change: text, site: text, user: text, password: text, code: text, account: text, ask: is, passkey: text, "no-passkey": is } });
  } catch (error) {
    throw new Failure(`${error.message}\n\n${USAGE}`);
  }
  const { positionals, values: { list, save, change, site, ask: approve, account, passkey, "no-passkey": noPasskey, ...files } } = given;
  const name = save ?? change ?? passkey ?? positionals[0];
  if (name !== undefined && !/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u.test(name)) throw new Failure("Use 1 to 40 lowercase letters, digits and dashes for the name.");
  const isBare = !site && !approve && !account && Object.keys(files).length === 0;
  const thread = process.env.T3CODE_THREAD_ID;
  const screen = Number(/^:1(\d\d)(?:\.0)?$/u.exec(process.env.DISPLAY ?? "")?.[1]);
  const here = { ...(screen && { screen }), ...(thread && { thread }) };
  if (passkey !== undefined) {
    if (list || noPasskey || account || save !== undefined || change !== undefined || positionals.length > 0 || Object.keys(files).length > 0) throw new Failure(USAGE);
    return console.log((await ask({ ask: "secret-passkey", secret: name, ...(site && { site }), ...(approve && { approve }), ...here }, "Still busy.")).text);
  }
  if (list && isBare && name === undefined) return console.log((await ask({ ask: "secret-list" }, "Still looking.")).text);
  if (!list && isBare && positionals.length < 2 && save === undefined && change === undefined) {
    return console.log((await ask({ ask: "sign-in", ...(name && { secret: name }), ...(noPasskey && { noPasskey }), ...here }, "Still busy.")).text);
  }
  const isWhole = save === undefined ? change !== undefined && !site && !approve && !account && Object.keys(files).length > 0 : change === undefined && site && files.password;
  if (list || positionals.length > 0 || !isWhole) throw new Failure(USAGE);
  const login = Object.fromEntries(Object.entries(files).map(([field, file]) => [field, fs.readFileSync(file, "utf8").replace(/[\r\n]+$/u, "")]).filter(([, value]) => value !== ""));
  const { text: said } = await ask({ ask: save === undefined ? "secret-change" : "secret-add", secret: name, login: { ...login, ...(account && { account }) }, ...(site && { site }), ...(approve && { approve }), ...(thread && { thread }) }, "Still busy.");
  for (const file of Object.values(files)) fs.rmSync(file, { force: true });
  console.log(said);
};

/** Only whoever has this key can read the answer, which stays in a folder for some minutes. As `seal` in src/secrets.ts. */
const opened = (key, sealed) => {
  const all = Buffer.from(JSON.parse(sealed).sealed, "base64");
  const cipher = createDecipheriv("aes-256-gcm", createHmac("sha256", key).update("secrets").digest(), all.subarray(0, 12), { authTagLength: 16 });
  cipher.setAAD(Buffer.from("roamspace secrets 1")).setAuthTag(all.subarray(12, 28));
  return JSON.parse(cipher.update(all.subarray(28), undefined, "utf8") + cipher.final("utf8"));
};
/** Passes on what a command prints, without these words. It only holds back what can be the start of one. */
const hiding = (words, to) => {
  const all = words.map((word) => Buffer.from(word).toString("latin1")).sort((a, b) => b.length - a.length);
  let kept = "";
  const write = (text) => text === "" || to.write(Buffer.from(text, "latin1"));
  return {
    add: (data) => {
      kept += data.toString("latin1");
      for (const word of all) kept = kept.replaceAll(word, "[hidden]");
      let hold = 0;
      for (const word of all) for (let n = Math.min(word.length - 1, kept.length); n > hold; n -= 1) if (kept.endsWith(word.slice(0, n))) hold = n;
      const free = write(kept.slice(0, kept.length - hold));
      kept = kept.slice(kept.length - hold);
      return free;
    },
    end: () => write(kept),
  };
};
/** Shorter ones are also in other words. */
const LEAST = 8;
const secret = async (args) => {
  const at = args.indexOf("--");
  if (at === -1) {
    const [text, is] = [{ type: "string" }, { type: "boolean" }];
    let values;
    try {
      ({ values } = parseArgs({ args, options: { list: is, save: text, change: text, env: text, value: text, file: is } }));
    } catch (error) {
      throw new Failure(`${error.message}\n\n${USAGE}`);
    }
    const { list, save, change, env, value, file } = values;
    if (list && Object.keys(values).length === 1) return console.log((await ask({ ask: "secret-list" }, "Still looking.")).text);
    if (list || !value || (save === undefined) === (change === undefined) || (save === undefined) !== (env === undefined) || (file && !save)) throw new Failure(USAGE);
    const name = save ?? change;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u.test(name)) throw new Failure("Use 1 to 40 lowercase letters, digits and dashes for the name.");
    if (env !== undefined && !/^[A-Za-z_][A-Za-z0-9_]{0,99}$/u.test(env)) throw new Failure(`${env} is not the name of a variable. Use one such as STRIPE_API_KEY.`);
    const thread = process.env.T3CODE_THREAD_ID;
    const { text: said } = await ask({ ask: save === undefined ? "secret-change" : "secret-add", ...(thread && { thread }), secret: name, value: fs.readFileSync(value, "utf8").trim(), ...(env && { env }), ...(file && { file }) }, "Still busy.");
    fs.rmSync(value, { force: true });
    return console.log(said);
  }
  const [names, more] = args.slice(0, at);
  const [command, ...rest] = args.slice(at + 1);
  if (names === undefined || more !== undefined || command === undefined) throw new Failure(USAGE);
  const key = randomBytes(32).toString("hex");
  const { sealed } = await ask({ ask: "secret-use", names: names.split(","), key }, "Still busy.");
  const env = { ...process.env };
  const words = new Set();
  let folder;
  for (const { env: name, value, file } of opened(key, sealed)) {
    env[name] = value;
    // In a file, what can be a key: its lines, also those in JSON. The rest, such as the name of an account, has to stay readable.
    for (const one of file ? value.replaceAll("\\n", "\n").match(/[A-Za-z0-9+/_-]{26,}/gu) ?? [] : [value])
      if (one.length >= LEAST) for (const form of [one, Buffer.from(one).toString("base64").replace(/=+$/u, ""), encodeURIComponent(one)]) words.add(form);
    if (!file) continue;
    folder ??= fs.mkdtempSync("/dev/shm/workspace-secret-");
    env[name] = path.join(folder, name);
    fs.writeFileSync(env[name], value, { mode: 0o600 });
  }
  const tidy = () => folder && fs.rmSync(folder, { recursive: true, force: true });
  try {
    // A person in a terminal can be asked something by the command, and sees all of it.
    const isTerminal = process.stdout.isTTY === true;
    const child = spawn(command, rest, { env, stdio: ["inherit", ...(isTerminal ? ["inherit", "inherit"] : ["pipe", "pipe"])] });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
    const outputs = isTerminal ? [] : [[child.stdout, process.stdout], [child.stderr, process.stderr]].map(([from, to]) => {
      const output = hiding([...words], to);
      // Nobody reads on, such as after `| head`.
      to.on("error", () => from.destroy());
      from.on("data", (data) => {
        if (output.add(data)) return;
        from.pause();
        to.once("drain", () => from.resume());
      });
      return output;
    });
    const [code, signal] = await new Promise((resolve, reject) => {
      child.on("error", (error) => reject(new Failure(error.code === "ENOENT" ? `There is no command ${command}.` : `${command} did not start (${error.code}).`)));
      child.on("close", (...how) => resolve(how));
    });
    for (const output of outputs) output.end();
    process.exitCode = code ?? 128 + os.constants.signals[signal];
  } finally {
    tidy();
  }
};

const roamspace = async (args) => {
  if (args.length === 0) throw new Failure(USAGE);
  if (args[0] === "update") {
    if (!args.includes("--all") || args.slice(1).some((one) => one !== "--all" && one !== "--restart")) throw new Failure(USAGE);
    const thread = process.env.T3CODE_THREAD_ID;
    return console.log((await ask({ ask: "update", restart: args.includes("--restart"), ...(thread && { thread }) }, "Still looking.")).text);
  }
  if (args[0] !== "status" && args[0] !== "list") throw new Failure(`This runs on the user's machine itself, and not in a workspace. Type there: roamspace ${args.join(" ")}`);
  console.log((await ask({ ask: "overview" }, "Still looking.")).text);
};

const list = async (question, file) => {
  const { history } = await ask({ ask: "saves", ...question }, "Still looking.");
  const { kind, versions, saves, more } = history;
  if (versions.length > 0) {
    console.log(`Versions of ${file}, the newest first:`);
    for (const one of versions) console.log(`  ${one.id}  saved ${time(one.at)}  ${one.size} bytes${noted(one)}`);
  } else {
    console.log(`The newest save with this ${kind === "folder" ? "folder" : "item"} is the first one. Some that are older:`);
    for (const one of saves) console.log(`  ${one.id}  saved ${time(one.at)}${noted(one)}`);
  }
  if (more) console.log("  There are older ones too.");
  console.log(`Get one with: workspace-restore --save <id> ${file}`);
};

/** What starts empty, or comes from the machine. */
const NOT_OURS = /^\/(?:tmp|run|proc|sys|dev|opt\/roamspace)(?:\/|$)/u;
/**
 * What programs tidy up themselves, in a folder that is still there. Claude Code does that all the time. The rest would do harm
 * beside the newer files: Git would take an old branch for the current one, and SQLite would write old pages into the database.
 */
const isTidied = (inside, real) => /\/\.git\/|\/claude\/(?:sessions|shell-snapshots)\//u.test(inside) || (/-(?:wal|shm|journal)$/u.test(real) && isAt(real.replace(/-[a-z]+$/u, "")));
const isGone = (file) => {
  try {
    return !isAt(file);
  } catch (error) {
    return error.code === "ENOTDIR";
  }
};
const isIn = (file, folder) => file === folder || file.startsWith(folder === "/" ? folder : `${folder}/`);
/** What a save has in `top` and this workspace has not. A folder that is gone is one of them, and not all that is in it. */
const goneFrom = async (names, top) => {
  const gone = [];
  let isKnown = top === "/";
  // It names a folder before what is in it.
  for await (const line of createInterface({ input: fs.createReadStream(names).pipe(createGunzip()) })) {
    const { path: place, type, size = 0 } = JSON.parse(line);
    // Beside these two, a save has the volumes of Docker, which are not in this system.
    if (place === undefined || !/^\/(?:system|state)\//u.test(place)) continue;
    const file = place.replace(/^\/system/u, "");
    if (!isIn(file, top) || NOT_OURS.test(file)) continue;
    isKnown = true;
    let last = gone.at(-1);
    if (last === undefined || !isIn(file, last.file)) {
      const real = file.startsWith("/state/") ? `${STATE}${file.slice("/state".length)}` : file;
      if (!isGone(real) || isTidied(file.slice(top.length), real)) continue;
      gone.push((last = { file, place, real, isFolder: type === "dir", files: 0, bytes: 0 }));
    }
    if (type !== "dir") last.files += 1;
    last.bytes += size;
  }
  // Such as after a typing mistake. An empty list would say that nothing is gone.
  if (!isKnown) throw new Failure(`That save has no ${top}. Is that where it was? Without a path, this lists all that is gone.`);
  return gone;
};
const amount = ({ files, bytes }) => {
  let unit = 0;
  for (; bytes >= 1000 && unit < 3; unit += 1) bytes /= 1000;
  return `${files.toLocaleString("en")} ${files === 1 ? "file" : "files"}, ${bytes.toFixed(unit > 0 && bytes < 10 ? 1 : 0)} ${["bytes", "kB", "MB", "GB"][unit]}`;
};
/** One question to the service has room for about this much, and so has the command that it runs. */
const MOST_NAMES = 500_000;

const missing = async (file, top, which, isReal) => {
  const { gone, from, id } = await handedOver({ ask: "missing", ...which }, "Still looking.", async (names, { save: id, at }) => ({
    gone: await goneFrom(names, top),
    from: `the save of ${time(at)} (${id})`,
    id,
  }));
  if (gone.length === 0) return console.log(`All that ${from} has${file === undefined ? "" : ` in ${file}`} is still here. Was it deleted before that? Then name a time before that, with --before.`);
  console.log(`Gone${file === undefined ? "" : ` from ${file}`} since ${from}:`);
  for (const one of gone) console.log(`  ${one.file}${one.isFolder ? "/" : ""}  ${amount(one)}`);
  const sum = (of) => gone.reduce((all, one) => all + one[of], 0);
  console.log(`Together ${amount({ files: sum("files"), bytes: sum("bytes") })}.`);
  if (!isReal) return console.log(`Look if you want all of it. Then this puts it back, and nothing else: workspace-restore --missing --apply --save ${id}${file === undefined ? "" : ` ${file}`}`);
  let failed = 0;
  for (let at = 0; at < gone.length; ) {
    const some = [];
    for (let room = MOST_NAMES; at < gone.length && (room -= Buffer.byteLength(JSON.stringify(gone[at].place)) + 20) > 0; at += 1) some.push(gone[at]);
    await handedOver({ ask: "restore", save: id, paths: some.map((one) => one.file) }, "Still restoring.", (folder) => {
      for (const { file, place, real } of some)
        try {
          putAt(path.join(folder, place), real);
        } catch (error) {
          failed += 1;
          say(`${file} did not come back. ${error.message}`);
        }
    });
  }
  if (failed > 0) throw new Failure(`${failed} of ${gone.length} did not come back. The rest is there.`);
  console.log("All of it is back.");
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
    given = parseArgs({ args, allowPositionals: true, options: { list: { type: "boolean" }, save: { type: "string" }, before: { type: "string" }, missing: { type: "boolean" }, apply: { type: "boolean" } } });
  } catch {
    throw new Failure(USAGE);
  }
  const { values, positionals } = given;
  const [file] = positionals;
  if (positionals.length > 1 || file === "" || (file === undefined && !values.missing)) throw new Failure(USAGE);
  if (values.missing ? values.list : values.apply || (values.list && values.before !== undefined)) throw new Failure(USAGE);
  const which = chosen(values);
  const real = realPath(file ?? "/");
  const question = { path: `${real}/`.startsWith(`${STATE}/`) ? `/state${real.slice(STATE.length)}` : real };
  if (values.missing) return missing(file, question.path, which, values.apply);
  if (values.list) return list(question, file);
  await handedOver({ ask: "restore", ...question, ...which }, "Still restoring.", (copy, { save, at }) => {
    const isThere = isAt(real);
    const target = isThere ? `${real}.from-${save}` : real;
    putAt(copy, target);
    const from = `the save of ${time(at)} (${save})`;
    console.log(isThere ? `${file} is still there, so the one from ${from} is in ${target}` : `Restored ${file} from ${from}.`);
  });
};

// The files of a system belong to root and to other users.
const root = ["-n", "SAVES_ROOT=1", process.execPath, ...process.argv.slice(1)];
if (!isSave && !isRestart && !isSignIn && !isSecret && !isRoamspace && process.getuid() !== 0 && process.env.SAVES_ROOT === undefined && spawnSync("sudo", ["-n", "true"]).status === 0)
  process.exit(spawnSync("sudo", root, { stdio: "inherit" }).status ?? NOT_DONE);

try {
  const args = process.argv.slice(2);
  // What comes after `--` is for another command.
  const own = isSecret && args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  if (own.includes("--help") || own.includes("-h")) console.log(USAGE);
  else await (isRoamspace ? roamspace : isRestart ? restart : isSignIn ? signIn : isSecret ? secret : isSave ? save : restore)(args);
} catch (error) {
  // Such as a folder in the path that is a file now.
  if (!(error instanceof Failure) && error.code === undefined) throw error;
  say(error.message);
  process.exitCode = error.message === USAGE ? 64 : NOT_DONE;
}
