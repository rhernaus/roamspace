/** Which files make a new image, and which reach a workspace that runs. */
import { assert, it } from "@effect/vitest";

import { programsFor, RECIPE, SCRIPTS, SYSTEM } from "../src/image.ts";

it("each file goes to /opt/roamspace, or makes a new image", () => {
  assert.deepStrictEqual(Object.keys(SYSTEM), ["Dockerfile", "gitconfig", "known_hosts", "sudoers", "tint2rc"]);
  // `saves.mjs` goes to three places, and `pkill.sh` to two.
  assert.lengthOf(Object.keys(SCRIPTS), Object.keys(RECIPE).length - Object.keys(SYSTEM).length + 3);
  const of = (name: string) => ({ ...SCRIPTS[name], text: undefined });
  assert.deepStrictEqual(of("bin/away"), { text: undefined, mode: 0o755 });
  assert.deepStrictEqual(of("docs/guide.md"), { text: undefined, mode: 0o644 });
  assert.deepStrictEqual(of("lib/bash-env"), { text: undefined, mode: 0o644 });
  assert.strictEqual(SCRIPTS["share/main.html"]!.text, RECIPE["main.html"]);
  // A container that needs something else keeps the scripts that it can work with.
  assert.notStrictEqual(programsFor("a", 1), programsFor("a", 2));
});
