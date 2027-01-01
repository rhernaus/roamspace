/**
 * What agents get in a real workspace container: they are root in it, what they change stays, and each has a screen. And
 * what they do not get: anything of the machine around it.
 * test/compat.sh runs this with the image it built, and WORKSPACE_DISK, a folder on btrfs. Without those, there is nothing to
 * test. What happens to its files is in disk.test.ts.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vitest";

import { makeAsks } from "../src/asks.ts";
import { reviewersFor } from "../src/reviewer.ts";
import { answerSaved } from "../src/saved.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";

const IMAGE = process.env.LENT_IMAGE;
const DISK = process.env.WORKSPACE_DISK;
const [engine, prefix] = ["podman", [] as string[]];
// Two runs on one machine do not get in each other's way.
const ID = randomUUID();
/** A folder with a clean system of this image, on the same disk. For who runs this often: making one takes a minute. */
const SYSTEM = process.env.WORKSPACE_SYSTEM;
const NAME = `roamspace-${ID}`;
const user = `${process.getuid!()}:${process.getgid!()}`;

/** A made-up next version from the same source: these scripts and this page have a line more. */
const NEWER = ["bin/screens", "lib/upkeep", "bin/away", "lib/session", "docs/updates.md"];
const nextVersion = async () => {
  vi.resetModules();
  vi.doMock("../src/image.ts", async (real) => {
    const actual = await real<typeof import("../src/image.ts")>();
    const newer = NEWER.map((name) => [name, { ...actual.SCRIPTS[name]!, text: `${actual.SCRIPTS[name]!.text}${name === "bin/away" ? "//" : "#"} newer\n` }]);
    return { ...actual, SCRIPTS: { ...actual.SCRIPTS, ...Object.fromEntries(newer) }, NEWEST: "newer" };
  });
  return import("../src/Containers.ts");
};

