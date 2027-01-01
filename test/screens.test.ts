/**
 * The screens of agents, with a real X server, window manager and browser. Only test/screens.sh runs this, in a container of its
 * own. Never in a workspace: a mistake in screens.py could delete what is there. It starts a second service, with displays, ports
 * and a browser profile of its own.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as readline from "node:readline";

import { afterAll, assert, beforeAll, beforeEach, describe, it } from "@effect/vitest";

import type { Login } from "../src/secrets.ts";
import { passkeySite, service } from "./passkeySite.ts";

/** Only test/screens.sh sets this. */
const able = process.env.ROAMSPACE_SCREENS_TEST === "alone";
for (const one of able ? ["/state/t3/userdata", "/state/workspaces"] : [])
  if (fs.existsSync(one) && fs.readdirSync(one).length > 0) throw new Error(`This is a real workspace: ${one} has something in it. Nothing is tested here. Use test/screens.sh`);
const IMAGE = path.resolve("image");
const RUN = `/run/user/${process.getuid!()}`;

const folder = fs.mkdtempSync(path.join(os.tmpdir(), "screens-test-"));
const file = (name: string) => path.join(folder, name);
const read = (name: string) => (name !== "" && fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8") : "");
/** Not those of the first service. */
const FIRST = 70;
const PAGES = 5910 + FIRST - 1;
/** In seconds. A busy machine needs some between a click and what has to see it. */
const BUSY = 15;
const env = {
  ...process.env, XDG_RUNTIME_DIR: RUN, PATH: `${file("bin")}:${process.env.PATH}`, BASH_ENV: file("bash-env"),
  SCREENS_DIR: file("run"), SCREENS_CACHE: file("cache"), SCREENS_BROWSER: file("browser"), SCREENS_FIRST: `${FIRST}`,
  SCREENS_BUSY: `${BUSY}`, SCREENS_SHARE: file("share"),
} as Record<string, string | undefined>;
for (const name of ["DISPLAY", "ROAMSPACE_DISPLAY", "ROAMSPACE_SESSION", "ROAMSPACE_SESSIONS", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "OPENCODE_SESSION_ID", "XDG_DATA_DIRS"]) delete env[name];

const sh = (script: string, more: Record<string, string> = {}) =>
  spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...env, ...more }, timeout: 300_000 }).stdout.trim();
/** What a shell of this agent does. */
const shell = (session: string, script: string) => sh(script, { CLAUDE_CODE_SESSION_ID: session });
const until = async (done: () => boolean | Promise<boolean>, why = () => "") => {
  for (const end = Date.now() + 300_000; Date.now() < end; ) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`It did not happen. ${why()}`);
};

/** And the browsers of a person. */
const agents = new Set<ChildProcess>();
/** The tools, as Claude Code starts them. */
const agent = (session: string, cwd = folder, more: Record<string, string> = {}) => {
  const child = spawn(file("bin/screens"), ["tools"], { cwd, env: { ...env, CLAUDE_CODE_SESSION_ID: session, ...more }, stdio: ["pipe", "pipe", "inherit"] });
  agents.add(child);
  const waiting = new Map<number, (answer: any) => void>();
  readline.createInterface(child.stdout!).on("line", (line) => {
    const answer = JSON.parse(line);
    waiting.get(answer.id)!(answer.result);
  });
  let last = 0;
  /** With its error, if there is one. */
  const ask = (name: string, given: object = {}, _meta: object = {}) =>
    new Promise<{ content: { type: string; text: string; data: string }[]; isError?: boolean }>((resolve) => {
      waiting.set((last += 1), resolve);
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: last, method: "tools/call", params: { name, arguments: given, _meta } })}\n`);
    });
  const use = async (name: string, given: object = {}) => {
    const { content, isError } = await ask(name, given);
    assert.isUndefined(isError, `${name}: ${content[0]!.text}`);
    return content[0]!.text;
  };
  const sees = async (title: string, log = "") => {
    let last = "";
    await until(async () => (last = await use("windows")).includes(title), () => `${title}, but:\n${last}\n${read(log)}`);
  };
  const place = async (title: string) => (await use("windows")).split("\n").find((row) => row.endsWith(title))!.split(" ").slice(0, 4).map(Number) as [number, number, number, number];
  return {
    ask, use, sees, place,
    display: async () => /DISPLAY=(:\d+)/u.exec(await use("screen_info"))![1]!,
    end: () => new Promise<void>((resolve) => { child.on("close", () => resolve()); child.stdin!.end(); }),
  };
};
type Agent = ReturnType<typeof agent>;

const list = () => sh("screens list");
const runs = (pid: string) => fs.existsSync(`/proc/${pid}`) && !/^State:\s+Z/mu.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
/** Something of the program itself. */
const python = (script: string, more: Record<string, string> = {}) =>
  sh(`python3 - <<'E'
import importlib.util, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("screens", "${path.join(IMAGE, "screens.py")}"); screens = importlib.util.module_from_spec(spec); spec.loader.exec_module(screens)
${script}
E`, more);
/** Whoever looks at the page and clicks there. */
const click = async (info: string) => {
  const [, page, password] = /with the path (\/\d+)#(\w{8}) /u.exec(info)!;
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${PAGES}${page}`);
    socket.onerror = () => reject(new Error("The page cannot connect"));
    socket.onmessage = () => { socket.send(`active ${password}`); socket.close(); };
    socket.onclose = () => resolve();
  });
};

const KEYS = `
import sys, tkinter
window = tkinter.Tk(); window.title(sys.argv[1]); window.geometry(sys.argv[2])
heard = open(sys.argv[3], "a", buffering=1)
window.bind("<KeyPress>", lambda event: heard.write(f"{event.keysym} {event.state & 0x4d:#x} {event.char!r}\\n"))
window.mainloop()`;
const PAGE = `<title>Empty</title><style>body{margin:0}div{position:absolute;top:300px;width:200px;height:150px}</style>
<textarea id=field style="width:900px;height:200px" autofocus></textarea>
<div id=from draggable=true style="left:50px;background:#8cf">from</div><div id=to style="left:700px;background:#fc8">to</div>
<script>field.oninput = () => { document.title = "Has " + field.value + "." };
from.ondragstart = (event) => event.dataTransfer.setData("text", "it");
to.ondragover = (event) => event.preventDefault();
to.ondrop = (event) => { event.preventDefault(); document.title = "Dropped " + event.dataTransfer.getData("text") }</script>`;

