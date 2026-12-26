import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as WorkspaceContents from "../src/Contents.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";

// Other systems have another `find`, and root can read everything.
it.live.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
  "finds what no save can hold, also among the owner's own files",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "roamspace-"));
      const at = (name: string) => NodePath.join(root, name);
      for (const folder of ["cache", "closed", "listed"]) NodeFS.mkdirSync(at(folder));
      for (const file of ["plain", "none", "cache/none", "closed/in", "listed/in"]) NodeFS.writeFileSync(at(file), "x");
      NodeFS.symlinkSync("nowhere", at("link"));
      for (const name of ["none", "cache/none", "closed"]) NodeFS.chmodSync(at(name), 0);
      NodeFS.chmodSync(at("listed"), 0o600);
      const contents = yield* WorkspaceContents.WorkspaceContents;
      const found = yield* contents.unreadable(root);
      for (const name of ["closed", "listed"]) NodeFS.chmodSync(at(name), 0o700);
      NodeFS.rmSync(root, { recursive: true });
      assert.deepEqual([...found].sort(), ["closed", "listed", "none"].map(at));
    }).pipe(
      Effect.provide(
        WorkspaceContents.layer.pipe(Layer.provide(ProcessRunner.layer), Layer.provide(NodeServices.layer)),
      ),
    ),
);
