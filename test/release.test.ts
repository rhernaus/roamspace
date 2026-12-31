/** What the job `release` on `main` does, with a stand-in for `gh`. */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, beforeEach, it } from "@effect/vitest";

const PAGE = `# Updating

## Notes for each version

### 1.1.0

**You have to do**

- Run this before the update,
  [on each machine](guide.md#saves):

  \`\`\`sh
  one &&
    two
  \`\`\`

**New**

- See [below](#100) and [the license](../LICENSE),
  or [elsewhere](https://example.com/a).
- More.

### 1.0.0

**New**

- Old.
`;
const ON_ITS_PAGE = `**You have to do**

- Run this before the update, [on each machine](https://github.com/rhernaus/roamspace/blob/v1.1.0/docs/guide.md#saves):

  \`\`\`sh
  one &&
    two
  \`\`\`

**New**

- See [below](https://github.com/rhernaus/roamspace/blob/v1.1.0/docs/updates.md#100) and [the license](https://github.com/rhernaus/roamspace/blob/v1.1.0/LICENSE), or [elsewhere](https://example.com/a).
- More.
`;

let home: string;
const file = (name: string) => path.join(home, name);
const read = (name: string) => fs.readFileSync(file(name), "utf8");
const release = (version: string) => {
  fs.writeFileSync(file("package.json"), JSON.stringify({ version }));
  return spawnSync(file("scripts/release.sh"), ["dist"], {
    encoding: "utf8",
    env: { PATH: `${home}:${process.env.PATH}`, RUNNER_TEMP: home, GITHUB_REPOSITORY: "some/project", GITHUB_SHA: "c0ffee" },
  });
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "release-"));
  for (const name of ["scripts", "docs"]) fs.mkdirSync(file(name));
  for (const name of ["scripts/release.sh", "scripts/notes.mjs"]) fs.copyFileSync(name, file(name));
  fs.writeFileSync(file("docs/updates.md"), PAGE);
  fs.writeFileSync(file("releases"), "v1.0.0\n");
  fs.writeFileSync(file("gh"), `#!/bin/bash
case "$1 $2" in
  "release list") cat "$RUNNER_TEMP/releases" ;;
  "release create") echo "$3" >> "$RUNNER_TEMP/releases"; echo "$*" >> "$RUNNER_TEMP/created" ;;
  *) exit 1 ;;
esac`, { mode: 0o755 });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it("a version without a release gets one, of exactly this commit and with its own notes, and only once", () => {
  const first = release("1.1.0");
  assert.strictEqual(first.status, 0, first.stderr);
  const created = `release create v1.1.0 --repo some/project --target c0ffee --title v1.1.0 --notes-file ${file("notes.md")} dist/roamspace-linux-x64 dist/SHA256SUMS\n`;
  assert.strictEqual(read("created"), created);
  assert.strictEqual(read("notes.md"), ON_ITS_PAGE);
  // Another merge soon after it has the same version.
  const second = release("1.1.0");
  assert.deepStrictEqual([second.status, second.stdout], [0, "1.1.0 has a release already, so there is nothing to do.\n"]);
  assert.strictEqual(read("created"), created);
});

it("without notes that say what to do, or if GitHub does not answer, it fails and releases nothing", () => {
  for (const version of ["1.2.0", "1.0.0"]) {
    fs.writeFileSync(file("releases"), "");
    const { status, stderr } = release(version);
    assert.notStrictEqual(status, 0);
    assert.include(stderr, `docs/updates.md has no notes for ${version}`);
  }
  fs.rmSync(file("releases"));
  assert.notStrictEqual(release("1.1.0").status, 0);
  assert.isFalse(fs.existsSync(file("created")));
});
