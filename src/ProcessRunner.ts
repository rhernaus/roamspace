import { spawn, type StdioOptions } from "node:child_process";
import { createReadStream } from "node:fs";

import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

/** The command did not run to its end. A command that ends with an error is a result. */
export class ProcessError extends Schema.TaggedError<ProcessError>()("ProcessError", {
  command: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `${this.command} ${this.detail}`;
  }
}

export interface ProcessInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string;
  /** Replaces the inherited environment when given. */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeout?: Duration.Input;
  /** Also stops what the command started. It then has no terminal, so not for one that can ask something. */
  readonly group?: boolean;
  readonly stdin?: string | { readonly file: string };
}

export interface ProcessOutput {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class ProcessRunner extends Context.Service<
  ProcessRunner,
  {
    readonly run: (input: ProcessInput) => Effect.Effect<ProcessOutput, ProcessError>;
    /** Shows the command's output as it comes, and returns its exit code. */
    readonly show: (input: ProcessInput) => Effect.Effect<number, ProcessError>;
  }
>()("roamspace/ProcessRunner") {}

const MAX_OUTPUT = 8 * 1024 * 1024;
const KILL_AFTER_MS = 5_000;

const launch = (input: ProcessInput, output: "collect" | "show") =>
  Effect.callback<ProcessOutput, ProcessError>((resume) => {
    const shown = output === "show" ? "inherit" : "pipe";
    const stdio: StdioOptions = [input.stdin === undefined ? "ignore" : "pipe", shown, shown];
    const child = spawn(input.command, [...input.args], {
      stdio,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.env === undefined ? {} : { env: { ...input.env } }),
      ...(input.group === true ? { detached: true } : {}),
    });
    const stop = (signal: "SIGTERM" | "SIGKILL") => {
      if (input.group !== true) return void child.kill(signal);
      try {
        process.kill(-child.pid!, signal);
      } catch {} // Nothing is left.
    };
    const collect = (stream: NodeJS.ReadableStream | null) => {
      let text = "";
      stream?.setEncoding("utf8");
      // The end says how it went.
      stream?.on("data", (chunk: string) => (text = (text + chunk).slice(-MAX_OUTPUT)));
      return () => text;
    };
    const [stdout, stderr] = [collect(child.stdout), collect(child.stderr)];
    const failed = (detail: string) =>
      resume(Effect.fail(new ProcessError({ command: input.command, detail })));
    child.on("error", (error) => failed(`did not start: ${error.message}`));
    child.on("close", (code, signal) =>
      code === null
        ? failed(`was stopped by ${signal}`)
        : resume(Effect.succeed({ code, stdout: stdout(), stderr: stderr() })),
    );
    if (child.stdin !== null) {
      // A command that ends early closes its input. Its exit code tells.
      child.stdin.on("error", () => {});
      if (typeof input.stdin === "string") child.stdin.end(input.stdin);
      else if (input.stdin !== undefined)
        createReadStream(input.stdin.file)
          .on("error", (error) => {
            stop("SIGTERM");
            failed(`got no input: ${error.message}`);
          })
          .pipe(child.stdin);
    }
    return Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
            // What it started can still hold its output.
            if (child.pid !== undefined && input.group === true) stop("SIGKILL");
            return resolve();
          }
          const force = setTimeout(() => stop("SIGKILL"), KILL_AFTER_MS);
          child.once("exit", () => {
            clearTimeout(force);
            if (input.group === true) stop("SIGKILL");
            resolve();
          });
          stop("SIGTERM");
        }),
    );
  }).pipe(
    Effect.timeout(input.timeout ?? "1 minute"),
    Effect.catchTag("TimeoutError", () =>
      Effect.fail(
        new ProcessError({
          command: input.command,
          detail: `did not finish within ${Duration.format(Duration.fromInputUnsafe(input.timeout ?? "1 minute"))}`,
        }),
      ),
    ),
  );

export const layer = Layer.succeed(ProcessRunner, {
  run: (input) => launch(input, "collect"),
  show: (input) => Effect.map(launch(input, "show"), ({ code }) => code),
});
