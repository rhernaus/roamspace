import { randomUUID } from "node:crypto";

import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import type { WorkspaceContainers } from "./Containers.ts";
import { step } from "./steps.ts";

/** Gets a static program out of an image, unless it is there. It runs on the host and needs no user mapping. */
export const installTool = Effect.fn("installTool")(function* (
  fs: FileSystem.FileSystem,
  containers: WorkspaceContainers["Service"],
  tool: { readonly name: string; readonly image: string; readonly source: string; readonly binary: string },
) {
  if (yield* fs.exists(tool.binary)) return;
  yield* step(`Getting ${tool.name}`);
  // The service and a command can do this at the same time.
  const extracted = `${tool.binary}.${randomUUID()}`;
  const partial = `${extracted}.partial`;
  yield* Effect.gen(function* () {
    yield* containers.extract(tool.image, tool.source, extracted);
    // The engine may run as root and own what it wrote. A copy is ours.
    yield* fs.copyFile(extracted, partial);
    yield* fs.chmod(partial, 0o700);
    yield* fs.rename(partial, tool.binary);
  }).pipe(
    Effect.ensuring(
      Effect.forEach([extracted, partial], (file) => Effect.ignore(fs.remove(file, { force: true }))),
    ),
  );
});
