import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";

import { command, version } from "./cli.ts";
import { isReader } from "./threads.ts";

// Over SSH, the other side can leave during a start of many minutes. Its next step then has nobody to tell, and must not end it halfway.
for (const out of [process.stdout, process.stderr]) out.on("error", () => {});

// Then it does what src/threads.ts says, and nothing else.
if (!isReader)
  Command.run(command, { version }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NodeHttpClient.layerUndici)),
    NodeRuntime.runMain,
  );
