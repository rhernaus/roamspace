/** Which files make a new image, and which only a new folder with programs, or nothing new at all. */
import { assert, it } from "@effect/vitest";

import { programsFor, RECIPE, SCRIPTS, SYSTEM } from "../src/image.ts";

it("each file goes to /opt/roamspace, or makes a new image", () => {
  assert.deepStrictEqual(Object.keys(SYSTEM), ["Dockerfile", "gitconfig", "known_hosts", "sudoers", "tint2rc"]);
  assert.lengthOf(Object.keys(SCRIPTS), Object.keys(RECIPE).length - Object.keys(SYSTEM).length);
  const of = (name: string) => ({ ...SCRIPTS[name], text: undefined });
  assert.deepStrictEqual(of("bin/away"), { text: undefined, mode: 0o755, atOnce: true });
  assert.deepStrictEqual(of("docs/guide.md"), { text: undefined, mode: 0o644, atOnce: true });
  assert.deepStrictEqual(of("lib/bash-env"), { text: undefined, mode: 0o644, atOnce: false });
  assert.strictEqual(SCRIPTS["share/main.html"]!.text, RECIPE["main.html"]);
  // A new file waits for a restart, unless someone looked if it can do without.
  const atOnce = Object.entries(SCRIPTS).flatMap(([name, one]) => (one.atOnce && !name.startsWith("docs/") ? [name] : []));
  assert.deepStrictEqual(atOnce.sort(), ["bin/apt-get", "bin/away", "bin/docker", "bin/start-lent", "bin/systemctl", "bin/workspace-doctor", "bin/workspace-save", "lib/agents.md", "lib/missing"]);
  assert.notStrictEqual(programsFor("a", "options"), programsFor("a", "others"));
});
