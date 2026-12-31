/**
 * The container that a machine lends, for real: it is what keeps others out of the rest of that
 * machine. test/compat.sh runs this with the image it built. Without one, there is nothing to test.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeAsks } from "../src/asks.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";
import { sshFiles } from "../src/rented.ts";

const IMAGE = process.env.LENT_IMAGE;
const [engine = "docker", ...prefix] = (process.env.LENT_ENGINE ?? "docker").split(" ");
const MACHINE = "roamspace-0e57ed00";
const SECOND = "roamspace-0000000f";
const BYTES = 2 * 1024 ** 3;

describe.skipIf(IMAGE === undefined)("a lent container", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "lent-"));
  const docker = (...args: string[]) => {
    const { stdout, stderr, status } = spawnSync(engine, [...prefix, ...args], { encoding: "utf8" });
    assert.strictEqual(status, 0, stderr);
    return stdout.trim();
  };
  const use = <A, E>(what: (containers: WorkspaceContainers.WorkspaceContainers["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const built = yield* Layer.build(
            WorkspaceContainers.layer({
              engine: [engine, ...prefix],
              dns: [],
              loginFile: path.join(folder, "login.env"),
              asks: makeAsks(path.join(folder, "asks")),
              buildDir: folder,
              helperDir: folder,
              programsDir: folder,
              user: "1000:1000",
            }),
          );
          return yield* what(Context.get(built, WorkspaceContainers.WorkspaceContainers));
        }),
      ).pipe(Effect.provide(Layer.provideMerge(ProcessRunner.layer, NodeServices.layer))),
    );
  const makeKey = (name: string) => {
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(folder, name)]);
    const read = (file: string) => fs.readFileSync(path.join(folder, file), "utf8");
    return { key: read(name), publicKey: read(`${name}.pub`).split(" ").slice(0, 2).join(" ") };
  };
  const mine = makeKey("mine");
  const other = makeKey("other");
  const lend = async (seconds: number, idleMinutes: number, machine = MACHINE) => {
    const { port, hostKey } = await use((containers) =>
      containers.lend({
        ...{ machine, host: "lender", image: IMAGE!, address: "127.0.0.1", seconds, idleMinutes },
        ...{ publicKey: mine.publicKey, memoryBytes: BYTES },
      }),
    );
    const access = { address: { host: "127.0.0.1", port, user: "t3" }, key: mine.key, hostKey, own: "lender" };
    const place = fs.mkdtempSync(path.join(folder, "ssh-"));
    for (const [name, text] of Object.entries(sshFiles(access, place)))
      fs.writeFileSync(path.join(place, name), text, { mode: 0o600 });
    return ["-F", path.join(place, "ssh_config"), "-o", "ControlMaster=no", "-o", "ControlPath=none"];
  };
  const ssh = (to: string[], ...what: string[]) => spawnSync("ssh", [...to, "there", ...what], { encoding: "utf8" });
  /** Gives the exit code, and does not hold up another test. */
  const stay = (to: string[], what: string) =>
    new Promise<number | null>((resolve) => spawn("ssh", [...to, "there", what], { stdio: "ignore" }).on("close", resolve));
  const isRunning = async (machine: string) =>
    (await use((containers) => containers.lent)).some((one) => one.machine === machine && one.running);
  /** For five minutes. When all is well, it takes a moment. */
  const until = async (done: () => Promise<boolean>) => {
    for (const end = Date.now() + 300_000; Date.now() < end; ) {
      if (await done()) return true;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return false;
  };
  const endAll = async () => {
    for (const machine of [MACHINE, SECOND]) await use((containers) => containers.endLent(machine));
  };
  beforeAll(async () => {
    await endAll();
    await use((containers) => containers.fetch(IMAGE!));
    // The image can be from an older version.
    fs.writeFileSync(path.join(folder, "scripts/docs/newer.md"), "of this version");
  });
  afterAll(async () => {
    await endAll();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it("lets one key in, to an empty container with nothing of the machine", { timeout: 600_000 }, async () => {
    const to = await lend(600, 60);
    const { stdout, status, stderr } = ssh(to, "id -u; hostname; echo $PATH; echo $MISE_DATA_DIR; sudo id -u; sudo sh -c 'mknod /tmp/disk b 8 0 && head -c1 /tmp/disk' > /dev/null 2>&1; echo $?; ping -c1 127.0.0.1 > /dev/null; echo $?; sudo sh -c 'echo max > /sys/fs/cgroup/memory.max' 2> /dev/null; echo $?; sudo python3 -c 'import socket; socket.socket(socket.AF_PACKET, socket.SOCK_RAW)' 2> /dev/null; echo $?; sudo python3 -c 'import ctypes; c = ctypes.CDLL(None, use_errno=True); c.syscall(250, 0, -4, 0); print(ctypes.get_errno())'; env | grep -c LENT_; which away git node");
    assert.strictEqual(status, 0, stderr);
    const [uid, host, PATH, mise, root, disk, ping, memory, raw, keys, leaked, ...tools] = stdout.trim().split("\n");
    assert.deepStrictEqual([uid, host, mise, leaked, tools.length], ["1000", "lender", "/state/mise", "0", 3]);
    assert.include(PATH, "/state/mise/shims");
    assert.strictEqual(root, "0");
    // Not the disk, its own limit of memory, the traffic of others, or the machine's keys.
    for (const one of [disk, memory, raw]) assert.notStrictEqual(one, "0");
    // In a rootless Docker, such as that of a workspace, only root can ping.
    const rootless = docker("info", "-f", "{{.SecurityOptions}}").includes("rootless");
    assert.deepStrictEqual([ping, keys], [rootless ? "2" : "0", "38"]);

    const [known] = JSON.parse(docker("inspect", `${MACHINE}-lent`));
    assert.deepStrictEqual(known.Mounts, []);
    assert.deepStrictEqual(known.HostConfig.PortBindings["2222/tcp"].map((one: { HostIp: string }) => one.HostIp), ["127.0.0.1"]);
    assert.strictEqual(known.HostConfig.Privileged, false);
    assert.strictEqual(known.HostConfig.Memory, BYTES);
    assert.isAbove(known.HostConfig.PidsLimit, 0);
    assert.include(["no", ""], known.HostConfig.RestartPolicy.Name);
    assert.deepStrictEqual(Object.keys(known.NetworkSettings.Networks), ["roamspace-lent-apart"]);

    // Both sides of `away` have to be the same version.
    assert.strictEqual(ssh(to, "cat /opt/roamspace/docs/newer.md; away --help | grep -c ^Usage").stdout, "of this version1\n");

    // Nobody else, and no way further.
    const wrong = to.map((one) => one.replace(/ssh_config$/u, "wrong"));
    fs.writeFileSync(wrong[1]!, fs.readFileSync(to[1]!, "utf8").replace(/IdentityFile .*/u, `IdentityFile ${path.join(folder, "other")}`));
    const refused = ssh(wrong, "true");
    assert.strictEqual(refused.status, 255);
    assert.include(refused.stderr, "Permission denied");
    assert.isNotEmpty(other.publicKey);
    const tunnel = ssh([...to, "-o", "ExitOnForwardFailure=yes", "-R", "127.0.0.1:0:127.0.0.1:22"], "true");
    assert.notStrictEqual(tunnel.status, 0);

    // It gets the packages of the workspace. What Ubuntu does not have, does not hold up the others.
    const words = (input: object) => Buffer.from(JSON.stringify(input)).toString("base64");
    const packages = JSON.stringify({ packages: ["git", "ninja-build", "no-such-package", "git-", "app+1"], older: [] });
    const name = createHash("sha256").update(packages).digest("hex").slice(0, 16);
    const installed = ssh(to, `printf %s '${packages}' | away --there packages ${words({ name })} && away --there install ${words({ list: name })} && command -v ninja git`);
    assert.strictEqual(installed.stdout, "/usr/bin/ninja\n/usr/bin/git\n", installed.stderr);
    assert.include(installed.stderr, "Ubuntu does not have no-such-package git- app+1");

    // Whatever is in it, all of it goes.
    ssh(to, "mkdir -p /state/a/b && touch /state/a/b/c && chmod -R a-w /state/a");
    await use((containers) => containers.endLent(MACHINE));
    assert.deepStrictEqual(await use((containers) => containers.lent), []);
  });

  it("lends to two workspaces at the same time, which cannot reach each other", { timeout: 600_000 }, async () => {
    const [one, two] = await Promise.all([lend(600, 60), lend(600, 60, SECOND)]);
    const serve = "nohup node -e 'require(\"net\").createServer((c) => c.on(\"error\", () => {}).end(\"hello\")).listen(8000)' > /dev/null 2>&1 & timeout 300 bash -c 'until : < /dev/tcp/127.0.0.1/8000; do sleep 0.2; done' 2> /dev/null";
    assert.strictEqual(ssh(one, serve).status, 0);
    const [known] = JSON.parse(docker("inspect", `${MACHINE}-lent`));
    const { IPAddress } = known.NetworkSettings.Networks["roamspace-lent-apart"];
    const reach = (from: string[], host: string, seconds: number) => ssh(from, `timeout ${seconds} bash -c 'cat < /dev/tcp/${host}/8000'`).stdout;
    assert.strictEqual(reach(one, IPAddress, 300), "hello");
    assert.strictEqual(reach(two, IPAddress, 5), "");
    // Ending one leaves the other alone.
    await use((containers) => containers.endLent(MACHINE));
    assert.strictEqual(ssh(two, "echo here").stdout, "here\n");
    await use((containers) => containers.endLent(SECOND));
  });

  // These two mostly wait, so they run at the same time.
  it.concurrent("ends by itself when nobody is in it, and not before", { timeout: 600_000 }, async () => {
    // Its time is longer than this test, so that it can only end because of that.
    const to = await lend(3600, 0.25);
    // Scripts do this, and it is none of their business what else runs there.
    ssh(to, "pkill sleep; pkill node");
    assert.strictEqual(await stay(to, "timeout 30 tail -f /dev/null; true"), 0);
    assert.isTrue(await isRunning(MACHINE));
    assert.isTrue(await until(async () => !(await isRunning(MACHINE))));
  });

  it.concurrent("ends by itself after its time, also during a command", { timeout: 600_000 }, async () => {
    const to = await lend(15, 60, SECOND);
    const began = Date.now();
    assert.notStrictEqual(await stay(to, "sleep 100"), 0);
    assert.isBelow(Date.now() - began, 90_000);
    assert.isTrue(await until(async () => !(await isRunning(SECOND))));
  });
});
