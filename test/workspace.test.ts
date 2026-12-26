/**
 * What agents get in a real workspace container: they are root in it, what they change stays, and each has a screen. And
 * what they do not get: anything of the machine around it.
 * test/compat.sh runs this with the image it built. Without one, there is nothing to test.
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeAsks } from "../src/asks.ts";
import { answerSaved } from "../src/saved.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";

const IMAGE = process.env.LENT_IMAGE;
const [engine = "docker", ...prefix] = (process.env.LENT_ENGINE ?? "docker").split(" ");
const ID = "0e57ed00-0000-4000-8000-000000000001";
const NAME = `roamspace-${ID}`;
const user = `${process.getuid!()}:${process.getgid!()}`;

describe.skipIf(IMAGE === undefined)("a workspace", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-"));
  const state = path.join(folder, "state");
  const asks = makeAsks(path.join(folder, "asks"));
  const use = <A, E>(what: (containers: WorkspaceContainers.WorkspaceContainers["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const built = yield* Layer.build(
            WorkspaceContainers.layer({
              engine: [engine, ...prefix],
              dns: [],
              loginFile: path.join(folder, "login.env"),
              asks,
              buildDir: folder,
              helperDir: folder,
              user,
            }),
          );
          return yield* what(Context.get(built, WorkspaceContainers.WorkspaceContainers));
        }),
      ).pipe(Effect.provide(Layer.provideMerge(ProcessRunner.layer, NodeServices.layer))),
    );
  const inside = (...args: string[]) => {
    const { stdout, stderr, status } = spawnSync(engine, [...prefix, "exec", NAME, ...args], { encoding: "utf8" });
    return { out: stdout.trim(), errors: stderr.trim(), status };
  };
  const sh = (script: string) => inside("bash", "-c", script).out;
  const until = async (seconds: number, done: () => boolean) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; ) {
      if (done()) return true;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
  };
  /** What Claude Code and Codex do. */
  const agent = (session = "") => {
    const child = spawn(engine, [...prefix, "exec", "-i", "-e", `CLAUDE_CODE_SESSION_ID=${session}`, NAME, "screens", "tools"], { stdio: ["pipe", "pipe", "inherit"] });
    const waiting = new Map<number, (answer: any) => void>();
    readline.createInterface(child.stdout).on("line", (line) => {
      const answer = JSON.parse(line);
      waiting.get(answer.id)!(answer.result);
    });
    let last = 0;
    const ask = (method: string, params: object = {}) =>
      new Promise<any>((resolve) => {
        waiting.set((last += 1), resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: last, method, params })}\n`);
      });
    const use = async (name: string, given: object = {}) => {
      const { content, isError } = await ask("tools/call", { name, arguments: given });
      assert.isUndefined(isError, JSON.stringify(content));
      return content[0] as { type: string; text: string; data: string };
    };
    return { ask, use, end: () => child.stdin.end(), child };
  };

  const shows = async (one: ReturnType<typeof agent>, title: string) => {
    let last = "";
    for (let tries = 0; tries < 80 && !last.includes(title); tries += 1) {
      await one.use("wait", { seconds: 0.25 });
      last = (await one.use("windows")).text;
    }
    assert.include(last, title);
  };

  const launch = async () => {
    if (inside("true").status === 0) await use((containers) => containers.keepChanges(ID));
    await use((containers) => containers.launch({ id: ID, name: "demo", image: IMAGE!, directory: state, docker: false }));
    // At once, and not only when all packages are back.
    assert.strictEqual(sh("touch /state/cache/mine /state/cache/roamspace/mine && echo yes"), "yes");
    assert.isTrue(await until(60, () => sh("[ -e /run/roamspace/installed ] && echo yes") === "yes"), sh("cat /var/log/roamspace.log"));
  };

  beforeAll(async () => {
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(folder, "login.env"), "");
    await launch();
  }, 180_000);
  afterAll(async () => {
    await use((containers) => containers.stop(ID));
    fs.rmSync(folder, { recursive: true, force: true });
  }, 60_000);

  it("lets an agent do what it can on a computer of its own", { timeout: 240_000 }, () => {
    const works = (what: string) => {
      const { status, out, errors } = inside("timeout", "100", "bash", "-c", what);
      assert.strictEqual(status, 0, `${what}\n${out.slice(-300)}\n${errors.slice(-500)}`);
      return out;
    };
    assert.strictEqual(works("sudo id -u; id -un; sudo sh -c 'echo x > /etc/x && echo x > /usr/bin/x && rm /etc/x /usr/bin/x'; sudo node -p 1"), "0\nt3\n1");
    // With and without sudo, from nothing, and with a user of its own.
    assert.include(works("apt-cache search '^graphviz$'"), "graphviz");
    works("apt-get install -y sl && ls /usr/games/sl && sudo apt-get install -y cowsay && ls /usr/games/cowsay");
    works("sudo apt-get install -y redis-tools dnsmasq-base && id -u dnsmasq 2> /dev/null || id -u messagebus");
    works("pip install --quiet pyfiglet && python3 -c 'import pyfiglet, yaml, PIL, websockets, pyatspi'");
    works("ping -c1 127.0.0.1 && sudo timeout 2 python3 -c 'import socket; socket.create_server((\"\", 80))'");
    works("sleep 20 & timeout 2 sudo strace -p $! ; [ $? = 124 ]");
    // The usual ways to start a database.
    works("d=$(mktemp -d) && initdb -D $d/pg -U postgres -A trust > /dev/null && pg_ctl -w -D $d/pg -l $d/log start && psql -U postgres -h /var/run/postgresql -c 'select 1' && pg_ctl -D $d/pg stop");
    works("sudo service redis-server start && timeout 10 bash -c 'until redis-cli ping 2> /dev/null; do sleep 0.1; done' && systemctl is-active redis-server && sudo systemctl stop redis-server");
    works("systemctl --user is-active screens.service && systemd-run --user --quiet --wait --collect true");
    // The browser has its own sandbox, also under the name that Playwright looks for.
    for (const browser of ["google-chrome", "chromium", "google-chrome-stable", "/opt/google/chrome/chrome"])
      assert.include(works(`${browser} --headless --user-data-dir=$(mktemp -d) --dump-dom 'data:text/html,<h1>hi</h1>' 2> /dev/null`), "<h1>hi</h1>");
    works("unshare -Ur chroot / true");
    // What people type on Ubuntu, and what a large file needs.
    works("magick -size 9x9 xc:red /tmp/red.png && identify /tmp/red.png && stat --version | grep -q GNU && [ $(stat -f -c %T /tmp) != tmpfs ]");
    works("d=$(mktemp -d) && cd $d && npm init -y > /dev/null && pnpm add -g cowsay && cowsay hi && go version && bun --version");
    // A command over SSH starts with nothing of the workspace. This is how Tailscale starts one.
    assert.strictEqual(works("env -i HOME=/state/home USER=t3 SSH_CLIENT='100.1.1.1 1 22' SHELL=/bin/bash bash -c 'echo $CLAUDE_CONFIG_DIR; command -v away; echo $PATH | cut -d: -f1'"), "/state/claude\n/usr/local/bin/away\n/state/home/.local/bin");
    works("workspace-doctor");
  });

  it("says what to do about a command that is not there, and installs well-known ones", { timeout: 120_000 }, () => {
    const none = inside("bash", "-c", "nosuchcommand; echo $?; dot -V; echo $?");
    assert.strictEqual(none.out, "127\n127");
    assert.include(none.errors, "Ubuntu has no such command");
    assert.include(none.errors, "apt-get install -y graphviz");
    const known = inside("bash", "-c", "kubectl version --client; echo $?; sh -c 'kubectl version --client'");
    assert.match(known.out, /^Client Version: .*\n(?:.*\n)*0\nClient Version/u, known.errors);
    assert.include(known.errors, "mise use -g kubectl@latest");
    // Many scripts only look what is there.
    assert.strictEqual(sh("echo 'restic version 2> /dev/null; echo $?' > /tmp/look.sh; bash /tmp/look.sh; ls /state/mise/shims | grep -c restic"), "127\n0");
  });

  it("lets an agent save, and get back what it deleted", { timeout: 60_000 }, async () => {
    const save = { id: "ab".repeat(32), at: Date.now(), kind: "folder", size: 0, changed: "" } as const;
    const ports: Parameters<typeof answerSaved>[0] = {
      workspaces: {
        status: () => Effect.succeed({ owned: true, record: { state: "active" } } as never),
        history: () => Effect.die("not asked for"),
        bring: ({ file, directory }) =>
          Effect.sync(() => {
            fs.mkdirSync(path.join(directory, path.basename(file)));
            fs.writeFileSync(path.join(directory, path.basename(file), "a"), "back", { mode: 0o600 });
            return save;
          }),
      },
      save: () => Effect.succeed({ until: Date.now(), problem: null, without: null, save: save.id }),
      out: (name) => asks.folders(name).out,
    };
    const script = "mkdir -p /state/workspaces/saved && cd /state/workspaces/saved && workspace-save && workspace-restore gone && cat gone/a && sudo $(command -v workspace-restore) by-root && stat -c %U by-root/a";
    const child = spawn(engine, [...prefix, "exec", NAME, "bash", "-c", script], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    let code: number | null | undefined;
    child.on("close", (ended) => (code = ended));
    while (code === undefined) {
      for (const { id, ask } of Effect.runSync(asks.take("demo", Date.now())))
        await Effect.runPromise(answerSaved(ports, "demo", id, ask!, (answer) => asks.answer("demo", id, answer)));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.strictEqual(code, 0, out);
    assert.match(out, /^Saved, with .* save abababab\.\nRestored gone from .*\nbackRestored by-root from .*\nt3\n$/u);
    assert.deepStrictEqual(fs.readdirSync(path.join(asks.folders("demo").out, "restored")), []);
  });

  it("gives an agent that is root nothing of the machine", () => {
    // T3 Code manages its agents in another way if it knows about systemd.
    const known = sh("tr '\\0' '\\n' < /proc/$(pgrep -f '^t3 serve' | head -1)/environ | cut -d= -f1").split("\n");
    assert.include(known, "T3CODE_HOME");
    assert.notInclude(known, "XDG_RUNTIME_DIR");
    const [about] = JSON.parse(spawnSync(engine, [...prefix, "inspect", NAME], { encoding: "utf8" }).stdout);
    assert.strictEqual(about.HostConfig.CgroupnsMode ?? about.HostConfig.CgroupMode, "private");
    assert.strictEqual(about.HostConfig.Privileged, false);
    // SYS_ADMIN is bit 21, SYS_MODULE 16, SYS_RAWIO 17, SYS_BOOT 22 and SYS_TIME 25.
    const bounding = BigInt(`0x${sh("sudo grep CapBnd /proc/self/status | cut -f2")}`);
    for (const bit of [16n, 17n, 21n, 22n, 25n]) assert.strictEqual((bounding >> bit) & 1n, 0n, `capability ${bit}`);
    // The service writes its answers here. Whoever could put a link there, would choose where it writes.
    const out = "/run/away/out";
    for (const attack of [
      `mount -o remount,rw,bind ${out}; ln -s /etc/hostname ${out}/evil`,
      `umount ${out}; umount -l ${out}; ln -s /etc/hostname ${out}/evil`,
      `unshare -m mount -o remount,rw,bind ${out}; unshare -Urm sh -c 'mount -o remount,rw,bind ${out}; touch ${out}/evil'`,
      `mv /run/away /run/gone; nsenter -t 1 -m touch ${out}/evil`,
    ])
      inside("sudo", "sh", "-c", attack);
    assert.deepStrictEqual(fs.readdirSync(asks.folders("demo").out).filter((name) => name === "evil"), []);
    // By its number, it could delete the files of another workspace. And a save would miss a subvolume that it makes. Without
    // the filter, each of these is another error than EPERM.
    const call = (code: string) => inside("sudo", "python3", "-c", `import ctypes, os\nc = ctypes.CDLL(None, use_errno=True)\n${code}\nprint(ctypes.get_errno())`).out;
    for (const number of ["0x5000943F", "0xFFFFFFFF5000943F", "0x5000940E", "0x50009418", "0x50009401", "0x50009417"])
      assert.strictEqual(call(`c.syscall(ctypes.c_long(16), ctypes.c_long(os.open("/state", 0)), ctypes.c_ulong(${number}), ctypes.create_string_buffer(4096))`), "1", number);
    assert.strictEqual(call("c.syscall(ctypes.c_long(250), ctypes.c_long(0), ctypes.c_long(-4), ctypes.c_long(0))"), "38");
    if (!engine.includes("podman") && !prefix.includes("podman"))
      assert.include(inside("sudo", "python3", "-c", "import socket; socket.socket(socket.AF_PACKET, socket.SOCK_RAW)").errors, "PermissionError");
    for (const attack of ["mknod /tmp/disk b 8 0 && head -c1 /tmp/disk", "echo x > /proc/sys/kernel/core_pattern", "echo h > /proc/sysrq-trigger", "echo 1 > /sys/kernel/mm/ksm/run", "dmesg -C"])
      assert.notStrictEqual(inside("sudo", "sh", "-c", attack).status, 0, attack);
  });

  it("keeps what an agent changed in the system, also after a new start", { timeout: 300_000 }, async () => {
    const change = `
      echo setting > /etc/my-setting; mkdir -p /opt/mine && echo program > /opt/mine/program; chmod 751 /opt/mine/program
      printf '#!/bin/sh\\necho mine\\n' > /usr/local/bin/mine; chmod 755 /usr/local/bin/mine
      echo '# mine' >> /usr/local/lib/node_modules/npm/README.md; echo '# old' >> /usr/local/bin/away; chown -R t3 /usr/local/bin /opt; rm -r /usr/local/go/test; ln -s /tmp /usr/local/go/test; install -d -m 700 /opt/private
      echo secret > /state/workspaces/of-root; chmod 600 /state/workspaces/of-root
      apt-get install -y figlet dnsmasq-base && echo x > /etc/of-dnsmasq && chown dnsmasq /etc/of-dnsmasq`;
    assert.strictEqual(inside("sudo", "bash", "-c", change).status, 0);
    sh("echo 'touch /run/started' > /state/startup.sh");
    // Without waiting for it: a stop writes it down.
    await launch();
    assert.strictEqual(sh("cat /etc/my-setting; stat -c '%a %U' /opt/mine/program; mine; ls /run/started"), "setting\n751 t3\nmine\n/run/started");
    assert.strictEqual(sh("tail -1 /usr/local/lib/node_modules/npm/README.md; stat -c %a /opt/private; tail -1 /usr/local/bin/away | grep -c old; readlink /usr/local/go/test"), "# mine\n700\n0\n/tmp");
    assert.strictEqual(sh("command -v figlet; ls /usr/games/sl"), "/usr/bin/figlet\n/usr/games/sl");
    assert.include(sh("cat /state/packages"), "figlet");
    // Users of packages come back with them, and so do their files, also after a save in between.
    assert.strictEqual(sh("stat -c %U /etc/of-dnsmasq"), "dnsmasq");
    // A save reads the files as the workspace's user.
    assert.strictEqual(fs.readFileSync(path.join(state, "workspaces/of-root"), "utf8"), "secret\n");
    // Only what an agent changed is in there.
    const kept = sh("tar tf /state/system.tar").split("\n");
    assert.includeMembers(kept, ["etc/my-setting", "opt/mine/program", "usr/local/bin/mine"]);
    for (const name of ["etc/passwd", "etc/hosts", "usr/local/bin/away", "usr/local/bin/just", "usr/games/sl"]) assert.notInclude(kept, name);

    // A save asks for it first, so it has the last change too.
    sh("echo last | sudo tee /etc/my-last");
    await use((containers) => containers.keepChanges(ID));
    const tar = path.join(state, "system.tar");
    assert.include(spawnSync("tar", ["tf", tar], { encoding: "utf8" }).stdout, "etc/my-last");
    // Also what a root shell does that was there before, twice in one second, and with any name.
    const back = "p='/opt/a\\nb'; echo 1 > \"$p\"; echo one > /etc/my-last; /usr/local/lib/roamspace/as-root keep; echo two > /etc/my-last";
    assert.strictEqual(inside("sudo", "bash", "-c", back).status, 0);
    await use((containers) => containers.keepChanges(ID));
    assert.strictEqual(spawnSync("tar", ["xOf", tar, "etc/my-last"], { encoding: "utf8" }).stdout, "two\n");
    assert.include(spawnSync("tar", ["tf", tar, "--quoting-style=literal"], { encoding: "utf8" }).stdout, "opt/a\\nb\n");
    // Without a change since, it does nothing. If it cannot be written, the old one stays.
    const before = fs.statSync(tar).mtimeMs;
    await use((containers) => containers.keepChanges(ID));
    assert.strictEqual(fs.statSync(tar).mtimeMs, before);
    const full = "echo x > /etc/my-other; ulimit -f 1; trap '' XFSZ; /usr/local/lib/roamspace/as-root keep";
    assert.notStrictEqual(inside("sudo", "bash", "-c", full).status, 0);
    assert.include(spawnSync("tar", ["tf", tar], { encoding: "utf8" }).stdout, "etc/my-last");

    // What is removed stays away. The service that watches for it does this by itself.
    assert.strictEqual(inside("sudo", "bash", "-c", "rm /etc/my-setting; apt-get remove -y figlet").status, 0);
    assert.isTrue(await until(40, () => sh("grep -c figlet /state/packages; tar tf /state/system.tar | grep -c my-setting") === "0\n0"));
    await launch();
    assert.strictEqual(sh("ls /etc/my-setting; command -v figlet; mine"), "mine");

    // The way back after something broke.
    sh("touch /state/clean-system");
    await launch();
    assert.strictEqual(sh("command -v mine; ls /state/clean-system /etc/my-last; tail -1 /usr/local/lib/node_modules/npm/README.md | grep mine; ls /usr/games/sl"), "");
  });

  it("gives each agent a screen of its own, for as long as it is there", { timeout: 120_000 }, async () => {
    assert.isTrue(await until(20, () => inside("screens", "list").status === 0), sh("cat /tmp/session.log"));
    const [one, two] = [agent("session-one"), agent("session-two")];
    const { tools } = await one.ask("tools/list");
    assert.includeMembers(tools.map((tool: { name: string }) => tool.name), ["screenshot", "click", "type_text", "open_url"]);
    const screens = await Promise.all([one, two].map(async (each) => /DISPLAY=(:\d+)/u.exec((await each.use("screen_info")).text)![1]!));
    assert.deepStrictEqual([...screens].sort(), [":101", ":102"]);

    await Promise.all(
      [one, two].map(async (each, i) => {
        await each.use("launch", { command: `xterm -T mine${i} -e 'read -r x; echo "$x" > /tmp/typed${i}; sleep 1000'` });
        await shows(each, `mine${i}`);
        await each.use("wait", { seconds: 1 });
        await each.use("click", { x: 720, y: 450 });
        await each.use("type_text", { text: `agent ${i}, zoë\n` });
      }),
    );
    await until(10, () => sh("cat /tmp/typed0 /tmp/typed1").split("\n").length === 2);
    assert.strictEqual(sh("cat /tmp/typed0 /tmp/typed1"), "agent 0, zoë\nagent 1, zoë");
    // Its own shells find the screen, and no others do.
    const shell = (session: string) => inside("env", `CLAUDE_CODE_SESSION_ID=${session}`, "bash", "-c", "echo $DISPLAY").out;
    assert.deepStrictEqual([shell("session-one"), shell("session-two"), shell("session-three"), shell("../x")], [screens[0], screens[1], "", ""]);
    assert.strictEqual(sh("DISPLAY= CLAUDE_CODE_SESSION_ID=session-one CODEX_THREAD_ID=x bash -c 'echo $DISPLAY'"), screens[0]);
    // An agent that another one started gets its own, or none. What someone chose stays.
    const nested = (session: string) => sh(`CLAUDE_CODE_SESSION_ID=session-one bash -c 'CLAUDE_CODE_SESSION_ID=${session} bash -c "echo \\$DISPLAY"; true'`);
    assert.deepStrictEqual([nested("session-two"), nested("session-three")], [screens[1], ""]);
    assert.strictEqual(sh("DISPLAY=:7 CLAUDE_CODE_SESSION_ID=session-one bash -c 'echo $DISPLAY'"), ":7");
    // Something watches each screen, so that it stays fast.
    assert.isTrue(await until(10, () => sh("ss -Htn state established '( sport = :5911 or sport = :5912 )' | wc -l") === "2"));
    // A person can look at all of them from one place.
    const main = sh("screens main");
    assert.match(main, /^Main screen: http:\/\/localhost:5910\/41#[a-z2-9]{8}$/mu);
    assert.match(main, /^Screen 2, \S*: http:\/\/localhost:5910\/2#[a-z2-9]{8}$/mu);
    assert.include(sh("DISPLAY=:141 screens menu"), 'command>screens view 2<');
    assert.notInclude(sh("DISPLAY=:101 screens menu"), "screens view");
    // One who takes over finds a window back after minimizing it, and cannot scroll to an empty desktop.
    const see = (what: string) => sh(`DISPLAY=${screens[0]} ${what}`);
    assert.include(see("xprop -root _NET_NUMBER_OF_DESKTOPS"), "= 1");
    const state = () => see("xprop -id $(DISPLAY=" + screens[0] + " xdotool search --name '^mine0$' | tail -1) WM_STATE | grep -c Iconic");
    assert.isTrue(await until(10, () => see("xwininfo -root -tree | grep -c '1440x28'") !== "0"), see("xwininfo -root -tree"));
    await one.use("click", { x: 100, y: 886 });
    assert.isTrue(await until(5, () => state() === "1"), "the bar minimizes it");
    await one.use("click", { x: 100, y: 886 });
    assert.isTrue(await until(5, () => state() === "0"), "the bar brings it back");
    // Each has a browser of its own, also from a shell.
    sh(`for d in ${screens.join(" ")}; do DISPLAY=$d setsid google-chrome 'data:text/html,<title>Page'$d'</title>' > /dev/null 2>&1 & done`);
    await shows(one, `Page${screens[0]}`);
    await shows(two, `Page${screens[1]}`);
    assert.notInclude((await one.use("windows")).text, `Page${screens[1]}`);
    // Neither sees the other's.
    assert.notInclude((await one.use("windows")).text, "mine1");
    // A save freezes the workspace for a moment.
    await use((containers) => containers.pause(ID));
    await use((containers) => containers.unpause(ID));
    const image = Buffer.from((await one.use("screenshot")).data, "base64");
    assert.deepStrictEqual([image.subarray(1, 4).toString(), image.readUInt32BE(16), image.readUInt32BE(20)], ["PNG", 1440, 900]);

    await one.use("open_url", { url: "data:text/html,<title>A page</title><h1>Hello" });
    await shows(one, "A page");

    // Whoever watches needs the password: the only way in is number 2, which asks for it.
    const vnc = "import socket; s = socket.create_connection(('127.0.0.1', 5911)); s.recv(12); s.send(b'RFB 003.008\\n'); print(list(s.recv(9)))";
    assert.strictEqual(inside("python3", "-c", vnc).out, "[1, 2]");
    assert.strictEqual(sh("ss -Hltn 'sport >= 5900 and sport < 5960' | awk '{print $4}' | grep -vE '^(127.0.0.1|\\[::1\\]):'"), "");

    // The page to watch it on, for T3 Code's preview and for a browser on the tailnet.
    const [, page, password] = /with the path (\/\d+)#(\w{8}) /u.exec((await one.use("screen_info")).text)!;
    const get = (file: string) => sh(`curl -s --path-as-is -o /tmp/got -w '%{http_code}' http://127.0.0.1:5910${file}; head -c 9 /tmp/got`);
    assert.strictEqual(get(page!), "200<!doctype");
    assert.match(get("/novnc/core/rfb.js"), /^200/u);
    const outside = "../../lib/node_modules/corepack/dist/corepack.js";
    assert.strictEqual(inside("test", "-e", `/usr/local/share/novnc/${outside}`).status, 0);
    assert.match(get(`/novnc/${outside}`), /^404/u);
    const click = () => one.ask("tools/call", { name: "click", arguments: { x: 720, y: 450 } });

    // It leads to screens only, also when something else has such a port.
    sh("python3 -m http.server 5930 --bind 127.0.0.1 > /dev/null 2>&1 &");
    assert.strictEqual(sh("curl -s -o /dev/null -w '%{http_code}' -H 'Upgrade: websocket' -H 'Connection: Upgrade' -H 'Sec-WebSocket-Key: eA==' http://127.0.0.1:5910/20"), "404");
    // Without the password, nobody holds the agent back or keeps the user out, however often they try.
    const stranger = `(async () => { for (let i = 0; i < 8; i += 1) await new Promise((next) => {
      const s = new WebSocket("ws://127.0.0.1:5910${page}"); s.onclose = next;
      s.onmessage = () => { s.send("active wrong-one"); s.close(); }; }); console.log("done"); })()`;
    assert.strictEqual(inside("timeout", "20", "node", "-e", stranger).out, "done");
    assert.isUndefined((await click()).isError);

    // With it, someone uses the real page in a browser: they click, type, and paste.
    await one.use("launch", { command: "xterm -T theirs -geometry 80x24+300+200 -e 'cat > /tmp/theirs'" });
    await shows(one, "theirs");
    const user = `(async () => {
      const wait = (ms) => new Promise((next) => setTimeout(next, ms));
      let tab;
      for (let i = 0; i < 100 && !tab; i += 1, await wait(200)) tab = await fetch("http://127.0.0.1:9333/json").then((all) => all.json()).then((all) => all.find((each) => each.type === "page"), () => undefined);
      const s = new WebSocket(tab.webSocketDebuggerUrl); await new Promise((next) => { s.onopen = next; });
      let last = 0; const waiting = new Map();
      s.onmessage = ({ data }) => { const answer = JSON.parse(data); waiting.get(answer.id)?.(answer.result); };
      const ask = (method, params = {}) => new Promise((next) => { waiting.set((last += 1), next); s.send(JSON.stringify({ id: last, method, params })); });
      const run = async (expression) => (await ask("Runtime.evaluate", { expression, awaitPromise: true, userGesture: true })).result.value;
      const key = async (key, code, keyCode, more = {}) => { for (const type of ["rawKeyDown", "keyUp"]) await ask("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: keyCode, ...more, ...(type === "keyUp" ? { commands: [] } : {}) }); };
      await ask("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
      for (let i = 0; i < 100 && await run('document.getElementById("status")?.textContent') !== ""; i += 1) await wait(200);
      await wait(1000);
      const { x, y } = JSON.parse(await run('(() => { const at = document.querySelector("canvas").getBoundingClientRect(); return JSON.stringify({ x: at.x + at.width * 0.35, y: at.y + at.height * 0.35 }); })()'));
      await run("document.activeElement.blur()"); // they were somewhere else before
      for (const type of ["mousePressed", "mouseReleased"]) await ask("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      await wait(500);
      await ask("Input.insertText", { text: "typed é " });
      await run('navigator.clipboard.writeText("p\u00e4ss{}$ 1")');
      await ask("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, modifiers: 2, location: 1 });
      await key("v", "KeyV", 86, { modifiers: 2, commands: ["paste"] });
      await ask("Input.dispatchKeyEvent", { type: "keyUp", key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, location: 1 });
      await wait(300);
      await key("Enter", "Enter", 13);
      console.log("done"); process.exit();
    })()`;
    sh(`chromium --headless --no-sandbox --user-data-dir=/tmp/user --remote-debugging-port=9333 --window-size=1000,700 'http://127.0.0.1:5910${page}#${password}' > /tmp/user.log 2>&1 &`);
    assert.strictEqual(inside("timeout", "60", "node", "-e", user).out, "done", sh("tail -5 /tmp/user.log"));
    const stopped = await click();
    assert.isTrue(stopped.isError);
    assert.include(stopped.content[0].text, "The user is using your screen now.");
    assert.isTrue((await one.ask("tools/call", { name: "launch", arguments: { command: "xterm -T late" } })).isError);
    assert.include((await one.use("wait", { seconds: 0 })).text, "The user is using your screen");
    // It can still look, and the other agent notices nothing.
    assert.strictEqual((await one.use("screenshot")).type, "image");
    await two.use("click", { x: 720, y: 450 });
    assert.strictEqual(sh("cat /tmp/theirs"), "typed é päss{}$ 1");
    // The page is still open, but nobody uses it.
    await one.use("wait", { seconds: 11 });
    assert.strictEqual((await one.use("wait", { seconds: 0 })).text, "ok");
    await one.use("click", { x: 720, y: 450 });
    sh("pkill -f 'user-data-dir=/tmp/user'");
    // Who takes over while it types does not get the rest of the text.
    const typing = one.ask("tools/call", { name: "type_text", arguments: { text: "a".repeat(2000) } });
    await new Promise((resolve) => setTimeout(resolve, 1000));
    inside("timeout", "20", "node", "-e", `const s = new WebSocket("ws://127.0.0.1:5910${page}"); s.onopen = () => { s.send("active ${password}"); s.close(); };`);
    assert.match((await typing).content[0].text, /The user is using your screen now\..* Only the first \d+ of 2000 characters are typed\./u);

    // A program that uses too much memory ends alone.
    const cap = "cat /sys/fs/cgroup/session/screen.slice/screen-1.slice/memory.max";
    assert.strictEqual(sh(cap), String(6 * 1024 ** 3));

    // What an agent started from its own shell also loses its screen, and nothing else is touched.
    sh(`DISPLAY=${screens[0]} setsid xterm -T shell > /dev/null 2>&1 & DISPLAY=${screens[0]} setsid sleep 1234 > /dev/null 2>&1 &`);
    assert.isTrue(await until(10, () => sh("pgrep -fc 'xterm -T shell$'") === "1"));
    one.end();
    assert.isTrue(await until(20, () => sh("screens list | wc -l") === "1"), sh("screens list"));
    // When the service restarts, the other one hears that its programs are gone.
    sh("pkill -f 'screens serve'");
    const { content } = await two.ask("tools/call", { name: "windows", arguments: {} });
    assert.include(content[0].text, "Your screen was gone");
    assert.strictEqual((await two.use("windows")).text, "There are no windows.");
    const { content: empty } = await two.ask("tools/call", { name: "screenshot", arguments: {} });
    assert.deepStrictEqual(empty.map(({ type }: { type: string }) => type), ["image", "text"]);
    await two.use("launch", { command: "xterm -T mine1" });
    await shows(two, "mine1");
    assert.isTrue(await until(10, () => sh("pgrep -fc 'xterm -T shell$'; pgrep -fc 'sleep 1234$'") === "0\n1"));
    assert.strictEqual(sh("pgrep -fc -- '--user-data-dir=(/state/browser|/state/cache/screens/[0-9]+)( |$)'"), "0");
    assert.include((await two.use("windows")).text, "mine1");
    two.child.kill("SIGKILL");
    sh("pkill -KILL -f 'screens tools'");
    assert.isTrue(await until(20, () => sh("screens list | wc -l; pgrep -c Xtigervnc") === "0\n0"), sh("screens list; ps -eo args"));
  });

  it("keeps the sign-ins of the browser on a screen, and gives a second agent a copy", { timeout: 180_000 }, async () => {
    // A site that knows who was there before.
    const site = `require("http").createServer((asked, answer) => { const who = new URL(asked.url, "http://x").searchParams.get("who"); if (who) answer.setHeader("set-cookie", "who=" + who + "; Max-Age=99999"); answer.setHeader("content-type", "text/html"); answer.end("<title>Site knows " + (asked.headers.cookie || "nobody") + "</title>"); }).listen(4567)`;
    sh(`setsid node -e '${site}' > /dev/null 2>&1 &`);
    const url = "http://127.0.0.1:4567/";
    const gone = () => until(30, () => sh("screens list | wc -l") === "0");

    const first = agent("first");
    assert.notInclude((await first.use("open_url", { url: `${url}?who=user` })).text, "copy");
    await shows(first, "Site knows nobody");
    first.end();
    // It ended at once after the sign-in, so this also checks that the browser had time to write that down.
    assert.isTrue(await gone());

    // As after a start on another machine: there is no cache, and the lock of the browser names the first one.
    assert.strictEqual(sh("[ -n \"$(ls /state/cache/browser)\" ] && rm -rf /state/cache/browser && ln -sfn other-machine-1 /state/browser/SingletonLock && echo yes"), "yes");
    const second = agent("second");
    assert.notInclude((await second.use("open_url", { url })).text, "copy");
    await shows(second, "Site knows who=user");
    // Another page of the same agent, also from its shell, is in the same browser.
    sh(`CLAUDE_CODE_SESSION_ID=second bash -c 'setsid google-chrome "data:text/html,<title>From a shell</title>" > /dev/null 2>&1 &'`);
    await shows(second, "From a shell");

    const third = agent("third");
    assert.include((await third.use("open_url", { url })).text, "you have a copy");
    await shows(third, "Site knows who=user");
    // Their pages do not get mixed up.
    await third.use("open_url", { url: "data:text/html,<title>Only of the third</title>" });
    await shows(third, "Only of the third");
    assert.notInclude((await second.use("windows")).text, "Only of the third");
    for (const one of [third, second]) one.end();
    assert.isTrue(await gone());
    assert.strictEqual(sh("ls /state/cache/screens | wc -l; ls /state/browser | grep -c Default; pkill -f 4567"), "0\n1");
  });

  it("goes on with an agent's services after a start, keeps what a job printed, and tells the agent", { timeout: 180_000 }, async () => {
    const news = (id: string, source: string) =>
      sh(`echo '{"session_id":"${id}","source":"${source}"}' | /usr/local/lib/roamspace/news`);
    const [here, later] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
    assert.strictEqual(news(here, "startup"), "");
    assert.strictEqual(news(here, "resume"), "", "nothing happened since");

    // Its program is a package, which is only back some time after the start.
    sh(`apt-get install -y cowsay && mkdir -p ~/.config/systemd/user && printf '[Service]\\nExecStart=/bin/sh -c "/usr/games/cowsay began && exec sleep 9999"\\nStandardOutput=append:/state/logs/mine.log\\n[Install]\\nWantedBy=default.target\\n' > ~/.config/systemd/user/mine.service && mkdir -p /state/logs && systemctl --user daemon-reload && systemctl --user enable --now mine`);
    assert.strictEqual(sh("systemctl --user is-active mine; grep -c began /state/logs/mine.log"), "active\n1");
    // Its command is cut off, and the job is not.
    const job = inside("bash", "-c", "timeout 1 bash -c 'systemd-run --user --unit=convert -d -E PATH bash -c \"echo one; sleep 3; echo two >&2; exit 4\"; sleep 9'");
    assert.include(job.errors, "/state/logs/convert.log");
    assert.isTrue(await until(15, () => sh("grep -c Ended /state/logs/convert.log") === "1"));
    assert.match(sh("cat /state/logs/convert.log"), /^one\ntwo\nEnded: exit-code, exit code 4, at /u);
    // The same name again, although that one failed, and one with a slash.
    assert.strictEqual(inside("bash", "-c", "systemd-run --user --unit=convert true && systemd-run --user --unit=a/b true").status, 0);
    assert.isTrue(await until(15, () => sh("grep -c 'Ended: success' /state/logs/convert.log /state/logs/a-b.log") === "/state/logs/convert.log:1\n/state/logs/a-b.log:1"));

    await launch();
    assert.isTrue(await until(20, () => sh("systemctl --user is-active mine; grep -c began /state/logs/mine.log") === "active\n2"), sh("cat /tmp/session.log"));
    assert.match(news(here, "resume"), /^This workspace restarted at \d{4}-\d\d-\d\d \d\d:\d\d \w+, after you were last here\./u);
    assert.strictEqual(news(here, "resume"), "", "once is enough");
    assert.strictEqual(news(later, "startup"), "", "it was not here before");
    sh("systemctl --user disable --now mine");
  });

  it("knows how its last save went", () => {
    const doctor = (at: number, problem: string) => {
      fs.writeFileSync(path.join(asks.folders("demo").out, "save"), `${Math.floor(Date.now() / 1000) - at}\n${problem}\n`);
      return sh("workspace-doctor");
    };
    assert.include(doctor(125, ""), "ok    the last save: 2 minutes ago");
    assert.include(doctor(125, "The bucket cannot be reached."), "WARN  the last save: 2 minutes ago\n      The bucket cannot be reached.");
    assert.include(doctor(3000, ""), "WARN  the last save: 50 minutes ago");
  });

  it("still has an apt-get for an image that is made from it", { timeout: 120_000 }, () => {
    const tag = "localhost/roamspace-own-image-test:1";
    const input = `FROM ${IMAGE}\nRUN apt-get update && apt-get install -y sl && test -x /usr/games/sl\n`;
    const built = spawnSync(engine, [...prefix, "build", "-t", tag, "-"], { input, encoding: "utf8" });
    assert.strictEqual(built.status, 0, built.stderr.slice(-500));
    spawnSync(engine, [...prefix, "rmi", tag]);
  });

  it("tells an agent about a newer version, once a day, and not if the user said no", () => {
    const news = () => sh("/usr/local/lib/roamspace/news");
    assert.match(fs.readFileSync(path.join(asks.folders("demo").out, "version"), "utf8"), /^\d+\.\d+\.\d+\n$/u);
    const newest = (version: string) => sh(`mkdir -p /state/cache/roamspace; echo ${version} > /state/cache/roamspace/newest`);
    newest("0.0.1");
    assert.strictEqual(news(), "");
    newest("99.0.0");
    assert.include(news(), "roamspace 99.0.0 is out");
    assert.strictEqual(news(), "");
    sh("rm -r /state/home/.config/roamspace/told-*; touch /state/home/.config/roamspace/skip-99.0.0");
    assert.strictEqual(news(), "");
    assert.include(sh("jq -r .hooks.SessionStart[0].hooks[0].command /etc/claude-code/managed-settings.json /etc/codex/hooks.json | sort -u"), "news");
  });

  it("has the tools for Claude Code and Codex", () => {
    assert.include(sh("claude mcp list 2>&1"), "/usr/local/bin/screens tools");
    // A session says what it is connected to before it asks the model something. There is no model here.
    const [first] = sh("ANTHROPIC_API_KEY=none ANTHROPIC_BASE_URL=http://127.0.0.1:9 timeout 20 claude -p hi --output-format stream-json --verbose 2> /dev/null | grep -m1 '\"subtype\":\"init\"'").split("\n");
    const { mcp_servers: servers, tools } = JSON.parse(first!);
    assert.deepInclude(servers.map(({ name, status }: { name: string; status: string }) => ({ name, status })), { name: "screen", status: "connected" });
    assert.include(tools, "mcp__screen__screenshot");
    assert.match(sh("codex mcp list 2>&1"), /screen .*screens .*enabled/u);
  });
});
