/**
 * What agents get in a real workspace container: a screen of their own, and Debian packages, without any rights.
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

import { type Ask, makeAsks } from "../src/asks.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import { answerInstall } from "../src/packages.ts";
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
  const agent = () => {
    const child = spawn(engine, [...prefix, "exec", "-i", NAME, "screens", "tools"], { stdio: ["pipe", "pipe", "inherit"] });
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

  let starts = 0;
  const launch = async () => {
    await use((containers) => containers.launch({ id: ID, name: "demo", image: IMAGE!, directory: state, docker: false }));
    // The service does this at its next look, and again if it was interrupted.
    starts += 1;
    // Interrupted at its worst moment: all programs are in another group, and nothing says that it is done.
    if (starts === 1) {
      spawnSync(engine, [...prefix, "exec", "--privileged", "--user=0:0", NAME, "sh", "-c", "cd /sys/fs/cgroup && mkdir main && for p in $(cat cgroup.procs); do echo $p > main/cgroup.procs; done"]);
      assert.strictEqual(sh("cat /proc/1/cgroup"), "0::/main");
    }
    await use((containers) => containers.equip(ID, `${starts}`));
    await use((containers) => containers.equip(ID, `${starts}`));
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

  it("gives nobody in it any rights", () => {
    assert.match(sh("grep -E '^(CapEff|CapBnd|NoNewPrivs|Seccomp):' /proc/self/status | tr -d '\\t\\n'"), /^CapBnd:0+CapEff:0+NoNewPrivs:1Seccomp:2$|^CapEff:0+CapBnd:0+NoNewPrivs:1Seccomp:2$/u);
    // Install scripts trust these.
    assert.strictEqual(sh("stat -c '%U %a' /etc/passwd /etc/group | sort -u"), "root 644");
    assert.strictEqual(sh("id -un; echo x 2>/dev/null >> /etc/passwd; tail -1 /etc/passwd | cut -d: -f1"), "t3\nt3");
    // Nothing that the workspace's own systemd starts has more.
    const run = "XDG_RUNTIME_DIR=/run/user/$(id -u) systemd-run --user --quiet --collect --pipe --wait";
    assert.match(sh(`${run} grep -E '^(CapEff|NoNewPrivs|Seccomp):' /proc/self/status | tr -d '\\t\\n'`), /^CapEff:0+NoNewPrivs:1Seccomp:2$/u);
    // T3 Code manages its agents in another way if it knows about it.
    const known = sh("tr '\\0' '\\n' < /proc/$(pgrep -f '^t3 serve' | head -1)/environ | cut -d= -f1").split("\n");
    assert.include(known, "T3CODE_HOME");
    assert.notInclude(known, "XDG_RUNTIME_DIR");
    // Its control groups are its own, and not the machine's.
    const [about] = JSON.parse(spawnSync(engine, [...prefix, "inspect", NAME], { encoding: "utf8" }).stdout);
    assert.strictEqual(about.HostConfig.CgroupnsMode ?? about.HostConfig.CgroupMode, "private");
    // A shell of root would otherwise run what an agent left there.
    assert.strictEqual(spawnSync(engine, [...prefix, "exec", "--user=0:0", NAME, "bash", "-lc", "echo $PATH"], { encoding: "utf8" }).stdout.includes("/state"), false);
  });

  it("installs Debian packages, and nothing else", { timeout: 240_000 }, async () => {
    assert.strictEqual(sh("command -v xxd"), "");
    // Install scripts get the rights in the comment, and not all that root could have here.
    const rights = new Promise<string>((resolve) => {
      const look = "for _ in $(seq 400); do for p in $(pgrep -x 'apt-get|dpkg'); do grep -hE '^(CapBnd|CapEff|NoNewPrivs):' /proc/$p/status; done; sleep 0.01; done 2> /dev/null | tr -d '\\t' | sort -u";
      let seen = "";
      const child = spawn(engine, [...prefix, "exec", NAME, "bash", "-c", look]);
      child.stdout.on("data", (data) => (seen += data));
      child.on("close", () => resolve(seen.trim()));
    });
    await use((containers) => containers.install(ID, ["xxd", "graphviz"]));
    // chown, dac_override, fowner, fsetid, setgid, setuid and setfcap.
    const mask = [0, 1, 3, 4, 6, 7, 31].reduce((sum, bit) => sum + 2 ** bit, 0).toString(16).padStart(16, "0");
    assert.deepStrictEqual((await rights).split("\n").filter((line) => !/^CapEff:0+$/u.test(line)), [`CapBnd:${mask}`, `CapEff:${mask}`, "NoNewPrivs:1"]);
    assert.strictEqual(sh("echo hi | xxd -p; echo 'digraph{a->b}' | dot -Tsvg | grep -c '</svg>'"), "68690a\n1");
    const fails = async (...names: string[]) =>
      String(await use((containers) => Effect.flip(containers.install(ID, names))));
    assert.include(await fails("no-such-package"), "Debian has no package no-such-package");
    for (const name of ["xxd-", "./a.deb", "-o=x", "xxd=1", "a;id", "$(id)"]) assert.include(await fails(name), "no name of a package");
    // It would remove something else.
    assert.include(await fails("libcurl4-gnutls-dev"), "remove is disabled");
    assert.strictEqual(sh("command -v systemd-run xxd | wc -l"), "2");
    // Two at the same time are both remembered.
    await use((containers) => Effect.all([containers.install(ID, ["sl"]), containers.install(ID, ["cowsay"])], { concurrency: 2 }));
    assert.strictEqual(sh("cat /state/packages"), "cowsay\ngraphviz\nsl\nxxd");
    // A service that restarts does this again. Users of packages stay.
    await use((containers) => containers.install(ID, ["uuid-runtime"]));
    sh("sed -i /uuid/d /state/packages");
    spawnSync(engine, [...prefix, "exec", "--user=0:0", NAME, "rm", "/run/roamspace/ready"]);
    await use((containers) => containers.equip(ID, "again"));
    assert.strictEqual(sh("id -un uuidd"), "uuidd");
    assert.strictEqual(sh("sleep 2; pgrep -fc '^/usr/lib/systemd/systemd --user'"), "1");
    // What only looks does no more than that.
    assert.include(sh("apt-get -s install bsdgames 2>&1"), "Inst bsdgames");
    assert.strictEqual(sh("sudo -n true 2>&1; ls /usr/games"), "sudo: there is no root in this workspace. Only `apt-get install <package>` works.\ncowsay\ncowthink\nsl");
    sh("rm /state/packages");
  });

  it("installs what an agent asks for, and again after a start", { timeout: 240_000 }, async () => {
    /** As the service does. */
    const serve = async (done: () => boolean) => {
      const seen: Array<Ask["packages"]> = [];
      assert.isTrue(await until(60, () => {
        for (const { id, ask } of Effect.runSync(asks.take("demo", Date.now()))) {
          seen.push(ask!.packages);
          const install = (_: string, names: ReadonlyArray<string>) =>
            Effect.promise(() => use((containers) => containers.install(ID, names)));
          void Effect.runPromise(answerInstall({ install }, "demo", ask!, (answer) => asks.answer("demo", id, answer)));
        }
        return done();
      }));
      return seen;
    };
    let code: number | null | undefined;
    spawn(engine, [...prefix, "exec", NAME, "sh", "-c", "sudo apt-get update && sudo apt-get install -y sl"]).on("close", (one) => (code = one));
    assert.deepStrictEqual(await serve(() => code !== undefined), [["sl"]]);
    assert.strictEqual(code, 0);
    assert.strictEqual(sh("ls /usr/games/sl; cat /state/packages"), "/usr/games/sl\nsl");

    await launch();
    assert.strictEqual(sh("ls /usr/games/sl"), "");
    assert.deepStrictEqual(await serve(() => sh("ls /usr/games/sl") !== ""), [["sl"]]);
  });

  it("gives each agent a screen of its own, for as long as it is there", { timeout: 120_000 }, async () => {
    assert.isTrue(await until(20, () => inside("screens", "list").status === 0), sh("cat /tmp/session.log"));
    const [one, two] = [agent(), agent()];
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
    const [, password] = /with the path \/1#(\w{8}) /u.exec((await one.use("screen_info")).text)!;
    const get = (file: string) => sh(`curl -s --path-as-is -o /tmp/got -w '%{http_code}' http://127.0.0.1:5910${file}; head -c 9 /tmp/got`);
    assert.strictEqual(get("/1"), "200<!doctype");
    assert.match(get("/novnc/core/rfb.js"), /^200/u);
    assert.match(get("/novnc/../roamspace/screen.html.js"), /^404/u);
    assert.match(get("/novnc/../../../../etc/passwd"), /^404/u);
    // What the page does: its connection leads to the VNC server, and says when someone uses the screen.
    const watch = (says: string) => {
      const script = `const s = new WebSocket("ws://127.0.0.1:5910/1"); s.binaryType = "arraybuffer";
        s.onmessage = ({ data }) => { console.log(Buffer.from(data).toString()); s.send(process.argv[1]); s.send("nothing"); setTimeout(() => console.log("said"), 500); };`;
      const child = spawn(engine, [...prefix, "exec", "-i", NAME, "timeout", "60", "node", "-e", script, says], { stdio: ["ignore", "pipe", "inherit"] });
      const lines: string[] = [];
      readline.createInterface(child.stdout).on("line", (line) => lines.push(line));
      return { lines, said: () => until(20, () => lines.includes("said")) };
    };
    const click = () => one.ask("tools/call", { name: "click", arguments: { x: 720, y: 450 } });
    const stranger = watch("control wrong-one");
    assert.isTrue(await stranger.said());
    assert.strictEqual(stranger.lines[0], "RFB 003.008");
    assert.isUndefined((await click()).isError);
    const owner = watch(`control ${password}`);
    assert.isTrue(await owner.said());
    const stopped = await click();
    assert.isTrue(stopped.isError);
    assert.include(stopped.content[0].text, "The user is using your screen now.");
    assert.isTrue((await one.ask("tools/call", { name: "launch", arguments: { command: "xterm -T late" } })).isError);
    assert.include((await one.use("wait", { seconds: 0 })).text, "The user is using your screen");
    // It can still look, and the other agent notices nothing.
    assert.strictEqual((await one.use("screenshot")).type, "image");
    await two.use("click", { x: 720, y: 450 });
    // Closing the page ends that.
    sh("pkill -f 'new WebSocket'");
    assert.strictEqual((await one.use("wait", { seconds: 1 })).text, "ok");
    await one.use("click", { x: 720, y: 450 });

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
    await two.use("launch", { command: "xterm -T mine1" });
    await shows(two, "mine1");
    assert.isTrue(await until(10, () => sh("pgrep -fc 'xterm -T shell$'; pgrep -fc 'sleep 1234$'") === "0\n1"));
    assert.strictEqual(sh("pgrep -c chromium"), "0");
    assert.include((await two.use("windows")).text, "mine1");
    two.child.kill("SIGKILL");
    sh("pkill -KILL -f 'screens tools'");
    assert.isTrue(await until(20, () => sh("screens list | wc -l; pgrep -c Xtigervnc") === "0\n0"), sh("screens list; ps -eo args"));
  });

  it("still has an apt-get for an image that is made from it", { timeout: 120_000 }, () => {
    const tag = "localhost/roamspace-own-image-test:1";
    const input = `FROM ${IMAGE}\nRUN apt-get update && apt-get install -y sl uuid-runtime && test -x /usr/games/sl && grep uuidd /usr/local/lib/roamspace/passwd\n`;
    const built = spawnSync(engine, [...prefix, "build", "-t", tag, "-"], { input, encoding: "utf8" });
    assert.strictEqual(built.status, 0, built.stderr.slice(-500));
    spawnSync(engine, [...prefix, "rmi", tag]);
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
