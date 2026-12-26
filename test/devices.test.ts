/** What a workspace with `--devices` gets, on machines that are only a folder here. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { makeAsks } from "../src/asks.ts";
import * as WorkspaceContainers from "../src/Containers.ts";
import * as ProcessRunner from "../src/ProcessRunner.ts";

/** `files` has the mode of each device, or the text of a file. */
const devicesOf = (files: Readonly<Record<string, number | string>>) =>
  Effect.gen(function* () {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "devices-"));
    yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(root, { recursive: true, force: true })));
    for (const [name, value] of Object.entries(files)) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof value === "string" ? value : "");
      if (typeof value === "number") fs.chmodSync(file, value);
    }
    const built = yield* Layer.build(
      WorkspaceContainers.layer({
        engine: ["podman"],
        dns: [],
        loginFile: "",
        asks: makeAsks(path.join(root, "asks")),
        buildDir: root,
        helperDir: root,
        programsDir: root,
        user: "1000:1000",
        root,
      }),
    );
    return yield* Context.get(built, WorkspaceContainers.WorkspaceContainers).devices;
  }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(ProcessRunner.layer, NodeServices.layer)));

const NVIDIA = { "dev/nvidiactl": 0o666, "dev/nvidia0": 0o666 };

it.effect("a machine without devices gives none, and does not fail", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* devicesOf({}), { flags: [], found: [], problems: [] });
  }),
);

it.effect("Podman hands on this user's own groups, says which one is missing, and never gives the device of the monitors", () =>
  Effect.gen(function* () {
    const files = { "dev/kvm": 0o666, "dev/dri/card0": 0o666, "dev/dri/renderD128": 0o666, "dev/dri/by-path/x": 0o666 };
    assert.deepEqual(yield* devicesOf(files), { flags: ["--device=/dev/kvm", "--device=/dev/dri/renderD128"], found: ["KVM", "GPU"], problems: [] });
    assert.deepEqual((yield* devicesOf({ "dev/kvm": 0o660 })).flags, ["--device=/dev/kvm", "--group-add=keep-groups"]);
    const { flags, found, problems } = yield* devicesOf({ "dev/kvm": 0o000, "dev/dri/renderD128": 0o666 });
    assert.deepEqual([flags, found], [["--device=/dev/dri/renderD128"], ["GPU"]]);
    assert.lengthOf(problems, 1);
    assert.include(problems[0], 'usermod -aG kvm "$USER"');
  }),
);

it.effect("an NVIDIA GPU needs the description that its own tool writes", () =>
  Effect.gen(function* () {
    const without = yield* devicesOf(NVIDIA);
    assert.deepEqual([without.flags, without.found], [[], []]);
    assert.include(without.problems[0], "nvidia-ctk cdi generate");
    const described = yield* devicesOf({ ...NVIDIA, "etc/cdi/nvidia.yaml": "kind: nvidia.com/gpu\n" });
    assert.deepEqual(described, { flags: ["--device=nvidia.com/gpu=all"], found: ["NVIDIA"], problems: [] });
  }),
);
