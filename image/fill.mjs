#!/opt/roamspace/lib/node
// Between the service on the machine and the extension in `sign-in.js`, which fills in a login in the browser of a screen. See src/signIns.ts.
//
//   fill ask <screen>    sends what is on its standard input to the browser on that screen, and prints the answer
//   fill install         as root: gives Chrome the extension. Browsers that are open take it too, without a restart
//   fill <origin>        Chrome starts this itself, for the extension. It listens on a socket in the folder of its screen
//
// A login is only on standard input and on that socket, and never in a file, an argument or what this prints.
import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { text } from "node:stream/consumers";
import { crc32 } from "node:zlib";

const SCREENS = process.env.SCREENS_DIR ?? "/tmp/roamspace-screens";
const SOURCE = process.env.FILL_SOURCE ?? "/opt/roamspace/share/sign-in.js";
const ASKS = process.env.AWAY_ASKS ?? "/run/away";
const CHROME = "/etc/opt/chrome";
const OWN = `${CHROME}/roamspace`;
const HOST = "roamspace.fill";
/** Chrome has the extension about a second after the policy. */
const PATIENT_MS = 20_000;
const socketOf = (screen) => path.join(SCREENS, String(screen), "fill.sock");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MANIFEST = {
  ...{ manifest_version: 3, name: "roamspace sign-in", version: "1", description: "Fills in a login that you saved with roamspace, only on its own site." },
  ...{ background: { service_worker: "sign-in.js" }, permissions: ["nativeMessaging", "scripting", "tabs", "webAuthenticationProxy"], host_permissions: ["https://*/*", "http://*/*"] },
};
const files = () => [
  { name: "manifest.json", data: Buffer.from(JSON.stringify(MANIFEST)) },
  { name: "sign-in.js", data: fs.readFileSync(SOURCE) },
];
const versionOf = (all) => crypto.createHash("sha256").update(JSON.stringify(all.map(({ name, data }) => [name, data.toString("base64")]))).update(fs.readFileSync(import.meta.filename)).digest("hex");
const isInstalled = () => {
  try {
    return fs.readFileSync(`${OWN}/version`, "utf8") === versionOf(files());
  } catch {
    return false;
  }
};

/** Without compression. */
const zip = (all) => {
  const [parts, index] = [[], []];
  let at = 0;
  for (const { name, data } of all) {
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE(0x21, 8); // the first of January 1980, because there has to be a day
    about.writeUInt32LE(crc32(data), 10);
    about.writeUInt32LE(data.length, 14);
    about.writeUInt32LE(data.length, 18);
    about.writeUInt16LE(name.length, 22);
    const where = Buffer.alloc(14);
    where.writeUInt32LE(at, 10);
    index.push(Buffer.from("PK\x01\x02\x14\x00", "latin1"), about, where, Buffer.from(name));
    const file = [Buffer.from("PK\x03\x04", "latin1"), about, Buffer.from(name), data];
    parts.push(...file);
    at += file.reduce((sum, { length }) => sum + length, 0);
  }
  const list = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06", "latin1");
  end.writeUInt16LE(all.length, 8);
  end.writeUInt16LE(all.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, list, end]);
};
/** One field of a protocol buffer. */
const field = (number, data) => {
  const varint = (n) => (n < 128 ? [n] : [(n & 127) | 128, ...varint(n >>> 7)]);
  return Buffer.concat([Buffer.from([...varint((number << 3) | 2), ...varint(data.length)]), data]);
};
const uint32 = (n) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(n);
  return bytes;
};
/** The format of Chrome for a packed extension, CRX3. Its ID comes from the key, which nobody needs after this. */
const pack = (all) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = publicKey.export({ type: "spki", format: "der" });
  const id = crypto.createHash("sha256").update(key).digest().subarray(0, 16);
  const [archive, about] = [zip(all), field(1, id)];
  const signature = crypto.sign("sha256", Buffer.concat([Buffer.from("CRX3 SignedData\0"), uint32(about.length), about, archive]), privateKey);
  const header = Buffer.concat([field(2, Buffer.concat([field(1, key), field(2, signature)])), field(10_000, about)]);
  return {
    id: [...id.toString("hex")].map((sign) => String.fromCharCode(97 + Number.parseInt(sign, 16))).join(""),
    crx: Buffer.concat([Buffer.from("Cr24"), uint32(3), uint32(header.length), header, archive]),
  };
};

const install = () => {
  const all = files();
  const { id, crx } = pack(all);
  const put = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.new`, data);
    fs.renameSync(`${file}.new`, file);
  };
  put(`${OWN}/fill.crx`, crx);
  put(`${OWN}/update.xml`, `<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0"><app appid="${id}"><updatecheck codebase="file://${OWN}/fill.crx" version="${MANIFEST.version}"/></app></gupdate>\n`);
  put(`${CHROME}/native-messaging-hosts/${HOST}.json`, JSON.stringify({ name: HOST, description: "Fills in logins of roamspace", path: import.meta.filename, type: "stdio", allowed_origins: [`chrome-extension://${id}/`] }));
  // A new version has another key, so it is another extension, which Chrome takes at once. Else it looks for one every few hours. Chrome
  // would also offer to keep the password itself, where each program in the workspace can read it.
  put(`${CHROME}/policies/managed/roamspace.json`, JSON.stringify({ PasswordManagerEnabled: false, ExtensionSettings: { [id]: { installation_mode: "force_installed", update_url: `file://${OWN}/update.xml` } } }));
  put(`${OWN}/version`, versionOf(all));
};

