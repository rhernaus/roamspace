/** What the service answers when an agent asks for Debian packages, with `apt-get install` or `away --install`. */
import * as Effect from "effect/Effect";

import type { Answer, Ask } from "./asks.ts";
import type { WorkspaceHost } from "./Host.ts";

export const answerInstall = Effect.fn("packages.answerInstall")(
  function* (
    workspaces: Pick<WorkspaceHost["Service"], "install">,
    name: string,
    { packages }: Ask,
    reply: (answer: Answer) => Effect.Effect<void>,
  ) {
    if (packages === undefined) return yield* reply({ state: "refused", text: "Name the packages." });
    // Whoever asks does not wait long for a first answer.
    yield* reply({ state: "working" });
    yield* workspaces.install(name, packages);
    yield* Effect.logInfo("An agent installed Debian packages", { name, packages: packages.join(" ") });
    yield* reply({ state: "done" });
  },
  (effect, _workspaces, name, _ask, reply) =>
    effect.pipe(
      Effect.catch((error) => reply({ state: "failed", text: error._tag === "ContainerError" ? error.detail : error.message })),
      Effect.catchCause((cause) =>
        Effect.andThen(
          Effect.logWarning(cause, { name }),
          reply({ state: "failed", text: "The service could not install it. The owner's log says why." }),
        ),
      ),
    ),
);
