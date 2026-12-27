/** A registry shared by both checks. No Docker or Podman needed. */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

let home: string;
const file = (name: string) => path.join(home, name);
const read = (name: string) => fs.readFileSync(file(name), "utf8");
const run = (engine: string, main = false) => {
  fs.writeFileSync(file("env"), "");
  return spawnSync("test/ci-base.sh", [engine], {
    cwd: home,
    env: {
      PATH: home + ":" + process.env.PATH, RUNNER_TEMP: home, GITHUB_ENV: file("env"),
      GITHUB_REPOSITORY: "Some/Project", GITHUB_ACTOR: "user", GH_TOKEN: "dummy",
      GITHUB_EVENT_NAME: main ? "push" : "pull_request", GITHUB_REF: main ? "refs/heads/main" : "refs/pull/1/merge",
    },
  }).status;
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "ci-base-"));
  for (const name of ["test/ci-base.sh", "image/Dockerfile"]) {
    fs.mkdirSync(path.dirname(file(name)));
    fs.copyFileSync(name, file(name));
  }
  fs.writeFileSync(file("date"), "#!/bin/bash\necho 2026-52\n", { mode: 0o755 });
  fs.writeFileSync(file("docker"), `#!/bin/bash
case $1 in
  login) cat > /dev/null ;;
  manifest) [ -f "$RUNNER_TEMP/registry" ] && [ "$3" = "$(cat "$RUNNER_TEMP/registry")" ] ;;
  build) cat > "$RUNNER_TEMP/base" ;;
  push) echo "$2" > "$RUNNER_TEMP/registry" ;;
  pull) [ "$3" = "$(cat "$RUNNER_TEMP/registry")" ] ;;
  tag) echo "$3" > "$RUNNER_TEMP/tag" ;;
  *) exit 1 ;;
esac`, { mode: 0o755 });
  fs.symlinkSync("docker", file("podman"));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it("only main fills the cache, and both engines build the rest of the real recipe", () => {
  assert.notStrictEqual(run("publish"), 0);
  assert.isFalse(fs.existsSync(file("registry")));
  assert.strictEqual(run("publish", true), 0);
  assert.match(read("registry"), /^ghcr\.io\/some\/project\/ci-base:2026-52-/u);
  assert.notMatch(read("base"), /^(COPY|ADD|ARG) /imu);
  assert.include(read("base"), "apt-get install");
  for (const engine of ["docker", "podman"]) {
    assert.strictEqual(run(engine), 0);
    assert.strictEqual(read("env"), `CI_DOCKERFILE=${file("Dockerfile")}\n`);
    assert.strictEqual(read("Dockerfile").replace("FROM " + read("tag"), () => read("base")), read("image/Dockerfile"));
  }
});

it("builds from scratch if the base is absent or changed, and always uses this checkout's scripts", () => {
  assert.strictEqual(run("docker"), 0);
  assert.strictEqual(read("env"), "");
  assert.strictEqual(run("publish", true), 0);
  fs.appendFileSync(file("image/Dockerfile"), "\nRUN echo new\n");
  assert.strictEqual(run("podman"), 0);
  assert.include(read("Dockerfile"), "RUN echo new");
  fs.writeFileSync(file("image/Dockerfile"), "# new base\n" + read("image/Dockerfile"));
  assert.strictEqual(run("podman"), 0);
  assert.strictEqual(read("env"), "");
});

it("reuses last week's base only until main has made a new one", () => {
  assert.strictEqual(run("publish", true), 0);
  fs.unlinkSync(file("base"));
  assert.strictEqual(run("publish", true), 0);
  assert.isFalse(fs.existsSync(file("base")));
  fs.writeFileSync(file("date"), '#!/bin/bash\nif [ "$2" = -d ]; then echo 2026-52; else echo 2026-53; fi\n');
  assert.strictEqual(run("docker"), 0);
  assert.include(read("env"), "CI_DOCKERFILE=");
  assert.strictEqual(run("publish", true), 0);
  assert.include(read("registry"), ":2026-53-");
  fs.writeFileSync(file("date"), "#!/bin/bash\necho 2027-02\n");
  assert.strictEqual(run("docker"), 0);
  assert.strictEqual(read("env"), "");
});