const connect = (screen) =>
  new Promise((resolve) => {
    const line = net.connect(socketOf(screen));
    line.once("connect", () => resolve(line)).once("error", () => resolve(undefined));
  });
const ask = async (screen) => {
  const question = JSON.stringify(JSON.parse(await text(process.stdin)));
  if (!isInstalled()) {
    // Of the extension before this one.
    fs.rmSync(socketOf(screen), { force: true });
    const done = spawnSync("sudo", ["-n", import.meta.filename, "install"], { encoding: "utf8" });
    if (done.status !== 0) return { error: `Chrome did not get the extension that signs in: ${done.stderr.trim().slice(-300)}` };
  }
  let line;
  for (const end = Date.now() + PATIENT_MS; (line = await connect(screen)) === undefined && Date.now() < end; ) await sleep(100);
  if (line === undefined) return { error: "The browser on your screen does not answer. Is it open, with the page to sign in? Open that with open_url, and try again." };
  line.setTimeout(PATIENT_MS, () => line.destroy());
  line.end(question);
  const said = await text(line).catch(() => "");
  return said === "" ? { error: "The browser on your screen closed." } : JSON.parse(said);
};

const send = (message) => {
  const data = Buffer.from(JSON.stringify(message));
  process.stdout.write(Buffer.concat([uint32(data.length), data]));
};
/** A website asks for a passkey. Only the service has those, and knows what the user approved. As `ask` in saves.mjs. */
const askService = async (passkey) => {
  const id = crypto.randomUUID();
  const [question, answer] = [path.join(ASKS, "in", `${id}.json`), path.join(ASKS, "out", `${id}.json`)];
  try {
    fs.writeFileSync(`${question}.new`, JSON.stringify({ at: Date.now(), ask: "passkey", passkey }));
    fs.renameSync(`${question}.new`, question);
    for (const end = Date.now() + PATIENT_MS; Date.now() < end; await sleep(100)) if (fs.existsSync(answer)) return JSON.parse(fs.readFileSync(answer, "utf8"));
  } catch {}
  return { state: "failed" };
};

/** Chrome puts the length before each message, and wants the same back. */
const serve = () => {
  const screen = Number(/^:1(\d\d)(?:\.0)?$/u.exec(process.env.DISPLAY ?? "")?.[1]);
  // Each Chrome in the workspace has the extension. Only the one that `browser.sh` starts on a screen is for signing in, and not the one of a
  // test, or without a window. That one keeps this program, because its extension would start it again and again.
  // Chrome writes it anew, with spaces.
  const started = fs.readFileSync(`/proc/${process.ppid}/cmdline`, "utf8").split(/[\0 ]/u);
  const profiles = [process.env.SCREENS_BROWSER ?? "/state/browser", `${process.env.SCREENS_CACHE ?? "/tmp/cache"}/screens/${screen}`];
  const isOurs = profiles.some((one) => started.includes(`--user-data-dir=${one}`)) && !started.some((one) => one.startsWith("--headless"));
  if (!isOurs || !fs.existsSync(path.dirname(socketOf(screen)))) return void process.stdin.resume().on("end", () => process.exit(0));
  const waiting = new Map();
  let [last, heard] = [0, Buffer.alloc(0)];
  const server = net.createServer({ allowHalfOpen: true }, (line) => {
    let question = "";
    line.setEncoding("utf8").on("error", () => {}).on("data", (more) => void (question += more));
    line.on("end", () => {
      if (question === "") return line.destroy();
      waiting.set((last += 1), line);
      send({ ...JSON.parse(question), id: last });
    });
  });
  process.stdin.on("data", (data) => {
    heard = Buffer.concat([heard, data]);
    while (heard.length >= 4 && heard.length >= 4 + heard.readUInt32LE()) {
      const size = heard.readUInt32LE();
      const { id, passkey, ...said } = JSON.parse(heard.subarray(4, 4 + size));
      heard = heard.subarray(4 + size);
      if (passkey) {
        void askService(passkey).then((answer) => send({ id, passkey: answer }));
        continue;
      }
      waiting.get(id)?.end(JSON.stringify(said));
      waiting.delete(id);
    }
  });
  // Chrome ended, or has another version of the extension.
  process.stdin.on("end", () => process.exit(0));
  // Beside it, and then in its place: the one of a browser that ended can still be there.
  const own = `${socketOf(screen)}.${process.pid}`;
  process.umask(0o077);
  server.listen(own, () => fs.renameSync(own, socketOf(screen)));
  send({ isOurs: true });
};

const [what, screen] = process.argv.slice(2);
if (what === "install") install();
else if (what === "ask") {
  console.log(JSON.stringify(await ask(Number(screen))));
  process.exit(0);
} else serve();
