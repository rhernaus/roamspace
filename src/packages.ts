/** What the service answers when an agent asks for Debian packages, with `apt-get install` or `away --install`. */
import * as Effect from "effect/Effect";

import type { Answer, Ask } from "./asks.ts";
import type { WorkspaceContainers } from "./Containers.ts";
import type { WorkspaceHost } from "./Host.ts";

export const answerInstall = Effect.fn("packages.answerInstall")(
  function* (
    ports: {
      readonly workspaces: Pick<WorkspaceHost["Service"], "status">;
      readonly containers: Pick<WorkspaceContainers["Service"], "install">;
    },
    name: string,
    { packages }: Ask,
    reply: (answer: Answer) => Effect.Effect<void>,
  ) {
    if (packages === undefined) return yield* reply({ state: "refused", text: "Name the packages." });
    // Whoever asks does not wait long for a first answer.
    yield* reply({ state: "working" });
    const { record, owned } = yield* ports.workspaces.status(name);
    if (!record || !owned) return yield* reply({ state: "failed", text: "This workspace is not active here, or the bucket does not answer." });
    const result = yield* Effect.result(ports.containers.install(record.workspace, packages));
    if (result._tag === "Failure") return yield* reply({ state: "failed", text: result.failure.detail });
    yield* Effect.logInfo("An agent installed Debian packages", { name, packages: packages.join(" ") });
    yield* reply({ state: "done" });
  },
  (effect, _ports, name, _ask, reply) =>
    Effect.catchCause(effect, (cause) =>
      Effect.andThen(
        Effect.logWarning(cause, { name }),
        reply({ state: "failed", text: "The service could not install it. The owner's log says why." }),
      ),
    ),
);