describe.skipIf(IMAGE === undefined || DISK === undefined)("a workspace", () => {
  const folder = fs.mkdtempSync(path.join(DISK ?? os.tmpdir(), "workspace-"));
  const [disk, tmp] = [path.join(folder, "disk"), path.join(folder, "tmp")];
  const asks = makeAsks(path.join(folder, "asks"));
  const use = <A, E>(what: (containers: WorkspaceContainers.WorkspaceContainers["Service"]) => Effect.Effect<A, E>, { layer, WorkspaceContainers: service } = WorkspaceContainers) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const built = yield* Layer.build(
            layer({
              engine: [engine],
              dns: [],
              loginFile: path.join(folder, "login.env"),
              asks,
              buildDir: folder,
              helperDir: folder,
              programsDir: path.join(folder, "programs"),
              user,
            }),
          );
          return yield* what(Context.get(built, service));
        }),
      ).pipe(Effect.provide(Layer.provideMerge(ProcessRunner.layer, NodeServices.layer))),
    );
  const inside = (...args: string[]) => {
    const { stdout, stderr, status } = spawnSync(engine, [...prefix, "exec", NAME, ...args], { encoding: "utf8" });
    return { out: stdout.trim(), errors: stderr.trim(), status };
  };
  const sh = (script: string) => inside("bash", "-c", script).out;
  /** For five minutes. When all is well, it takes a moment. */
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 300_000; Date.now() < end; ) {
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
    for (let tries = 0; tries < 1200 && !last.includes(title); tries += 1) {
      await one.use("wait", { seconds: 0.25 });
      last = (await one.use("windows")).text;
    }
    assert.include(last, title);
  };

  const launch = async () => {
    await use((containers) => Effect.andThen(containers.stop(ID), containers.erase(tmp)));
    fs.mkdirSync(tmp);
    fs.chmodSync(tmp, 0o1777);
    await use((containers) => containers.launch({ id: ID, name: "demo", image: IMAGE!, directory: disk, tmp, docker: false }));
    assert.strictEqual(sh("touch /tmp/cache/mine /tmp/cache/roamspace/mine && echo yes"), "yes");
    // An agent would hear about updates that wait, in between what is tested here.
    sh("touch /state/no-updates");
    assert.isTrue(await until(() => sh("[ -e /run/roamspace/installed ] && echo yes") === "yes"), sh("cat /var/log/roamspace.log"));
  };

  const startDocker = async () => {
    await use((containers) => containers.prepareDocker);
    // One runner for all, as in the service.
    assert.isTrue(
      await use((containers) =>
        Effect.gen(function* () {
          for (const end = Date.now() + 300_000; Date.now() < end; yield* Effect.sleep("250 millis"))
            if ((yield* containers.attachDocker({ id: ID, directory: disk, tmp })) === "ready") return true;
          return false;
        }),
      ),
    );
  };

  beforeAll(async () => {
    fs.mkdirSync(path.join(disk, "state"), { recursive: true });
    fs.writeFileSync(path.join(folder, "login.env"), "");
    await use((containers) => containers.prepare(IMAGE!));
    if (SYSTEM === undefined) await use((containers) => containers.furnish(IMAGE!, "demo", disk));
    else execFileSync("podman", ["unshare", "cp", "-a", "--reflink=always", SYSTEM, path.join(disk, "system")]);
    await launch();
  }, 600_000);
  afterAll(async () => {
    await use((containers) => Effect.andThen(containers.stop(ID), Effect.andThen(containers.forgetDocker(ID), containers.erase(folder))));
  }, 600_000);

  it("loses a program that takes too much memory, and goes on", { timeout: 600_000 }, () => {
    // The limit for all workspaces is of systemd, and a test must not change that. This one is of the workspace's own group.
    const manager = execFileSync(engine, ["info", "--format", "{{.Host.CgroupManager}}"], { encoding: "utf8" }).trim();
    const parent = execFileSync(engine, ["inspect", "--format", "{{.HostConfig.CgroupParent}}", NAME], { encoding: "utf8" }).trim();
    assert.strictEqual(parent === WorkspaceContainers.SLICE, manager === "systemd");
    const server = sh("pgrep -of 't3 serve'");
    assert.match(server, /^\d+$/u);
    // The memory of a program is only free some milliseconds after its end. Who needs some meanwhile makes the system end a second
    // one. So an agent has small programs beside it here, as in real use. They go before T3 Code, which has a lower score at home.
    // GitHub gives everything the same one, so here they get the highest.
    const { status, out } = inside("bash", "-c", `
      at=/sys/fs/cgroup/main; [ -d $at ] || exit 1
      echo $(($(cat $at/memory.current) + 1000000000)) | sudo tee $at/memory.max > /dev/null
      echo 0 | sudo tee $at/memory.swap.max > /dev/null # GitHub has 4 GB of it.
      agent() { echo 1000 > /proc/self/oom_score_adj; exec "$@"; }
      for _ in 1 2 3 4 5; do agent sleep 300 > /dev/null 2>&1 & done
      (agent python3 -c 'a = [bytearray(b"x") * 1000000 for _ in range(4000)]'); echo $?
      kill $(jobs -p) 2> /dev/null
      echo max | sudo tee $at/memory.swap.max $at/memory.max`);
    assert.deepStrictEqual([status, out], [0, "137\nmax"]);
    assert.strictEqual(sh("pgrep -of 't3 serve'"), server);
  });

  it("lets an agent do what it can on a computer of its own", { timeout: 600_000 }, () => {
    const works = (what: string) => {
      const { status, out, errors } = inside("timeout", "300", "bash", "-c", what);
      assert.strictEqual(status, 0, `${what}\n${out.slice(-300)}\n${errors.slice(-500)}`);
      return out;
    };
    assert.strictEqual(works("sudo id -u; id -un; sudo sh -c 'echo x > /etc/x && echo x > /usr/bin/x && rm /etc/x /usr/bin/x'; sudo node -p 1"), "0\nt3\n1");
    // With and without sudo, from nothing, and with a user of its own.
    assert.include(works("apt-cache search '^graphviz$'"), "graphviz");
    works("apt-get install -y sl && ls /usr/games/sl && sudo apt-get install -y cowsay && ls /usr/games/cowsay");
    works("sudo apt-get install -y dnsmasq-base && id -u dnsmasq 2> /dev/null || id -u messagebus");
    works("pip install --quiet pyfiglet && python3 -c 'import pyfiglet'");
    works("ping -c1 127.0.0.1 && sudo timeout 2 python3 -c 'import socket; socket.create_server((\"\", 80))'");
    // What a project can need is not in the image, and is one command away.
    for (const gone of ["psql", "redis-server", "go", "bun", "cmake", "clang", "ffmpeg", "strace"]) assert.strictEqual(sh(`command -v ${gone}`), "", gone);
    works("apt-get install -y strace redis-server");
    works("sleep 20 & timeout 2 sudo strace -p $! ; [ $? = 124 ]");
    // The usual ways to start a database: as the service of Ubuntu, and as a program of the user.
    works("apt-get install -y postgresql && sudo service postgresql start");
    assert.include(works("until sudo -u postgres psql -c 'select 41 + 1' 2> /dev/null; do sleep 0.2; done"), "42");
    works("sudo service postgresql stop");
    works("/usr/lib/postgresql/18/bin/initdb -D /state/pg -U postgres -A trust && /usr/lib/postgresql/18/bin/pg_ctl -D /state/pg -o '-k /tmp' -l /tmp/pg.log start");
    assert.include(works("until psql -h localhost -U postgres -c 'select 41 + 1' 2> /dev/null; do sleep 0.2; done"), "42");
    works("/usr/lib/postgresql/18/bin/pg_ctl -D /state/pg stop");
    works("sudo service redis-server start && timeout 250 bash -c 'until redis-cli ping 2> /dev/null; do sleep 0.1; done' && systemctl is-active redis-server && sudo systemctl stop redis-server");
    works("systemctl --user is-active screens.service && systemd-run --user --quiet --wait --collect true");
    // The browser has its own sandbox, also under the name that Playwright looks for.
    for (const browser of ["google-chrome", "chromium", "google-chrome-stable", "/opt/google/chrome/chrome"])
      assert.include(works(`${browser} --headless --user-data-dir=$(mktemp -d) --dump-dom 'data:text/html,<h1>hi</h1>' 2> /dev/null`), "<h1>hi</h1>");
    works("unshare -Ur chroot / true");
    // What people type on Ubuntu, and what a large file needs.
    works("magick -size 9x9 xc:red /tmp/red.png && identify /tmp/red.png && [ $(stat -f -c %T /tmp) != tmpfs ]");
    works("d=$(mktemp -d) && cd $d && npm init -y > /dev/null && pnpm add -g cowsay && cowsay hi");
    // A machine of `away` gets what this list does not have.
    works("grep -qx ripgrep /var/lib/roamspace/packages && ! grep -qx redis-server /var/lib/roamspace/packages && apt-mark showmanual | grep -qx redis-server");
    // A command over SSH starts with nothing of the workspace. This is how Tailscale starts one.
    assert.strictEqual(works("env -i HOME=/state/home USER=t3 SSH_CLIENT='100.1.1.1 1 22' SHELL=/bin/bash bash -c 'echo $CLAUDE_CONFIG_DIR; command -v away; echo $PATH | cut -d: -f1'"), "/state/claude\n/opt/roamspace/bin/away\n/state/home/.local/bin");
    works("workspace-doctor");
    // For agents, in the version of this workspace.
    assert.strictEqual(works("cd /opt/roamspace/docs && ls *.md | wc -l"), `${fs.readdirSync("docs").filter((name) => name.endsWith(".md")).length}`);
  });

  it("says what to do about a command that is not there, and installs nothing by itself", { timeout: 600_000 }, () => {
    const none = inside("bash", "-c", "nosuchcommand; echo $?; dot -V; echo $?");
    assert.strictEqual(none.out, "127\n127");
    assert.include(none.errors, "Neither Ubuntu nor mise has a command with this name");
    assert.include(none.errors, "apt-get install -y graphviz (rich set of graph drawing tools)");
    const known = inside("bash", "-c", "kubectl version --client; echo $?; ls /state/mise/shims | grep -c kubectl");
    assert.strictEqual(known.out, "127\n0");
    assert.include(known.errors, "Install it with: mise use -g kubectl");
  });

  it("lets an agent save, and get back what it deleted", { timeout: 600_000 }, async () => {
    const save = { id: "ab".repeat(32), at: Date.now(), whole: true, kind: "folder", size: 0, changed: "" } as const;
    const ports: Parameters<typeof answerSaved>[0] = {
      workspaces: {
        status: () => Effect.succeed({ owned: true, record: { state: "active" } } as never),
        history: () => Effect.die("not asked for"),
        names: () => Effect.die("not asked for"),
        bring: ({ file, directory }) =>
          Effect.sync(() => {
            const folder = path.join(directory, path.basename(String(file)));
            fs.mkdirSync(folder);
            fs.writeFileSync(path.join(folder, "a"), "back", { mode: 0o600 });
            return save;
          }),
        erase: (directory) => Effect.promise(() => use((containers) => containers.erase(directory))),
        busy: () => Effect.succeed(null),
        canRestartT3: () => Effect.die("not asked for"),
      },
      save: () => Effect.succeed({ until: Date.now(), problem: null, save: save.id }),
      restart: () => Effect.die("not asked for"),
      cancel: () => Effect.die("not asked for"),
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

  it("has a log of its own, and not in the journal of the service", async () => {
    const type = execFileSync(engine, ["inspect", "--format", "{{.HostConfig.LogConfig.Type}}", NAME], { encoding: "utf8" });
    assert.strictEqual(type.trim(), "k8s-file");
    // As T3 Code prints it.
    assert.strictEqual(inside("sudo", "sh", "-c", "echo printed by the workspace > /proc/1/fd/1").status, 0);
    assert.isTrue(await until(() => spawnSync(engine, ["logs", NAME], { encoding: "utf8" }).stdout.includes("printed by the workspace")));
  }, 600_000);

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
    for (const attack of ["mknod /tmp/disk b 8 0 && head -c1 /tmp/disk", "echo x > /proc/sys/kernel/core_pattern", "echo h > /proc/sysrq-trigger", "echo 1 > /sys/kernel/mm/ksm/run", "dmesg -C"])
      assert.notStrictEqual(inside("sudo", "sh", "-c", attack).status, 0, attack);
  });

  it("keeps every file after a new start, wherever it is, but what is in /tmp", { timeout: 600_000 }, async () => {
    const change = `
      echo setting > /etc/my-setting; echo '127.0.0.1 my.test' >> /etc/hosts; mkdir /data && echo mine > /data/file
      useradd -m bob && echo his > /home/bob/note && chown bob /home/bob/note && chmod 600 /home/bob/note
      rm /usr/bin/tree; echo '# mine' >> /usr/local/lib/node_modules/npm/README.md; apt-get install -y figlet
      echo secret > /state/of-root; chmod 600 /state/of-root; echo gone > /tmp/gone; echo gone > /run/lost`;
    const changed = inside("sudo", "bash", "-ec", change);
    assert.strictEqual(changed.status, 0, `${changed.out.slice(-500)}\n${changed.errors.slice(-500)}`);
    // It finds the commands of roamspace before older ones that are in the workspace itself.
    sh("echo 'command -v docker > /run/started' > /state/startup.sh");
    await launch();
    assert.strictEqual(sh("cat /etc/my-setting /data/file; getent hosts my.test | wc -l; sudo stat -c '%U %a' /home/bob/note /state/of-root; cat /run/started"), "setting\nmine\n1\nbob 600\nroot 600\n/opt/roamspace/bin/docker");
    assert.strictEqual(sh("ls /tmp/gone /run/lost /usr/bin/tree 2> /dev/null; tail -1 /usr/local/lib/node_modules/npm/README.md; command -v figlet"), "# mine\n/usr/bin/figlet");
    // The programs of roamspace come from this machine, whatever someone puts in their place.
    assert.notStrictEqual(inside("sudo", "sh", "-c", "echo x > /opt/roamspace/bin/away").status, 0);
    // Also the Claude Code and the Codex that judge what an agent wants to run on the user's machine.
    for (const [program, version] of [["claude", /Claude Code/u], ["codex", /codex-cli/u]] as const) {
      assert.notStrictEqual(inside("sudo", "sh", "-c", `echo x > /opt/roamspace/lib/${program}`).status, 0);
      assert.match(sh(`sudo mv /usr/local/bin/${program} /usr/local/bin/${program}.away; env -i HOME=/tmp /opt/roamspace/lib/${program} --version; sudo mv /usr/local/bin/${program}.away /usr/local/bin/${program}`), version);
    }
    // Codex refuses a setting that it does not know. Without a sign-in, it only gets as far as asking for one.
    const [codex] = reviewersFor({ agent: "codex", model: "gpt-6-luna" });
    assert.match(spawnSync(engine, [...prefix, "exec", "-i", NAME, ...codex!.args], { input: "{}", encoding: "utf8" }).stderr, /Not logged in/u);
    assert.strictEqual(sh("sudo rm -r /usr/local/bin/away; away --help | head -1 | cut -c1-6"), "Usage:");
  });

  it("does not start if an agent left a link in place of /dev", { timeout: 600_000 }, async () => {
    const outside = path.join(folder, "outside");
    fs.mkdirSync(outside);
    await use((containers) => containers.stop(ID));
    const swap = (script: string) => assert.strictEqual(spawnSync("podman", ["unshare", "sh", "-c", script, "sh", path.join(disk, "system"), outside]).status, 0);
    swap('mv "$1/dev" "$1/dev.own" && ln -s "$2" "$1/dev"');
    const refused = await use((containers) => Effect.flip(containers.launch({ id: ID, name: "demo", image: IMAGE!, directory: disk, tmp, docker: false })));
    assert.include(refused.message, "/dev is not a folder");
    assert.deepStrictEqual(fs.readdirSync(outside), []);
    swap('rm "$1/dev" && mv "$1/dev.own" "$1/dev"');
    await launch();
  });

  it("gives the Docker beside it no more of the machine than it needs, also if an agent uses that", { timeout: 600_000 }, async () => {
    await startDocker();
    const [known] = JSON.parse(execFileSync("podman", ["inspect", `${NAME}-docker`], { encoding: "utf8" }));
    assert.isFalse(known.HostConfig.Privileged);
    assert.strictEqual(known.HostConfig.LogConfig.Type, "k8s-file");
    assert.sameMembers(known.BoundingCaps, ["CAP_SETUID", "CAP_SETGID"]);
    const mounts = known.Mounts.filter(({ Type }: { Type: string }) => Type === "bind").map(({ Source, Destination }: { Source: string; Destination: string }) => `${Destination} ${Source}`);
    assert.sameMembers(mounts, [`/volumes ${disk}/volumes`, `/state ${disk}/state`, `/shared ${tmp}`, ...["passwd", "group", "subuid", "subgid"].map((name) => `/etc/${name} ${folder}/${name}`)]);

    // The most that a container in it can get. `/` is that of the helper there.
    const most = "docker run --rm --cap-add=ALL --security-opt seccomp=unconfined --security-opt apparmor=unconfined --pid=host -v /:/all docker.io/library/busybox:stable sh -c";
    const found = inside("bash", "-c", `${most} 'ls -d /all${folder} /all${os.homedir()} 2> /dev/null; echo end'`);
    assert.strictEqual(found.out, "end", found.errors);
    await use((containers) => Effect.andThen(containers.stop(ID), containers.forgetDocker(ID)));
    await launch();
  });

  /** How many seconds a screen waits for its agent, also after the user was busy there. The tests cannot wait for half an hour. */
  const keepScreens = async (seconds: number) => {
    const settings = "~/.config/systemd/user/screens.service.d";
    sh(`mkdir -p ${settings} && printf '[Service]\\nEnvironment=SCREENS_KEEP=${seconds} SCREENS_BUSY=${seconds}\\n' > ${settings}/keep.conf && systemctl --user daemon-reload && systemctl --user restart screens`);
    assert.isTrue(await until(() => inside("screens", "list").status === 0), sh("cat /tmp/session.log"));
  };

  it("gives each agent a screen of its own, for as long as it is there", { timeout: 600_000 }, async () => {
    assert.isTrue(await until(() => inside("screens", "list").status === 0), sh("cat /tmp/session.log"));
    await keepScreens(3);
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
    await until(() => sh("cat /tmp/typed0 /tmp/typed1").split("\n").length === 2);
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
    assert.isTrue(await until(() => sh("ss -Htn state established '( sport = :5911 or sport = :5912 )' | wc -l") === "2"));
    // A person can look at all of them from one place.
    const main = sh("screens main");
    const [, all] = /^Main screen: http:\/\/localhost:5910\/41#([a-z2-9]{8})$/mu.exec(main)!;
    assert.match(main, /^Screen 2, \S*: http:\/\/localhost:5910\/2#[a-z2-9]{8}$/mu);
    assert.include(sh(`curl -s -H 'Authorization: ${all}' http://127.0.0.1:5910/41/about`), '[2, "');
    // It is a page, and no screen of its own.
    assert.strictEqual(sh("ls /tmp/.X11-unix | grep -c X141"), "0");
    // One who takes over finds a window back after minimizing it, and cannot scroll to an empty desktop.
    const see = (what: string) => sh(`DISPLAY=${screens[0]} ${what}`);
    assert.include(see("xprop -root _NET_NUMBER_OF_DESKTOPS"), "= 1");
    const state = () => see("xprop -id $(DISPLAY=" + screens[0] + " xdotool search --name '^mine0$' | tail -1) WM_STATE | grep -c Iconic");
    assert.isTrue(await until(() => see("xwininfo -root -tree | grep -c '1440x28'") !== "0"), see("xwininfo -root -tree"));
    await one.use("click", { x: 100, y: 886 });
    assert.isTrue(await until(() => state() === "1"), "the bar minimizes it");
    await one.use("click", { x: 100, y: 886 });
    assert.isTrue(await until(() => state() === "0"), "the bar brings it back");
    await one.use("click", { x: 25, y: 886 });
    await one.use("wait", { seconds: 1 });
    await one.use("key", { keys: "Down Return" });
    await shows(one, "xterm");
    // Each has a browser of its own, also from a shell.
    sh(`for d in ${screens.join(" ")}; do DISPLAY=$d setsid google-chrome 'data:text/html,<title>Page'$d'</title>' > /dev/null 2>&1 & done`);
    await shows(one, `Page${screens[0]}`);
    await shows(two, `Page${screens[1]}`);
    assert.notInclude((await one.use("windows")).text, `Page${screens[1]}`);
    // Neither sees the other's.
    assert.notInclude((await one.use("windows")).text, "mine1");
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
    const outside = "../../lib/commands";
    assert.strictEqual(inside("test", "-e", `/opt/roamspace/share/novnc/${outside}`).status, 0);
    assert.match(get(`/novnc/${outside}`), /^404/u);
    const click = () => one.ask("tools/call", { name: "click", arguments: { x: 720, y: 450 } });

    // It leads to screens only, also when something else has such a port.
    sh("python3 -m http.server 5930 --bind 127.0.0.1 > /dev/null 2>&1 &");
    assert.strictEqual(sh("curl -s -o /dev/null -w '%{http_code}' -H 'Upgrade: websocket' -H 'Connection: Upgrade' -H 'Sec-WebSocket-Key: eA==' http://127.0.0.1:5910/20"), "404");
    // Without the password, nobody holds the agent back or keeps the user out, however often they try.
    const stranger = `(async () => { for (let i = 0; i < 8; i += 1) await new Promise((next) => {
      const s = new WebSocket("ws://127.0.0.1:5910${page}"); s.onclose = next;
      s.onmessage = () => { s.send("active wrong-one"); s.close(); }; }); console.log("done"); })()`;
    assert.strictEqual(inside("timeout", "300", "node", "-e", stranger).out, "done");
    assert.isUndefined((await click()).isError);

    // With it, someone uses the real page in a browser: they click, type, and paste.
    await one.use("launch", { command: "xterm -T theirs -geometry 80x24+300+200 -e 'cat > /tmp/theirs'" });
    await shows(one, "theirs");
    const user = `(async () => {
      const wait = (ms) => new Promise((next) => setTimeout(next, ms));
      let tab;
      for (let i = 0; i < 1500 && !tab; i += 1, await wait(200)) tab = await fetch("http://127.0.0.1:9333/json").then((all) => all.json()).then((all) => all.find((each) => each.type === "page"), () => undefined);
      const s = new WebSocket(tab.webSocketDebuggerUrl); await new Promise((next) => { s.onopen = next; });
      let last = 0; const waiting = new Map();
      s.onmessage = ({ data }) => { const answer = JSON.parse(data); if (answer.error) throw new Error(data); waiting.get(answer.id)?.(answer.result); };
      const ask = (method, params = {}) => new Promise((next) => { waiting.set((last += 1), next); s.send(JSON.stringify({ id: last, method, params })); });
      const run = async (expression) => (await ask("Runtime.evaluate", { expression, awaitPromise: true, userGesture: true })).result.value;
      const key = async (key, code, keyCode, more = {}) => { for (const type of ["rawKeyDown", "keyUp"]) await ask("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: keyCode, ...more, ...(type === "keyUp" ? { commands: [] } : {}) }); };
      await ask("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
      for (let i = 0; i < 1500 && await run('document.getElementById("status")?.textContent') !== ""; i += 1) await wait(200);
      await wait(1000);
      const { x, y } = JSON.parse(await run('(() => { const at = document.querySelector("canvas").getBoundingClientRect(); return JSON.stringify({ x: at.x + at.width * 0.35, y: at.y + at.height * 0.35 }); })()'));
      await run("document.activeElement.blur()"); // they were somewhere else before
      for (const type of ["mousePressed", "mouseReleased"]) await ask("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      await wait(500);
      // T3 Code's preview sends a paste without the V. Command with D or E does nothing, so with Command down
      // these letters of the text would be missing.
      await ask("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91, modifiers: 4, location: 1 });
      for (const [one, code] of [["d", 68], ["e", 69]]) await key(one, "Key" + one.toUpperCase(), code, { modifiers: 4 });
      await ask("Input.insertText", { text: "typed é " });
      await ask("Input.dispatchKeyEvent", { type: "keyUp", key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91, location: 1 });
      await run('navigator.clipboard.writeText("p\u00e4ss{}$ 1 done")');
      await ask("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, modifiers: 2, location: 1 });
      await key("v", "KeyV", 86, { modifiers: 2, commands: ["paste"] });
      await ask("Input.dispatchKeyEvent", { type: "keyUp", key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, location: 1 });
      // On a German Mac, Option and L make an @.
      await ask("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, modifiers: 1, location: 1 });
      await key("@", "KeyL", 76, { modifiers: 1 });
      await ask("Input.dispatchKeyEvent", { type: "keyUp", key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, location: 1 });
      await wait(300);
      await key("Enter", "Enter", 13);
      console.log("done"); process.exit();
    })()`;
    sh(`chromium --headless --no-sandbox --user-data-dir=/tmp/user --remote-debugging-port=9333 --window-size=1000,700 'http://127.0.0.1:5910${page}#${password}' > /tmp/user.log 2>&1 &`);
    assert.strictEqual(inside("timeout", "600", "node", "-e", user).out, "done", sh("tail -5 /tmp/user.log"));
    const stopped = await click();
    assert.isTrue(stopped.isError);
    assert.include(stopped.content[0].text, "The user is using your screen now.");
    assert.isTrue((await one.ask("tools/call", { name: "launch", arguments: { command: "xterm -T late" } })).isError);
    assert.include((await one.use("wait", { seconds: 0 })).text, "The user is using your screen");
    // It can still look, and the other agent notices nothing.
    assert.strictEqual((await one.use("screenshot")).type, "image");
    await two.use("click", { x: 720, y: 450 });
    // The keys go through the page, its connection and the X server, and `cat` writes the line at Enter.
    assert.isTrue(await until(() => sh("cat /tmp/theirs") !== ""), "nothing was typed");
    assert.strictEqual(sh("cat /tmp/theirs"), "typed é päss{}$ 1 done@");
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
    // One that starts again each time goes on, unless the service can see that it is the agent's.
    sh("CLAUDE_CODE_SESSION_ID=session-one setsid bash -c 'while :; do xterm -T again; sleep 0.1; done' > /dev/null 2>&1 &");
    await shows(one, "again");
    sh(`DISPLAY=${screens[0]} setsid xterm -T shell > /dev/null 2>&1 & DISPLAY=${screens[0]} setsid sleep 1234 > /dev/null 2>&1 &`);
    assert.isTrue(await until(() => sh("pgrep -fc 'xterm -T shell$'") === "1"));
    one.end();
    assert.isTrue(await until(() => sh("screens list | wc -l") === "1"), sh("screens list"));
    assert.strictEqual(sh("pgrep -fc 'xterm -T agai[n]'"), "0");
    // When the service restarts, the other one hears that its programs are gone.
    sh("/usr/bin/pkill -f 'screens serve'");
    const { content } = await two.ask("tools/call", { name: "windows", arguments: {} });
    assert.include(content[0].text, "Your screen was gone");
    assert.strictEqual((await two.use("windows")).text, "There are no windows.");
    const { content: empty } = await two.ask("tools/call", { name: "screenshot", arguments: {} });
    assert.deepStrictEqual(empty.map(({ type }: { type: string }) => type), ["image", "text"]);
    await two.use("launch", { command: "xterm -T mine1" });
    await shows(two, "mine1");
    assert.isTrue(await until(() => sh("pgrep -fc 'xterm -T shell$'; pgrep -fc 'sleep 1234$'") === "0\n1"));
    assert.strictEqual(sh("pgrep -fc -- '--user-data-dir=(/state/browser|/tmp/cache/screens/[0-9]+)( |$)'"), "0");
    assert.include((await two.use("windows")).text, "mine1");
    two.child.kill("SIGKILL");
    sh("/usr/bin/pkill -KILL -f 'screens tools'");
    assert.isTrue(await until(() => sh("screens list | wc -l; pgrep -c Xtigervnc") === "0\n0"), sh("screens list; ps -eo args"));
  });

  it("keeps the sign-ins of the browser on a screen, and gives a second agent a copy", { timeout: 600_000 }, async () => {
    await keepScreens(3);
    // A site that knows who was there before.
    const site = `require("http").createServer((asked, answer) => { const who = new URL(asked.url, "http://x").searchParams.get("who"); if (who) answer.setHeader("set-cookie", "who=" + who + "; Max-Age=99999"); answer.setHeader("content-type", "text/html"); answer.end("<title>Site knows " + (asked.headers.cookie || "nobody") + "</title>"); }).listen(4567)`;
    sh(`setsid node -e '${site}' > /dev/null 2>&1 &`);
    const url = "http://127.0.0.1:4567/";
    // A page that did not open does not try again.
    assert.isTrue(await until(() => sh(`curl -s ${url}`) !== ""));
    const gone = () => until(() => sh("screens list | wc -l") === "0");

    const first = agent("first");
    assert.notInclude((await first.use("open_url", { url: `${url}?who=user` })).text, "copy");
    await shows(first, "Site knows nobody");
    first.end();
    // It ended at once after the sign-in, so this also checks that the browser had time to write that down.
    assert.isTrue(await gone());

    // As after a start on another machine: there is no cache, and the lock of the browser names the first one.
    assert.strictEqual(sh("[ -n \"$(ls /tmp/cache/browser)\" ] && rm -rf /tmp/cache/browser && ln -sfn other-machine-1 /state/browser/SingletonLock && echo yes"), "yes");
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
    // Chrome would leave the slice of its screen by itself, and with that also its memory limit.
    assert.match(sh("cat /proc/$(pgrep -fo -- '--user-data-dir=/tmp/cache/screens/[0-9]+ ')/cgroup"), /\/screen-\d+\.slice\//u);
    // The copy of one from an agent's own shell goes too, also while it still writes.
    const fourth = agent("fourth");
    await fourth.use("screen_info");
    sh(`CLAUDE_CODE_SESSION_ID=fourth bash -c 'setsid google-chrome "data:text/html,<title>Of the fourth</title>" > /dev/null 2>&1 &'`);
    await shows(fourth, "Of the fourth");
    for (const one of [fourth, third, second]) one.end();
    assert.isTrue(await gone());
    assert.strictEqual(sh("ls /tmp/cache/screens | wc -l; ls /state/browser | grep -c Default"), "0\n1");

    // From here on, a screen waits as long as in a workspace. Who needs its browser gets that one, and no copy.
    await keepScreens(30 * 60);
    const away = agent("away");
    await away.use("open_url", { url: `${url}?who=later` });
    await shows(away, "Site knows who=user");
    const display = (session: string) => sh(`CLAUDE_CODE_SESSION_ID=${session} bash -c 'echo $DISPLAY'`);
    const its = display("away");
    assert.match(its, /^:1\d\d$/u);
    away.end();
    assert.isTrue(await until(() => sh("screens list").includes("waits for its agent")));
    assert.strictEqual(display("away"), "");
    const next = agent("next");
    assert.notInclude((await next.use("open_url", { url })).text, "copy");
    await shows(next, "Site knows who=later");
    const back = agent("away");
    const { content } = await back.ask("tools/call", { name: "windows", arguments: {} });
    assert.include(content[0].text, "another agent needed the browser");
    assert.include((await back.use("screen_info")).text, `DISPLAY=${its} `);

    // Programs open links there too, also from a shell, and the browser is in the slice of the screen.
    sh("echo '<title>By a link</title>' > /tmp/link.html");
    for (const open of ["xdg-open", ...(sh("command -v gio") === "" ? [] : ["gio open"])]) {
      sh(`CLAUDE_CODE_SESSION_ID=next bash -c 'setsid ${open} file:///tmp/link.html > /dev/null 2>&1 &'`);
      await shows(next, "By a link");
      await next.use("open_url", { url });
      await shows(next, "Site knows");
    }
    assert.match(sh("cat /proc/$(cut -d' ' -f2 /tmp/cache/roamspace/browser)/cgroup"), /\/screen-\d+\.slice\//u);
    for (const one of [next, back]) one.end();
    sh("systemctl --user restart screens");
    sh("pkill -f 4567"); // this ends its own shell too
    assert.isTrue(await gone());
  });

  /** Starts an agent with a model that has it run these commands. Gives the output of the last one. */
  const withModel = (start: string, ...commands: string[]) => {
    spawnSync(engine, [...prefix, "exec", "-i", NAME, "sh", "-c", "cat > /tmp/model.mjs; : > /tmp/asked"], { input: fs.readFileSync("test/model.mjs") });
    const script = `out=$(mktemp); MODEL_LOG=/tmp/asked node /tmp/model.mjs "$@" > "$out" & until [ -s "$out" ]; do kill -0 $! || exit; sleep 0.1; done
      port=$(head -1 "$out"); ${start} > /tmp/agent.out 2>&1 < /dev/null; kill $!; tail -1 "$out"; cat /tmp/agent.out >&2`;
    return inside("timeout", "300", "bash", "-c", script, "bash", ...commands);
  };
  const FINDS = 'echo "[$DISPLAY $(type -t command_not_found_handle)]"';

  it("tells the shells of the real Claude Code and Codex which screen is theirs", { timeout: 600_000 }, () => {
    const asked = (id: string, start: string) =>
      withModel(start, `mkdir -p /tmp/roamspace-screens/by-session; echo :177 > /tmp/roamspace-screens/by-session/$${id}`, FINDS);
    // Without SHLVL, as T3 Code starts them. That is when Bash can skip the file that says it.
    const claude = asked("CLAUDE_CODE_SESSION_ID", "env -u SHLVL ANTHROPIC_AUTH_TOKEN=none ANTHROPIC_BASE_URL=http://127.0.0.1:$port claude -p hi --model claude-sonnet-5-6 --dangerously-skip-permissions");
    assert.include(claude.out, "[:177 function]", claude.errors);
    const codex = asked("CODEX_THREAD_ID", "env -u SHLVL codex exec --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -c model=x -c model_provider=f -c model_providers.f.name=f -c model_providers.f.wire_api=responses -c model_providers.f.base_url=http://127.0.0.1:$port/v1 hi");
    assert.include(codex.out, "[:177 function]", codex.errors);
  });

  it("gives the real OpenCode the note, the news, and a screen that its shells find", { timeout: 600_000 }, () => {
    const settings = (more: object) => JSON.stringify({ providers: { fake: { package: "@opencode/ai/providers/anthropic", env: ["FAKE_KEY"], settings: { baseURL: "http://127.0.0.1:PORT" }, models: { x: { name: "X" } } } }, model: "fake/x", ...more });
    // As if Claude Code started it, which has another screen.
    const opencode = (title: string, more: object, ...commands: string[]) =>
      withModel(`settings='${settings(more)}'; CLAUDE_CODE_SESSION_ID=parent FAKE_KEY=none OPENCODE_CONFIG_CONTENT="\${settings/PORT/$port}" opencode run --standalone --auto --title "${title}" hi`, ...commands);
    /** What the model got with the first request of the session itself. */
    const first = () => {
      const { system, messages, tools } = sh("cat /tmp/asked").split("\n").map((line) => JSON.parse(line)).find((one) => one.tools?.length > 0);
      return { system: JSON.stringify(system), messages: JSON.stringify(messages), tools: tools.map(({ name }: { name: string }) => name) as string[] };
    };
    sh("echo 'Something is gone.' > /state/system-note");
    sh("echo -1 > /run/user/1000/ended-told"); // As if the memory was full since. See load.sh.
    // T3 Code has it write a commit message. The user never sees that session, so the news waits.
    const text = opencode("T3 Code commit message", {}, "echo done");
    assert.include(text.out, "done", text.errors);
    assert.notInclude(first().messages, "Something is gone.");
    const on = opencode("Test", {}, "screen_screen_info", FINDS);
    assert.match(on.out, /\[:1\d\d function\]/u, on.errors);
    assert.include(first().system, "# This machine is a roamspace workspace");
    assert.include(first().messages, "About this workspace: Something is gone.");
    assert.include(first().messages, "The memory was full");
    assert.include(first().tools, "screen_screenshot");

    // The user can turn it off, and the news waits for another agent.
    sh("echo 'Something else is gone.' > /state/system-note");
    const off = opencode("Test", { plugins: ["-roamspace"] }, "echo done");
    assert.include(off.out, "done", off.errors);
    assert.notInclude(first().system, "roamspace workspace");
    assert.notInclude(first().tools, "screen_screenshot");
    assert.strictEqual(sh("cat /state/system-note; : > /state/system-note"), "Something else is gone.");
  });

  it("gets a next version while it runs, and only has to restart if that needs another container", { timeout: 600_000 }, async () => {
    await keepScreens(0);
    const runs = (unit: string) => sh(`systemctl --user show -p MainPID --value ${unit}`);
    sh("touch /tmp/mine && systemd-run --user --unit=server -d sleep 9999");
    const [server, screens, began] = [runs("server"), runs("screens"), sh("awk '{print $22}' /proc/1/stat")];
    const open = agent("open");
    const shown = (await open.use("screen_info")).text;

    const next = await nextVersion();
    await use((containers) => containers.refresh, next);
    const last = () => sh(`cd /opt/roamspace && tail -qn 1 ${NEWER.join(" ")}`).split("\n");
    assert.deepStrictEqual(last(), ["# newer", "# newer", "// newer", "# newer", "# newer"]);
    assert.isFalse(await use((containers) => containers.isOutdated(ID), next));
    assert.include(sh("away --help"), "Usage");
    // The service of the screens waits until nobody has one. Then the new one opens them.
    await new Promise((resolve) => setTimeout(resolve, 15_000));
    assert.strictEqual(runs("screens"), screens);
    assert.strictEqual((await open.use("screen_info")).text, shown);
    open.end();
    assert.isTrue(await until(() => !["0", "", screens].includes(runs("screens")) && inside("screens", "list").status === 0), sh("cat /tmp/session.log"));
    const later = agent("later");
    await later.use("launch", { command: "xterm -T later -e 'sleep 1000'" });
    await shows(later, "later");
    later.end();
    assert.deepStrictEqual([runs("server"), sh("ls /tmp/mine"), sh("awk '{print $22}' /proc/1/stat")], [server, "/tmp/mine", began]);
    sh("systemctl --user stop server");

    // The same for this version, which was not there meanwhile.
    assert.isTrue(await use((containers) => containers.isOutdated(ID)));
    await use((containers) => containers.refresh);
    assert.isFalse(await use((containers) => containers.isOutdated(ID)));
    // One of 0.27.0 or older has no number, and a later version can need a higher one.
    for (const label of [[], ["--label", `roamspace-needs=${WorkspaceContainers.NEEDS - 1}`]]) {
      const id = randomUUID();
      const { status, stderr } = spawnSync(engine, [...prefix, "run", "-d", "--name", `roamspace-${id}`, "--label", `roamspace=${id}`, ...label, "--entrypoint", "/usr/bin/tini", IMAGE!, "sleep", "9999"], { encoding: "utf8" });
      assert.strictEqual(status, 0, stderr);
      assert.isTrue(await use((containers) => containers.isOutdated(id)));
      await use((containers) => containers.stop(id));
    }
  });

  it("goes on with an agent's services after a start, keeps what a job printed, and tells the agent", { timeout: 600_000 }, async () => {
    const news = (id: string, source: string) =>
      sh(`echo '{"session_id":"${id}","source":"${source}"}' | /opt/roamspace/lib/news`);
    const [here, later] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
    assert.strictEqual(news(here, "startup"), "");
    assert.strictEqual(news(here, "resume"), "", "nothing happened since");

    // Its program is a package, which is only back some time after the start.
    sh(`apt-get install -y cowsay && mkdir -p ~/.config/systemd/user && printf '[Service]\\nExecStart=/bin/sh -c "/usr/games/cowsay began && exec sleep 9999"\\nStandardOutput=append:/state/logs/mine.log\\n[Install]\\nWantedBy=default.target\\n' > ~/.config/systemd/user/mine.service && mkdir -p /state/logs && systemctl --user daemon-reload && systemctl --user enable --now mine`);
    // It counts as active before it has written anything.
    assert.isTrue(await until(() => sh("systemctl --user is-active mine; grep -c began /state/logs/mine.log") === "active\n1"));
    // What ends by itself holds up a restart, and that service does not.
    sh("systemd-run --user --unit=long -d sleep 9999 && systemd-run --user --unit=server -p Restart=always -d sleep 9999");
    assert.deepStrictEqual(await use((containers) => containers.jobs(ID)), ["long"]);
    sh("systemctl --user stop long server");
    assert.deepStrictEqual(await use((containers) => containers.jobs(ID)), []);
    assert.include(sh("workspace-restart --help"), "Usage: workspace-restart");
    assert.include(sh("roamspace --help"), "Usage: roamspace status");
    // Its command is cut off, and the job is not.
    const job = inside("bash", "-c", "bash -c 'systemd-run --user --unit=convert -d -E PATH bash -c \"echo one; sleep 3; echo two >&2; exit 4\"; touch /tmp/given; sleep 999' & until [ -e /tmp/given ]; do sleep 0.1; done; pkill -P $!; kill $!");
    assert.include(job.errors, "/state/logs/convert.log");
    assert.isTrue(await until(() => sh("grep -c Ended /state/logs/convert.log") === "1"));
    assert.match(sh("cat /state/logs/convert.log"), /^one\ntwo\nEnded: exit-code, exit code 4, at /u);
    // A command of `away` in the background is a job too, with the variables from here, except those by which T3 Code finds it.
    const away = inside("bash", "-c", `T3CODE_CLAUDE_CLI=x TOKEN='a $b %h' away --detach --env TOKEN 'echo "$TOKEN \${T3CODE_CLAUDE_CLI-gone}"; ps -o comm= -p $(ps -o ppid= -p $PPID); exit 4'`);
    assert.strictEqual(away.status, 0, away.errors);
    const waited = inside("bash", "-c", `away --wait ${away.out}`);
    assert.strictEqual(waited.status, 4, waited.errors);
    assert.include(waited.out, "\na $b %h gone\nsystemd\naway: ran here, exit code 4.");
    // The same name again, although that one failed, and one with a slash.
    assert.strictEqual(inside("bash", "-c", "systemd-run --user --unit=convert true && systemd-run --user --unit=a/b true").status, 0);
    assert.isTrue(await until(() => sh("grep -c 'Ended: success' /state/logs/convert.log /state/logs/a-b.log") === "/state/logs/convert.log:1\n/state/logs/a-b.log:1"));

    await launch();
    assert.isTrue(await until(() => sh("systemctl --user is-active mine; grep -c began /state/logs/mine.log") === "active\n2"), sh("cat /tmp/session.log"));
    assert.match(news(here, "resume"), /^This workspace restarted at \d{4}-\d\d-\d\d \d\d:\d\d \w+, after you were last here\./u);
    assert.strictEqual(news(here, "resume"), "", "once is enough");
    assert.strictEqual(news(later, "startup"), "", "it was not here before");
    sh("systemctl --user disable --now mine");
  });

  it("goes on with all else while T3 Code restarts, also as another one, and still ends well", { timeout: 600_000 }, async () => {
    const spec = { id: ID, name: "demo", directory: disk };
    const news = (source: string) => sh(`echo '{"session_id":"00000000-0000-4000-8000-000000000003","source":"${source}"}' | /opt/roamspace/lib/news`);
    const t3 = () => {
      const [from, pid, answer] = sh("t3=$(pgrep -of 't3 serve'); readlink /proc/$t3/exe; echo $t3; curl -fsS http://127.0.0.1:3773/.well-known/t3/environment > /dev/null && echo answers").split("\n");
      assert.strictEqual(answer, "answers");
      return { from, pid };
    };
    await startDocker();
    const started = inside("docker", "run", "-d", "--name", "beside", "docker.io/library/busybox:stable", "sleep", "9999");
    assert.strictEqual(started.status, 0, started.errors);
    sh("echo mine > /tmp/mine; systemd-run --user --unit=beside -d sleep 9999");
    news("startup");
    /** With the number of each process, and when it began. */
    const beside = () => sh("cat /tmp/mine; systemctl --user show beside -p ActiveState -p MainPID; docker inspect -f '{{.State.StartedAt}} {{.State.Pid}}' beside; stat -c %Y /proc/1; pgrep -ox upkeep; pgrep -ox tailscale; pgrep -ox systemd");
    const [before, first] = [beside(), t3()];
    assert.match(before, /^mine\n(?:.*\n)*ActiveState=active\n/u);
    assert.strictEqual(first.from, "/opt/roamspace/t3/t3");

    assert.isTrue(await use((containers) => containers.canRestartT3(ID)));
    await use((containers) => containers.restartT3(spec));
    const second = t3();
    assert.strictEqual(second.from, first.from);
    assert.notStrictEqual(second.pid, first.pid);
    assert.strictEqual(beside(), before);

    // Another image with the same variables, as of another T3 Code.
    const another = "localhost/roamspace-another-t3-test:1";
    const built = spawnSync(engine, [...prefix, "build", "-t", another, "-"], { input: `FROM ${IMAGE}\nLABEL another=1\n`, encoding: "utf8" });
    assert.strictEqual(built.status, 0, built.stderr.slice(-500));
    await use((containers) => containers.prepare(another));
    assert.isTrue(await use((containers) => containers.canRestartT3(ID, another)));
    await use((containers) => containers.restartT3(spec, another));
    const third = t3();
    assert.match(third.from!, /^\/run\/roamspace-programs\/[0-9a-f]{16}\/t3\/t3$/u);
    assert.strictEqual(beside(), before);
    assert.strictEqual(news("resume"), "", "nothing of this agent is gone");
    // The command of all users in the workspace is of the same one, and nobody there can change it.
    assert.match(sh("sudo -u nobody /opt/roamspace/bin/t3 --version"), /\d+\.\d+\.\d+/u);
    assert.notStrictEqual(inside("sudo", "touch", third.from!).status, 0);

    // It ends by itself, and not because the engine has waited long enough.
    execFileSync(engine, [...prefix, "stop", "-t", "120", NAME]);
    assert.strictEqual(execFileSync(engine, [...prefix, "inspect", "--format", "{{.State.ExitCode}}", NAME], { encoding: "utf8" }).trim(), "0");
    await use((containers) => Effect.andThen(containers.stop(ID), containers.forgetDocker(ID)));
    spawnSync(engine, [...prefix, "rmi", another]);
    await launch();
    assert.strictEqual(t3().from, first.from, "a start of the whole workspace has all from one folder");
  });

  it("knows how its last save went", () => {
    const doctor = (at: number, problem: string) => {
      fs.writeFileSync(path.join(asks.folders("demo").out, "save"), `${Math.floor(Date.now() / 1000) - at}\n${problem}\n`);
      return sh("workspace-doctor");
    };
    assert.include(doctor(125, ""), "ok    the last save: work until 2 minutes ago");
    assert.include(doctor(125, "The bucket cannot be reached."), "WARN  the last save: work until 2 minutes ago\n      The bucket cannot be reached.");
    assert.include(doctor(3000, ""), "WARN  the last save: work until 50 minutes ago");
  });

  it("still has an apt-get for an image that is made from it", { timeout: 600_000 }, () => {
    const tag = "localhost/roamspace-own-image-test:1";
    const input = `FROM ${IMAGE}\nRUN apt-get update && apt-get install -y sl && test -x /usr/games/sl\n`;
    const built = spawnSync(engine, [...prefix, "build", "-t", tag, "-"], { input, encoding: "utf8" });
    assert.strictEqual(built.status, 0, built.stderr.slice(-500));
    spawnSync(engine, [...prefix, "rmi", tag]);
  });

  it("tells an agent about a newer version, once a day, and not if the user said no", () => {
    // What is wrong comes each time, and this disk can be small.
    const news = () => sh("/opt/roamspace/lib/news | grep -v '^Something is wrong' || true");
    sh("rm /state/no-updates");
    assert.match(fs.readFileSync(path.join(asks.folders("demo").out, "version"), "utf8"), /^\d+\.\d+\.\d+\n$/u);
    const newest = (version: string) => sh(`mkdir -p /state/home/.local/state/roamspace; echo ${version} > /state/home/.local/state/roamspace/newest`);
    newest("0.0.1");
    assert.strictEqual(news(), "");
    newest("99.0.0");
    assert.include(news(), "roamspace 99.0.0 is out");
    assert.strictEqual(news(), "");
    sh("rm -r /state/home/.config/roamspace/told-*; touch /state/home/.config/roamspace/skip-99.0.0");
    assert.strictEqual(news(), "");
    sh("touch /state/no-updates");
    assert.include(sh("jq -r .hooks.SessionStart[0].hooks[0].command /etc/claude-code/managed-settings.json /etc/codex/hooks.json | sort -u"), "news");
  });

  it("has the tools for Claude Code and Codex", () => {
    assert.include(sh("claude mcp list 2>&1"), "/opt/roamspace/bin/screens tools");
    // A session says what it is connected to before it asks the model something. There is no model here, so it ends after that.
    const first = sh(`ANTHROPIC_API_KEY=none ANTHROPIC_BASE_URL=http://127.0.0.1:9 timeout 300 claude -p hi --output-format stream-json --verbose > /tmp/said 2>&1 < /dev/null &
      until grep -m1 '"subtype":"init".*}$' /tmp/said || ! kill -0 $! 2> /dev/null; do sleep 0.2; done; kill $! 2> /dev/null`);
    const { mcp_servers: servers, tools } = JSON.parse(first);
    assert.deepInclude(servers.map(({ name, status }: { name: string; status: string }) => ({ name, status })), { name: "screen", status: "connected" });
    assert.include(tools, "mcp__screen__screenshot");
    assert.match(sh("codex mcp list 2>&1"), /screen .*screens .*enabled/u);
  });
});
