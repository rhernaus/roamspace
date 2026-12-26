import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeAsks } from "../src/asks.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";

/** An engine that gives these states and these answers to `exec`, one after the other. */
const makeEngine = (
  engine: string,
  states: string[],
  answers: Array<Partial<ProcessRunner.ProcessOutput>>,
) => {
  const ran: Array<ProcessRunner.ProcessInput> = [];
  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
    Effect.sync(() => {
      const answer = { code: 0, stdout: "", stderr: "" };
      if (input.args[0] === "ps") return { ...answer, stdout: `roamspace-w1\t${states.shift() ?? "running"}` };
      ran.push(input);
      return { ...answer, ...answers.shift() };
    });
  const layer = WorkspaceContainers.layer({
    engine: [engine],
    dns: [],
    loginFile: "",
    asks: makeAsks("/nonexistent"),
    buildDir: "",
    helperDir: "",
    user: "1:1",
  }).pipe(Layer.provide(Layer.succeed(ProcessRunner.ProcessRunner, { run, show: run })));
  const enter = Effect.flatMap(WorkspaceContainers.WorkspaceContainers, (containers) =>
    containers.enter("w1", ["tar", "-x"], { terminal: false }),
  ).pipe(Effect.provide(layer), Effect.provide(NodeServices.layer));
  return { ran, enter };
};

// Each engine says it in another way when the command was about to start.
const REFUSED = {
  podman: [
    "Error: can only create exec sessions on running containers: container state improper\n",
    "Error: can only start exec sessions when their container is running: container state improper\n",
  ],
  docker: [
    "Error response from daemon: Container roamspace-w1 is paused, unpause the container before exec\n",
    "unable to upgrade to tcp, received 409\n",
  ],
};

it.live.each(["podman", "docker"] as const)(
  "with %s, a command waits for a save, also for one that begins just before it",
  (name) =>
    Effect.gen(function* () {
      const refused = REFUSED[name].map((stderr) => ({ code: 255, stderr }));
      const { ran, enter } = makeEngine(name, ["paused", "running"], [...refused, { code: 3 }]);
      assert.strictEqual(yield* enter, 3);
      assert.lengthOf(ran, 3);
      assert.deepEqual(ran[2]!.args, ["exec", "-i", "roamspace-w1", "tar", "-x"]);
      assert.deepEqual(ran[2]!.stdin, { caller: true });
    }),
);

it.live("a command that ran never runs again, whatever it says", () =>
  Effect.gen(function* () {
    // Such as `docker exec` in a workspace, on a container of its own.
    const stderr = "Error response from daemon: Container db is paused, unpause the container before exec\n";
    const { ran, enter } = makeEngine("docker", [], [{ code: 1, stderr }]);
    assert.strictEqual(yield* enter, 1);
    assert.lengthOf(ran, 1);
  }),
);

it.live("a workspace that does not run is an error, not a wait", () =>
  Effect.gen(function* () {
    const { ran, enter } = makeEngine("podman", ["exited"], []);
    assert.include((yield* Effect.flip(enter)).message, "does not run here");
    assert.lengthOf(ran, 0);
  }),
);
