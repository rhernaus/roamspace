/** The update of an agent by image/upkeep.sh, with an npm that only pretends. Whatever goes wrong, the old one still works. */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

const PACKAGE = "@openai/codex";
let home = "";
const at = (...names: string[]) => path.join(home, ...names);
const modules = (...names: string[]) => at(".local/lib/node_modules", PACKAGE, ...names);
const script = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/bash\n${text}\n`, { mode: 0o755 });
};
const update = () => {
  const text = fs.readFileSync("image/upkeep.sh", "utf8");
  const functions = text.slice(0, text.indexOf('\nmkdir -p "$here"')).replace("here=$HOME/.local/state/roamspace", 'here="$HOME/here"');
  const { status } = spawnSync("bash", ["-c", `${functions}\nmkdir -p "$here"; try codex Codex ${PACKAGE}`], {
    env: { CLAUDE_CONFIG_DIR: home, HOME: home, PATH: `${at("bin")}:${process.env.PATH}` },
  });
  assert.strictEqual(status, 0);
  return fs.existsSync(at("here/failed-codex")) ? "failed" : "fine";
};
const version = () => spawnSync(at(".local/bin/codex"), { encoding: "utf8" }).stdout?.trim();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "upkeep-"));
  script(modules("bin/codex"), "echo 1.0.0");
  fs.writeFileSync(modules("package.json"), '{"version":"1.0.0"}');
  fs.mkdirSync(at(".local/bin"), { recursive: true });
  fs.symlinkSync(`../lib/node_modules/${PACKAGE}/bin/codex`, at(".local/bin/codex"));
  // npm view <package> version, and npm install -g --prefix <folder> …
  script(at("bin/npm"), `[ "$1" != view ] || { echo 2.0.0; exit; }
[ ! -e "$HOME/offline" ] || exit 1
to=$4/lib/node_modules/${PACKAGE}; mkdir -p "$to/bin" "$4/bin"; echo '{"version":"2.0.0"}' > "$to/package.json"
printf '#!/bin/bash\\n%s\\n' "$(cat "$HOME/broken" 2> /dev/null || echo echo 2.0.0)" > "$to/bin/codex"; chmod 755 "$to/bin/codex"
ln -s ../lib/node_modules/${PACKAGE}/bin/codex "$4/bin/codex"`);
});
afterEach(() => {
  spawnSync("chmod", ["-R", "u+w", home]);
  fs.rmSync(home, { recursive: true, force: true });
});

it("installs the newest one, and leaves nothing behind", () => {
  assert.strictEqual(update(), "fine");
  assert.strictEqual(version(), "2.0.0");
  assert.deepStrictEqual(fs.readdirSync(path.dirname(modules())), ["codex"]);
  assert.deepStrictEqual(fs.readdirSync(at("here")), []);
  // There is nothing to do anymore.
  fs.writeFileSync(at("offline"), "");
  assert.strictEqual(update(), "fine");
});

it("keeps the old one if the new one does not arrive, does not start, or has no place to go", () => {
  fs.writeFileSync(at("offline"), "");
  assert.strictEqual(update(), "failed");
  assert.strictEqual(version(), "1.0.0");
  fs.rmSync(at("offline"));

  fs.writeFileSync(at("broken"), "exit 1");
  assert.strictEqual(update(), "failed");
  assert.strictEqual(version(), "1.0.0");
  fs.rmSync(at("broken"));

  // What an earlier update left, and nobody can remove.
  fs.mkdirSync(`${modules()}.old/stuck/file`, { recursive: true });
  fs.chmodSync(`${modules()}.old/stuck`, 0o500);
  assert.strictEqual(update(), "failed");
  assert.strictEqual(version(), "1.0.0");
  fs.chmodSync(`${modules()}.old/stuck`, 0o700);

  // The copy of its command stops halfway, such as with a full disk. That must not be where the old one is.
  script(at("bin/cp"), 'rm -f "${@: -1}"; echo half > "${@: -1}"; exit 1');
  assert.strictEqual(update(), "failed");
  assert.strictEqual(version(), "1.0.0");
  assert.deepStrictEqual(fs.readdirSync(at(".local/bin")), ["codex"]);
  fs.rmSync(at("bin/cp"));
  // Its command cannot be replaced.
  fs.chmodSync(at(".local/bin"), 0o500);
  assert.strictEqual(update(), "failed");
  assert.strictEqual(version(), "1.0.0");
  fs.chmodSync(at(".local/bin"), 0o700);

  assert.strictEqual(update(), "fine");
  assert.strictEqual(version(), "2.0.0");
  assert.deepStrictEqual(fs.readdirSync(at(".local/bin")), ["codex"]);
});

it("waits while it runs", async () => {
  // Not a copy of `sleep`: in some systems, all such commands are one program that looks at its own name.
  fs.copyFileSync("/bin/bash", modules("bin/engine"));
  fs.chmodSync(modules("bin/engine"), 0o755);
  const engine = spawn(modules("bin/engine"), ["-c", "echo here; read -r"], { stdio: ["pipe", "pipe", "ignore"] });
  await new Promise((resolve) => engine.stdout.once("data", resolve));
  assert.strictEqual(update(), "fine");
  assert.strictEqual(version(), "1.0.0");
  const ended = new Promise((resolve) => engine.once("exit", resolve));
  engine.stdin.end();
  await ended;
  assert.strictEqual(update(), "fine");
  assert.strictEqual(version(), "2.0.0");
});
