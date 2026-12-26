import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

import type { WorkspaceContainers } from "./Containers.ts";

/** Gets a static program out of an image, unless it is there. It runs on the host and needs no user mapping. */
export const installTool = Effect.fn("installTool")(function* (
  fs: FileSystem.FileSystem,
  containers: WorkspaceContainers["Service"],
  tool: { readonly image: string; readonly source: string; readonly binary: string },
) {
  if (yield* fs.exists(tool.binary)) return;
  const extracted = `${tool.binary}.extracted`;
  const partial = `${tool.binary}.partial`;
  yield* containers.extract(tool.image, tool.source, extracted);
  // The engine may run as root and own what it wrote. A copy is ours.
  yield* fs.copyFile(extracted, partial);
  yield* fs.remove(extracted, { force: true });
  yield* fs.chmod(partial, 0o700);
  yield* fs.rename(partial, tool.binary);
});