const HEARD = `<title>Empty</title><body style="height:5000px">Words to copy<script>
const heard = (what) => { document.title = "Heard " + what + "." };
onclick = () => heard("a click"); onscroll = () => heard("a scroll");
oncontextmenu = (event) => { event.preventDefault(); heard("a right click") };
onkeydown = (event) => heard((event.ctrlKey ? "Ctrl+" : "") + event.key)</script>`;

/** Someone who opens a page of the service in a browser of their own, over plain http, on a phone or with a mouse. */
const person = async (page: string, phone: boolean) => {
  const profile = fs.mkdtempSync(file("person-"));
  const browser = spawn("/usr/bin/google-chrome-stable", ["--headless=new", "--no-sandbox", `--user-data-dir=${profile}`, "--remote-debugging-port=0", "--host-resolver-rules=MAP workspace.test 127.0.0.1", "about:blank"], { stdio: "ignore" });
  agents.add(browser);
  const port = () => read(path.join(path.basename(profile), "DevToolsActivePort")).split("\n")[0]!;
  await until(() => port() !== "");
  type Tab = { type: string; webSocketDebuggerUrl: string };
  let tab: Tab | undefined;
  await until(async () => (tab = ((await (await fetch(`http://127.0.0.1:${port()}/json`)).json()) as Tab[]).find((one) => one.type === "page")) !== undefined);
  const socket = new WebSocket(tab!.webSocketDebuggerUrl);
  await new Promise((resolve) => { socket.onopen = resolve; });
  const waiting = new Map<number, (answer: any) => void>();
  socket.onmessage = ({ data }) => { const answer = JSON.parse(String(data)); waiting.get(answer.id)?.(answer); };
  let last = 0;
  const ask = async (method: string, params: object = {}) => {
    const { error, result } = await new Promise<any>((resolve) => { waiting.set((last += 1), resolve); socket.send(JSON.stringify({ id: last, method, params })); });
    assert.isUndefined(error, `${method}: ${JSON.stringify(error)}`);
    return result;
  };
  const run = async (expression: string) => {
    const { result, exceptionDetails } = await ask("Runtime.evaluate", { expression, returnByValue: true });
    assert.isUndefined(exceptionDetails, `${expression}: ${JSON.stringify(exceptionDetails)}`);
    return result.value;
  };
  const shows = (expression: string) => until(async () => Boolean(await run(expression)), () => expression);
  await ask("Emulation.setDeviceMetricsOverride", { width: phone ? 390 : 1300, height: 760, deviceScaleFactor: 1, mobile: phone });
  if (phone) await ask("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
  await ask("Page.navigate", { url: `http://workspace.test:${PAGES}${page}` });
  const middle = async (selector: string): Promise<{ x: number; y: number }> =>
    run(`(() => { const at = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: at.x + at.width / 2, y: at.y + at.height / 2 } })()`);
  const touch = (type: string, ...touchPoints: { x: number; y: number }[]) => ask("Input.dispatchTouchEvent", { type, touchPoints });
  return {
    ask, run, shows, middle, touch,
    tap: async (selector: string, ms = 30) => {
      await touch("touchStart", await middle(selector));
      await new Promise((resolve) => setTimeout(resolve, ms));
      await touch("touchEnd");
    },
    end: () => new Promise<void>((resolve) => { browser.on("close", () => resolve()); browser.kill("SIGKILL"); }),
  };
};
const addressOf = async (one: Agent) => /with the path (\/\d+#\w{8}) /u.exec(await one.use("screen_info"))![1]!;

/** As in a workspace: systemd starts it, without the rights that this shell has, and with the settings that session.sh wrote. */
const serve = async (more: Record<string, string> = {}) => {
  const given = Object.entries({ ...env, ...more }).filter(([name]) => /^(SCREENS_.*|PATH|BASH_ENV)$/u.test(name));
  sh(`systemd-run --user --quiet --collect --unit=screens-test $(sed -n 's/^Amb/--property=&/p' ${RUN}/systemd/user/screens.service.d/rights.conf) --property=StandardError=append:${file("service.log")} \
    ${given.map(([name, value]) => `'--setenv=${name}=${value}'`).join(" ")} -- ${file("bin/screens")} serve`);
  await until(() => fs.existsSync(file("run/service.sock")) && list() === "", () => read("service.log"));
};
const stop = async () => {
  for (const one of agents) one.kill("SIGKILL");
  agents.clear();
  sh("systemctl --user kill --signal=KILL screens-test");
  await until(() => sh("systemctl --user is-active screens-test") !== "active");
  // Only this test has these numbers.
  for (let n = FIRST; n < FIRST + 12; n += 1) sh(`systemctl --user stop screen-${n}.slice`);
  fs.rmSync(file("run"), { recursive: true, force: true });
};
const keys = async (one: Agent, name: string, at = "600x300+100+100") => {
  await one.use("launch", { command: `python3 ${file("keys.py")} ${name} ${at} ${file(name)}` });
  await one.sees(name);
  const [x, y] = await one.place(name);
  await one.use("click", { x: x + 50, y: y + 50 });
};
const heard = async (name: string, last: string) => {
  await until(() => read(name).includes(last), () => `${last} in ${read(name)}`);
  const all = read(name).trim();
  fs.truncateSync(file(name));
  return all;
};

beforeAll(() => {
  if (!able) return;
  fs.mkdirSync(file("bin"));
  fs.mkdirSync(file("share/applications"), { recursive: true });
  for (const [from, to] of [["screens.py", "screens"], ["browser.sh", "google-chrome"]] as const)
    fs.writeFileSync(file(`bin/${to}`), fs.readFileSync(path.join(IMAGE, from)), { mode: 0o755 });
  // With the paths of this test.
  fs.writeFileSync(file("bash-env"), fs.readFileSync(path.join(IMAGE, "bash-env.sh"), "utf8").replaceAll("/opt/roamspace/share", file("share")));
  if (fs.existsSync(path.join(IMAGE, "chrome.desktop")))
    for (const name of ["google-chrome", "com.google.Chrome"])
      fs.writeFileSync(file(`share/applications/${name}.desktop`), fs.readFileSync(path.join(IMAGE, "chrome.desktop"), "utf8").replace("/opt/roamspace/bin", file("bin")));
  if (fs.existsSync(path.join(IMAGE, "mimeapps.list"))) fs.copyFileSync(path.join(IMAGE, "mimeapps.list"), file("share/applications/mimeapps.list"));
  for (const name of ["screen.html", "main.html"]) fs.copyFileSync(path.join(IMAGE, name), file(`share/${name}`));
  fs.writeFileSync(file("keys.py"), KEYS);
  fs.writeFileSync(file("heard.html"), HEARD);
  fs.writeFileSync(file("page.html"), PAGE);
});
afterAll(async () => {
  if (able) await stop();
  fs.rmSync(folder, { recursive: true, force: true });
});

describe.skipIf(!able)("what the screens remove", () => {
  it("is only what is below their own folders", () => {
    const [run, copies, outside] = [file("erase/run"), file("erase/cache/screens"), file("erase/outside")];
    for (const one of [`${run}/70`, `${copies}/70`, outside]) fs.mkdirSync(one, { recursive: true });
    fs.writeFileSync(`${run}/file`, "");
    fs.symlinkSync(outside, `${run}/link`);
    // This only tells what it would remove.
    const removes = (paths: string[], more: Record<string, string>) =>
      JSON.parse(python(`import json
removed = []
screens.shutil.rmtree = lambda path, **_: removed.append(path)
screens.os.remove = lambda path: removed.append(path)
for path in json.loads('${JSON.stringify(paths)}'):
    try: screens.erase(path)
    except ValueError: pass
print(json.dumps(removed))`, more));
    const own = { SCREENS_DIR: run, SCREENS_CACHE: file("erase/cache") };
    const wrong = ["/", "", "s", "/s", "..", "run/70", "/state", outside, run, `${run}/`, `${run}/..`, `${run}/70/..`, `${run}-other`, `${run}/link`, `${run}/link/file`, copies];
    const right = [`${run}/70`, `${run}/file`, `${copies}/70`];
    assert.deepStrictEqual(removes([...wrong, ...right], own), right);
    // With a mistake in the settings, such a folder is not theirs either.
    for (const wide of ["/", "", "/state"]) assert.deepStrictEqual(removes(["/70", "/state/70", "70"], { SCREENS_DIR: wide, SCREENS_CACHE: "" }), []);
  });

  it("goes through one function", () => {
    const rest = fs.readFileSync(path.join(IMAGE, "screens.py"), "utf8").replace(/^def erase\(.*?\n\n\n/msu, "");
    assert.notMatch(rest, /def erase|rmtree|os\.(remove|unlink|rmdir)|\.unlink\(|"rm"/u);
    assert.notMatch(fs.readFileSync(path.join(IMAGE, "browser.sh"), "utf8"), /\brm -\w*r/u);
  });
});

describe.skipIf(!able)("a screen", { timeout: 300_000 }, () => {
  beforeAll(async () => {
    await stop();
    await serve();
  });

  it("presses the keys that an agent names, and no others", async () => {
    const one = agent("keys");
    await keys(one, "keys");
    const names = [...Array.from({ length: 12 }, (_, i) => `F${i + 1}`), ...Array.from({ length: 10 }, (_, i) => `KP_${i}`), "KP_Add", "KP_Subtract", "KP_Multiply", "KP_Divide", "KP_Decimal", "KP_Enter", "KP_End", "Return"];
    await one.use("key", { keys: names.join(" ") });
    assert.deepStrictEqual((await heard("keys", "Return")).split("\n").map((line) => line.split(" ").slice(0, 2).join(" ")), names.map((name) => `${name} 0x0`));
    await one.use("key", { keys: "ctrl+F5 shift+KP_Add 9 eacute x" });
    assert.deepStrictEqual((await heard("keys", "\nx ")).split("\n").filter((line) => !/^(Control|Shift)/u.test(line)).map((line) => line.split(" ").slice(0, 2).join(" ")), ["F5 0x4", "KP_Add 0x1", "9 0x0", "eacute 0x0", "x 0x0"]);
    const { isError, content } = await one.ask("key", { keys: "F55 ctrl+nosuchkey" });
    assert.isTrue(isError);
    assert.include(content[0]!.text, "nosuchkey");
    for (const wrong of ["ctrl++", "x 42"]) assert.include((await one.ask("key", { keys: wrong })).content[0]!.text, "Nothing is pressed.");
    await one.use("key", { keys: "ctrl+plus y" });
    assert.match(await heard("keys", "\ny "), /^plus 0x[45] /mu);
    await one.end();
  });

  it("types every character in a web page, also the first time, and drops there what it drags", async () => {
    const one = agent("page");
    await one.use("open_url", { url: `file://${file("page.html")}` });
    await one.sees("Empty");
    const [x, y] = await one.place("Empty - Google Chrome");
    // Its own bars are above the page, and their height is the browser's business.
    const top = async () => {
      const shown = Buffer.from((await one.ask("screenshot")).content[0]!.data, "base64");
      fs.writeFileSync(file("shown.png"), shown);
      return Number(sh(`python3 -c 'from PIL import Image; im = Image.open("${file("shown.png")}").convert("RGB"); print(next((y for y in range(im.height) if im.getpixel((${x} + 60, y)) == (0x88, 0xcc, 0xff)), 0))'`));
    };
    await until(async () => (await top()) > 0);
    const from = await top();
    for (const text of ["ÅÉØåéøÄÖÜ", "ßŒœŁł€–“”…", "日本語 Жя", "😀 ŐőĞğ naïve ÆÐÞ"]) {
      await one.use("click", { x: x + 300, y: from - 200 });
      await one.use("key", { keys: "ctrl+a" });
      await one.use("type_text", { text });
      await one.sees(`Has ${text}.`);
    }
    // As T3 Code's card for a secret writes it, or with the line end of an editor.
    fs.writeFileSync(file("secret"), "p@ß w0rd\"'$\n");
    await one.use("click", { x: x + 300, y: from - 200 });
    await one.use("key", { keys: "ctrl+a" });
    await one.use("type_text", { file: file("secret") });
    await one.sees(`Has p@ß w0rd"'$.`);
    await one.use("drag", { x1: x + 100, y1: from + 50, x2: x + 800, y2: from + 75 });
    await one.sees("Dropped it");
    await one.end();
  });

  it("clicks before it types, and moves a window", async () => {
    const one = agent("click");
    await keys(one, "left", "400x300+50+100");
    await keys(one, "right", "400x300+800+100");
    // A busy window manager gets the click late, and gives the focus only then.
    const manager = sh(`for p in $(pgrep -x openbox); do tr '\\0' '\\n' < /proc/$p/environ 2> /dev/null | grep -qx "DISPLAY=${await one.display()}" && echo $p; done`);
    assert.match(manager, /^\d+$/u);
    const [x, y] = await one.place("left");
    process.kill(Number(manager), "SIGSTOP");
    const both = one.use("click", { x: x + 50, y: y + 50 }).then(() => one.use("key", { keys: "z" }));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    process.kill(Number(manager), "SIGCONT");
    await both;
    await until(() => /^z /mu.test(read("left") + read("right")));
    assert.match(read("left"), /^z /mu, "the key goes to the window that it clicked");
    await one.use("drag", { x1: x + 100, y1: y - 10, x2: x + 250, y2: y + 190 });
    await until(async () => JSON.stringify((await one.place("left")).slice(0, 2)) === JSON.stringify([x + 150, y + 200]));
    await one.end();
  });

  it("shows a part of the screen enlarged, and never a screen that is not there anymore", async () => {
    fs.mkdirSync(file("slow"));
    fs.writeFileSync(file("slow/import"), `#!/bin/bash\n/usr/bin/import "$@" > ${folder}/image; [ ! -e ${folder}/hold ] || { touch ${folder}/held; while [ -e ${folder}/hold ]; do sleep 0.05; done; }\ncat ${folder}/image\n`, { mode: 0o755 });
    const one = agent("part", folder, { PATH: `${file("slow")}:${env.PATH}` });
    await keys(one, "part", "300x200+400+300");
    const size = (data: string) => { const image = Buffer.from(data, "base64"); return [image.readUInt32BE(16), image.readUInt32BE(20)]; };
    assert.deepStrictEqual(size((await one.ask("screenshot")).content[0]!.data), [1440, 900]);
    const { content } = await one.ask("screenshot", { x: 400, y: 280, width: 360, height: 200 });
    assert.deepStrictEqual(size(content[0]!.data), [1440, 800]);
    assert.include(content[1]!.text, "(400 + a / 4, 280 + b / 4)");
    // What it says is true: a corner of the window is where windows() says that it is.
    const [x, y] = await one.place("part");
    fs.writeFileSync(file("part.png"), Buffer.from(content[0]!.data, "base64"));
    const colour = (image: string, a: number, b: number) => sh(`python3 -c 'from PIL import Image; print(Image.open("${file(image)}").convert("RGB").getpixel((${a}, ${b})))'`);
    fs.writeFileSync(file("whole.png"), Buffer.from((await one.ask("screenshot")).content[0]!.data, "base64"));
    for (const [a, b] of [[0, 0], [-1, 0], [0, -1], [-6, 40]] as const)
      assert.strictEqual(colour("part.png", (x + a - 400) * 4 + 2, (y + b - 280) * 4 + 2), colour("whole.png", x + a, y + b));
    // Beyond the edge, it is what is there.
    assert.deepStrictEqual(size((await one.ask("screenshot", { x: 1240, y: 800, width: 500, height: 500 })).content[0]!.data), [1400, 700]);
    assert.isTrue((await one.ask("screenshot", { x: 1500, y: 0, width: 10, height: 10 })).isError);

    const n = Number((await one.display()).slice(2));
    fs.writeFileSync(file("hold"), "");
    const late = one.ask("screenshot");
    await until(() => fs.existsSync(file("held")));
    sh(`systemctl --user stop screen-${n}.slice`);
    await until(async () => (await one.ask("windows")).isError !== true);
    fs.rmSync(file("hold"));
    assert.include((await late).content[0]!.text, "was replaced");
    await one.end();
  });

  it("keeps its size, whatever a viewer asks", async () => {
    const one = agent("size");
    const info = await one.use("screen_info");
    const [, n, password] = /with the path \/(\d+)#(\w{8}) /u.exec(info)!;
    const ask = `
import socket, struct
conn = socket.create_connection(("127.0.0.1", ${5910 + Number(n)})); server = conn.makefile("rb")
server.read(12); conn.sendall(b"RFB 003.008\\n"); server.read(server.read(1)[0]); conn.sendall(b"\\x02")
conn.sendall(screens.des(b"${password}", server.read(16))); assert server.read(4) == bytes(4)
conn.sendall(b"\\x01"); server.read(20); server.read(struct.unpack(">I", server.read(4))[0])
conn.sendall(struct.pack(">BxHi", 2, 1, -308))  # it knows about screens of another size
update = struct.pack(">BBHHHH", 3, 0, 0, 0, 1, 1)
conn.sendall(update); server.read(4 + 12 + 4 + 16)  # the size of now
conn.sendall(struct.pack(">BxHHBxIHHHHI", 251, 800, 600, 1, 0, 0, 0, 800, 600, 0) + update)
print("answered" if server.read(4) else "")`;
    assert.strictEqual(python(ask), "answered");
    const wide = async () => sh(`DISPLAY=${await one.display()} xdpyinfo | awk '/dimensions/ {print $2}'`);
    assert.strictEqual(await wide(), "1440x900");
    await one.end();
  });

  it("works on after the agent deleted its folder", async () => {
    const gone = file("worktree");
    fs.mkdirSync(gone);
    const one = agent("folder", gone);
    await one.use("screen_info");
    fs.rmdirSync(gone);
    await one.use("launch", { command: `pwd > ${file("where")}` });
    await until(() => read("where") !== "");
    assert.strictEqual(read("where"), "/\n");
    fs.mkdirSync(gone);
    await one.use("launch", { command: `pwd > ${file("again")}` });
    await until(() => read("again") !== "");
    assert.strictEqual(read("again"), `${gone}\n`);
    await one.end();
  });

  it("does not let programs wait for the portal of a desktop, which cannot start here", () => {
    assert.include(sh("ls /usr/share/dbus-1/services"), "org.freedesktop.portal.Desktop.service");
    // Without the answer of session.sh, this ends with a timeout.
    const said = sh("busctl --user --timeout=20 call org.freedesktop.portal.Desktop /org/freedesktop/portal/desktop org.freedesktop.DBus.Peer Ping 2>&1");
    assert.include(said, "exited with status 1");
  });

  it("opens links of programs in the browser of its screen", async () => {
    const one = agent("links");
    const n = Number((await one.display()).slice(2));
    for (const [open, name] of [["xdg-open", "xdg"], ["gio open", "gio"]] as const) {
      fs.writeFileSync(file(`${name}.html`), `<title>By ${name}</title>`);
      shell("links", `setsid ${open} 'file://${file(`${name}.html`)}' > ${file("opened")} 2>&1 &`);
      await one.sees(`By ${name}`, "opened");
    }
    await one.use("launch", { command: `xdg-open 'http://127.0.0.1:9/$HOME'` });
    await one.sees("127.0.0.1");
    const [shown, pid] = read("cache/roamspace/browser").trim().split(" ");
    assert.strictEqual(shown, `:${100 + n}`);
    assert.include(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"), `--user-data-dir=${file("browser")}`);
    assert.include(fs.readFileSync(`/proc/${pid}/cgroup`, "utf8"), `/screen-${n}.slice/`);
    await one.end();
  });
});

describe.skipIf(!able)("a screen whose agent is away", { timeout: 300_000 }, () => {
  beforeAll(async () => {
    await stop();
    await serve();
  });

  it("waits for the agent, and gives it back with its programs", async () => {
    const one = agent("away");
    await keys(one, "stays");
    const [shown, info] = [await one.display(), await one.use("screen_info")];
    assert.strictEqual(shell("away", "echo $DISPLAY"), shown);
    await one.end();
    await until(() => list().includes("waits for its agent"));
    // Its shells would start something on a screen that can go any moment.
    assert.strictEqual(shell("away", "echo $DISPLAY"), "");
    // The user goes on there, and the agent that comes back waits for them.
    await click(info);
    const back = agent("away");
    assert.strictEqual(await back.display(), shown);
    assert.include((await back.ask("key", { keys: "a" })).content[0]!.text, "The user is using your screen now.");
    assert.include(await back.use("windows"), "stays");
    assert.strictEqual(shell("away", "echo $DISPLAY"), shown);
    assert.notInclude(list(), "waits");
    await back.end();
  });

  it("gives each session of OpenCode its own, although they share the tools", async () => {
    const tools = agent("");
    const display = async (session: string) => /DISPLAY=(:\d+)/u.exec((await tools.ask("screen_info", {}, { "ai.opencode/sessionID": session })).content[0]!.text)![1]!;
    const [one, two] = await Promise.all([display("ses_one"), display("ses_two")]);
    assert.notStrictEqual(one, two);
    assert.strictEqual(await display("ses_one"), one);
    assert.strictEqual(sh("echo $DISPLAY", { OPENCODE_SESSION_ID: "ses_two" }), two);
    // The turn of one is over, and it goes on later. The other still works.
    sh("screens away ses_one");
    await until(() => list().split("\n").some((line) => line.includes("waits") && line.includes(one)), list);
    assert.isFalse(list().split("\n").some((line) => line.includes("waits") && line.includes(two)));
    assert.strictEqual(await display("ses_one"), one);
    assert.isFalse(list().split("\n").some((line) => line.includes("waits") && line.includes(one)));
    await tools.end();
    await until(() => list().split("\n").filter((line) => line.includes("waits") && [one, two].some((its) => line.includes(its))).length === 2, list);
  });

  it("fills in a login in a browser that is open already, only on the page that it is for", async () => {
    const form = `<meta charset=utf-8><title>Sign in</title><form method=post><input type=password aria-hidden=true style="opacity:0"><input name=user type=email><input name=password type=password><button type=button>Show</button><br><button type=button id=go aria-disabled=true style="width:300px">Go</button></form>
<script>document.forms[0].oninput = () => setTimeout(() => { go.ariaDisabled = "false" }, 200); go.onclick = () => go.ariaDisabled === "true" || document.forms[0].submit()</script>`;
    const code = `<meta charset=utf-8><title>Code</title><form method=post>${"<input name=code maxlength=1>".repeat(6)}<button>Go</button></form><script>document.forms[0].oninput = () => [...document.querySelectorAll("input")].every((one) => one.value) && document.forms[0].requestSubmit()</script>`;
    const site = spawn("node", ["-e", `const [form, code] = ${JSON.stringify([form, code])}; let codes = 0; require("http").createServer(async (asked, answer) => { let text = ""; for await (const part of asked) text += part; const all = new URLSearchParams(text); answer.setHeader("content-type", "text/html"); answer.end(all.has("password") ? code.replace("Code", "Code for " + all.get("user") + " " + all.get("password")) : all.has("code") ? "<title>Welcome " + all.getAll("code").join("") + ", code " + (codes += 1) + "</title>" : form); }).listen(0, "127.0.0.1", function () { console.log(this.address().port) })`], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const port = await new Promise<string>((resolve) => site.stdout!.once("data", (data) => resolve(`${data}`.trim())));
      const one = agent("sign-in");
      const screen = Number((await one.display()).slice(2));
      const fill = (question: object) => JSON.parse(sh(`/opt/roamspace/lib/fill ask ${screen} <<'E'\n${JSON.stringify(question)}\nE`));
      await one.use("open_url", { url: `http://127.0.0.1:${port}/` });
      await one.sees("Sign in");
      const page = fill({ op: "look" });
      assert.deepInclude(page, { origin: `http://127.0.0.1:${port}`, has: ["user", "password"] });
      const values = { user: "robin@mail.example", password: "p@ß'1", code: "123456" };
      assert.include(fill({ op: "fill", origin: "https://other.example", document: page.document, values }).error, "Another page");
      assert.deepInclude(fill({ op: "fill", origin: page.origin, document: page.document, values }), { filled: ["user", "password"], sent: true });
      await one.sees("Code for robin@mail.example p@ß'1");
      // A browser of a test has the extension too, and does not get in between.
      const other = spawn("/usr/bin/google-chrome-stable", ["--headless=new", "--no-sandbox", `--user-data-dir=${file("other")}`, "--remote-debugging-port=0", "about:blank"], { stdio: "ignore", env: { ...env, DISPLAY: await one.display() } as NodeJS.ProcessEnv });
      agents.add(other);
      await until(() => Number(sh("pgrep -fc '[f]ill chrome-extension:'")) > 1);
      // That page is gone.
      assert.property(fill({ op: "fill", origin: page.origin, document: page.document, values }), "error");
      const next = fill({ op: "look" });
      assert.deepStrictEqual(next.has, ["code"]);
      assert.isTrue(fill({ op: "fill", origin: next.origin, document: next.document, values }).sent);
      await one.sees("Welcome 123456, code 1");
      await one.end();
    } finally {
      site.kill();
    }
  });

  it("knows a user name from a code, and leaves out fields that are hidden or read-only", async () => {
    // As on sso.redhat.com on 1 January 2027: one page with both steps, of which one is hidden.
    const steps = `<!doctype html><meta charset=utf-8><title>Step one</title><style>form{width:450px}input{width:400px;height:36px}.off{visibility:hidden}</style>
<form id=one><label for=username-verification>Red Hat login</label><input type=text id=username-verification name=username required><button>Next</button></form>
<form id=two class=off><label for=username>Red Hat login</label><input type=text id=username name=username readonly><label for=password>Password</label><input type=password id=password name=password><button>Log in</button></form>
<script>one.onsubmit = (event) => { event.preventDefault(); username.value = one.elements.username.value; one.className = "off"; two.className = ""; document.title = "Step two for " + username.value }</script>`;
    const field = (title: string, input: string, label = "") => `<!doctype html><meta charset=utf-8><title>${title}</title><form><label for=it>${label}</label><input id=it ${input}><button>Go</button></form>`;
    const pages: Record<string, string> = {
      "/steps": steps,
      "/otp": field("Page otp", "type=text name=otp", "Verification code"),
      "/email-code": field("Page email-code", "type=text name=email_code"),
      "/labelled": field("Page labelled", "type=text name=answer", "Verification code"),
      "/one-time": field("Page one-time", "type=text name=username autocomplete=one-time-code"),
    };
    const site = http.createServer((asked, answer) => void answer.setHeader("content-type", "text/html").end(pages[asked.url!] ?? ""));
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    try {
      const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
      const one = agent("fields");
      const screen = Number((await one.display()).slice(2));
      const fill = (question: object) => JSON.parse(sh(`/opt/roamspace/lib/fill ask ${screen} <<'E'\n${JSON.stringify(question)}\nE`));
      await one.use("open_url", { url: `${origin}/steps` });
      await one.sees("Step one");
      const page = fill({ op: "look" });
      assert.deepStrictEqual(page.has, ["user"]);
      assert.deepInclude(fill({ op: "fill", origin, document: page.document, values: { user: "robin" } }), { filled: ["user"], sent: true });
      await one.sees("Step two for robin");
      assert.deepStrictEqual(fill({ op: "look" }).has, ["password"]);
      for (const name of ["otp", "email-code", "labelled", "one-time"]) {
        await one.use("open_url", { url: `${origin}/${name}` });
        await one.sees(`Page ${name}`);
        assert.deepStrictEqual(fill({ op: "look" }).has, ["code"], name);
      }
      await one.end();
    } finally {
      site.closeAllConnections();
      site.close();
    }
  });

  it("gets a passkey from a website once the user approved that, and signs in with it", async () => {
    const site = await passkeySite(folder);
    const machine = service(file("asks-of"), (screen, question) => sh(`/opt/roamspace/lib/fill ask ${screen} <<'E'\n${question}\nE`));
    fs.mkdirSync(file("asks"));
    for (const side of ["in", "out"] as const) fs.symlinkSync(machine.folders[side], file(`asks/${side}`));
    try {
      const one = agent("passkey");
      const screen = Number((await one.display()).slice(2));
      await one.use("launch", { command: `AWAY_ASKS=${file("asks")} google-chrome --ozone-platform=x11 ${site.flags} ${site.url}` });
      await one.sees("Ready");
      const press = async (button: "add" | "use", then: string) => {
        const [x, y, width, height] = await one.place(" - Google Chrome");
        // The page is below the bars of the browser.
        await one.use("click", { x: x + (button === "add" ? 200 : 700), y: y + Math.min(height, 400) - 60 });
        await one.sees(then);
        assert.isAbove(width, 900);
      };
      const asks = await machine.ask({ ask: "secret-passkey", secret: "shop", site: "shop.example", screen });
      assert.include(asks, "Approve a new passkey for shop.example as shop (");
      machine.approve(asks);
      assert.include(await machine.ask({ ask: "secret-passkey", secret: "shop", site: "shop.example", screen }), "Now press the button to add a passkey");
      await press("add", "Added");
      const [login] = (await machine.logins()) as Login[];
      assert.deepInclude(login!.passkey, { rp: "shop.example", user: "cm9iaW4" });
      assert.include(await machine.ask({ ask: "sign-in", screen }), "shop has a passkey for shop.example, and it is ready.");
      await press("use", "Welcome");
      // A second one was not approved.
      await press("add", "NotAllowedError");
      await one.end();
    } finally {
      machine.close();
      site.close();
    }
  });

  it("gives the browser with the sign-ins to an agent that needs it, unless the user is busy there", async () => {
    // An earlier test can have left one open, which still writes there. It and its helpers hold this lock until they end.
    const [, left] = read("cache/roamspace/browser").trim().split(" ");
    if (left !== undefined && runs(left)) process.kill(Number(left), "SIGINT");
    sh(`flock --timeout 240 ${file("cache/roamspace/browser")} true`);
    fs.rmSync(file("browser"), { recursive: true, force: true });
    const site = spawn("node", ["-e", `require("http").createServer((asked, answer) => { const who = new URL(asked.url, "http://x").searchParams.get("who"); if (who) answer.setHeader("set-cookie", "who=" + who + "; Max-Age=99999"); answer.setHeader("content-type", "text/html"); answer.end("<title>Knows " + (asked.headers.cookie || "nobody") + "</title>"); }).listen(0, "127.0.0.1", function () { console.log(this.address().port) })`], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const port = await new Promise<string>((resolve) => site.stdout!.once("data", (data) => resolve(`${data}`.trim())));
      const url = `http://127.0.0.1:${port}/`;
      const one = agent("signs-in");
      await one.use("open_url", { url: `${url}?who=user` });
      await one.sees("Knows nobody");
      const info = await one.use("screen_info");
      await one.end();
      await until(() => list().includes("waits"));
      await click(info);
      const two = agent("comes-second");
      assert.include(await two.use("open_url", { url }), "you have a copy");
      await two.sees("Knows");
      await two.end();
      await new Promise((resolve) => setTimeout(resolve, BUSY * 1000 + 500)); // now they are not busy there anymore
      const three = agent("comes-third");
      assert.notInclude(await three.use("open_url", { url }), "copy");
      await three.sees("Knows who=user");
      // The first one hears why its page is gone.
      const back = agent("signs-in");
      assert.include((await back.ask("windows")).content[0]!.text, "another agent needed the browser");
      assert.strictEqual(await back.use("windows"), "There are no windows.");
      await Promise.all([three.end(), back.end()]);
    } finally {
      site.kill();
    }
  });

  it("goes when its time is over, with what the agent's shell started on it and nothing else", async () => {
    await stop();
    await serve({ SCREENS_KEEP: "3" });
    const one = agent("sweep");
    const shown = await one.display();
    const other = agent("other");
    await other.use("screen_info");
    const start = (session: string, name: string, command: string, more = "") => {
      shell(session, `${more} setsid bash -c 'echo $$ > ${file(name)}; ${command}' > /dev/null 2>&1 &`);
      return file(name);
    };
    const window = (title: string, geometry = "300x100+0+0") => `python3 ${file("keys.py")} ${title} ${geometry} /dev/null`;
    start("sweep", "window", `exec ${window("mine")}`);
    // It starts again each time.
    start("sweep", "loop", `while :; do ${window("loop")}; done`);
    // A server has the DISPLAY of the agent too, but shows nothing.
    start("sweep", "server", "exec sleep 300");
    // Another session, and nobody's.
    start("other", "theirs", `exec ${window("theirs")}`, `DISPLAY=${shown}`);
    // An agent that this one started, and its window.
    fs.writeFileSync(file("bin/codex"), "#!/bin/bash\n\"$@\" &\nwait\nsleep 300\n", { mode: 0o755 });
    start("sweep", "nested", `exec ${file("bin/codex")} ${window("nested")}`);
    for (const title of ["mine", "loop", "theirs", "nested"]) await one.sees(title);
    // One on the screen that does not want to end does not keep it for long.
    await one.use("launch", { command: "trap '' TERM; sleep 300" });
    const pid = (name: string) => read(name).trim();
    assert.strictEqual(sh(`tr '\\0' '\\n' < /proc/${pid("server")}/environ | grep ^DISPLAY`), `DISPLAY=${shown}`);
    // It ends these three, and leaves the others alone. Those lose their screen, and end by that if they have a window.
    const [again] = sh(`pgrep -P ${pid("loop")}`).split("\n");
    assert.strictEqual(python(`print(*sorted(screens.shown_from_shell(${Number(shown.slice(2))}, "sweep")))`), [pid("window"), pid("loop"), again].map(Number).sort((x, y) => x - y).join(" "));
    await one.end();
    const began = Date.now();
    await until(() => !list().split("\n").some((line) => line.includes(shown)), list);
    assert.isBelow(Date.now() - began, 60_000);
    assert.deepStrictEqual(["window", "loop"].filter((name) => runs(pid(name))), []);
    assert.isTrue(runs(pid("server")) && runs(pid("nested")));
    assert.include(list(), "\t", "the other one is still there");
    // Who comes back later hears it.
    const back = agent("sweep");
    assert.include((await back.ask("screen_info")).content[0]!.text, "Your screen was gone");
    for (const name of ["server", "nested"]) sh(`pkill -KILL -s ${pid(name)}`);
    await Promise.all([back.end(), other.end()]);
  });

  it("waits with at most three", async () => {
    await stop();
    await serve();
    const shown: string[] = [];
    for (const name of ["a", "b", "c", "d"]) {
      const one = agent(`most-${name}`);
      shown.push(await one.display());
      await one.end();
    }
    await until(() => list().split("\n").length === 3 && !list().includes(shown[0]!), list);
    assert.strictEqual(list().split("\n").filter((line) => line.includes("waits")).length, 3);
    // An agent without a name cannot come back.
    const nobody = agent("");
    await nobody.use("screen_info");
    await nobody.end();
    await until(() => list().split("\n").length === 3);
  });
});

describe.skipIf(!able)("the pages for a person", { timeout: 300_000 }, () => {
  // Otherwise the screen of the test before waits for its agent, and keeps the browser: someone was just busy there.
  beforeEach(async () => {
    await stop();
    await serve();
  });

  it("give a phone what a desktop needs, and what someone copies there", async () => {
    const one = agent("phone");
    await one.use("open_url", { url: `file://${file("heard.html")}` });
    await one.sees("Empty");
    const user = await person(await addressOf(one), true);
    await user.shows(`document.querySelector("#screen canvas")?.width === 1440 && document.getElementById("status").textContent.startsWith("Pinch")`);
    assert.strictEqual(await user.run("isSecureContext"), false);
    const focused = () => user.run(`document.activeElement.id === "keys"`);
    await user.tap("#screen canvas");
    await one.sees("Heard a click.");
    assert.isFalse(await focused(), "a tap leaves the keyboard closed");
    await user.tap("#screen canvas", 700);
    await one.sees("Heard a right click.");
    // Less than what noVNC takes for a swipe.
    const from = await user.middle("#screen canvas");
    await user.touch("touchStart", from);
    for (let y = 8; y <= 40; y += 8) await user.touch("touchMove", { x: from.x, y: from.y - y });
    await user.touch("touchEnd");
    await one.sees("Heard a scroll.");
    await user.tap("#right");
    await user.tap("#screen canvas");
    await one.sees("Heard a right click.");

    await user.tap("#keys");
    assert.isTrue(await focused());
    await user.tap("[data-key$=ArrowLeft]");
    await one.sees("Heard ArrowLeft.");
    await user.ask("Input.insertText", { text: "z" });
    await one.sees("Heard z.");
    await user.tap("[data-key$=ShiftLeft]");
    await user.ask("Input.insertText", { text: "z" });
    await one.sees("Heard Z.");
    const control = "[data-key$=ControlLeft]";
    for (const letter of ["a", "c"]) {
      await user.tap(control);
      await user.ask("Input.insertText", { text: letter });
      await one.sees(`Heard Ctrl+${letter}.`);
      assert.strictEqual(await user.run(`document.querySelector("${control}").ariaPressed`), "false");
    }
    // As the keyboard of an Android phone does it.
    await user.tap(control);
    await user.ask("Input.imeSetComposition", { text: "b", selectionStart: 1, selectionEnd: 1 });
    await one.sees("Heard Ctrl+b.");
    await user.shows(`!document.getElementById("copied").hidden`);
    await user.run(`addEventListener("copy", () => { window.took = document.activeElement.value }, true)`);
    await user.tap("#copied");
    await user.shows(`window.took?.trim() === "Words to copy"`);
    assert.isTrue(await user.run(`document.getElementById("copied").hidden`));
    assert.isTrue(await focused());
    await user.tap("#keys");
    assert.isFalse(await focused());

    const wide = () => user.run(`document.querySelector("#screen canvas").getBoundingClientRect().width`);
    assert.approximately(await wide(), 390, 1);
    await user.tap("#zoom");
    await user.shows(`document.querySelector("#screen canvas").getBoundingClientRect().width > 1000`);
    await user.tap("#zoom");
    await user.shows(`document.querySelector("#screen canvas").getBoundingClientRect().width < 400`);
    await Promise.all([user.end(), one.end()]);
  });

  it("say when a sign-in is temporary, and give someone with a mouse no bar", async () => {
    const [one, two] = [agent("keeps"), agent("copies")];
    assert.notInclude(await one.use("open_url", { url: `file://${file("heard.html")}` }), "copy");
    await one.sees("Empty");
    assert.include(await two.use("open_url", { url: `file://${file("heard.html")}` }), "you have a copy");
    const [keeps, copies] = await Promise.all([one, two].map(async (each) => person(await addressOf(each), false)));
    await copies!.shows(`document.getElementById("temporary")?.offsetHeight > 0`);
    await keeps!.shows(`document.getElementById("status")?.textContent === ""`);
    assert.isTrue(await keeps!.run(`document.getElementById("temporary").hidden`));
    assert.isFalse(await keeps!.run(`[...document.querySelectorAll("#bar button")].some((each) => each.offsetParent !== null)`));
    assert.strictEqual(await keeps!.run(`document.getElementById("view").clientHeight`), 760);
    await Promise.all([keeps!.end(), copies!.end(), one.end(), two.end()]);
  });

  it("show all screens on the main one, which opens them", async () => {
    await stop();
    // As T3 Code has them.
    const db = new DatabaseSync(file("threads.sqlite"));
    db.exec(`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, title TEXT);
      CREATE TABLE orchestration_v2_projection_provider_threads (thread_id TEXT, updated_at TEXT, payload_json TEXT);
      INSERT INTO orchestration_v2_projection_threads VALUES ('a', 'New thread'), ('b', 'Another one');
      INSERT INTO orchestration_v2_projection_provider_threads VALUES ('a', '1', '{"nativeThreadRef":{"nativeId":"first"}}'), ('b', '1', '{"nativeThreadRef":{"nativeId":"other"}}')`);
    const rename = (title: string) => db.prepare("UPDATE orchestration_v2_projection_threads SET title = ? WHERE thread_id = 'a'").run(title);
    await serve({ SCREENS_KEEP: "0", SCREENS_THREADS: file("threads.sqlite") });
    const one = agent("first");
    const first = await addressOf(one);
    const [, main] = /^Main screen: http:\/\/[^/]+(\/\d+#\w{8})$/mu.exec(sh("screens main"))!;
    const user = await person(main!, true);
    const shown = `[...document.querySelectorAll("main a")].map((link) => link.getAttribute("href")).sort().join(" ")`;
    await user.shows(`${shown} === "${first}" && document.querySelector("main canvas")?.width === 1440`);
    const names = `[...document.querySelectorAll("main a span")].map((name) => name.textContent.replace(/^Screen \\d+, /, "")).sort().join("|")`;
    await user.shows(`${names} === "New thread"`);
    rename(`Fix\u001b[2J the\nlogin ${"x".repeat(60)}`);
    await user.shows(`${names} === "Fix [2J the login ${"x".repeat(41)}…"`);
    rename("Fix the login");
    const two = agent("second");
    const second = await addressOf(two);
    await user.shows(`${shown} === "${[first, second].sort().join(" ")}"`);
    // The second has no thread.
    await user.shows(`${names} === "${["Fix the login", path.basename(folder)].sort().join("|")}"`);
    db.close();
    await one.end();
    await user.shows(`${shown} === "${second}"`);
    await user.tap("main a div");
    await user.shows(`location.pathname + location.hash === "${second}" && document.getElementById("status")?.textContent.startsWith("Pinch")`);
    // Only its own password opens each.
    const about = async (page: string, authorization: string) => (await fetch(`http://127.0.0.1:${PAGES}${page.split("#")[0]}/about`, { headers: { authorization } })).status;
    assert.deepStrictEqual(await Promise.all([about(main!, main!.split("#")[1]!), about(main!, second.split("#")[1]!), about(second, main!.split("#")[1]!), about(second, "")]), [200, 403, 403, 403]);
    await Promise.all([user.end(), two.end()]);
  });
});
