import { spawn, type StdioOptions } from "node:child_process";
import { createReadStream } from "node:fs";
import { constants } from "node:os";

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
  /** `caller`: what this program itself gets as input. */
  readonly stdin?: string | { readonly file: string } | { readonly caller: true };
  /** Only these lines of the output, for a command that says far more than anyone needs. */
  readonly lines?: (line: string) => boolean;
  /** How many characters of the output stay, from its end. */
  readonly most?: number;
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

/** What a program in a workspace printed, for the owner's terminal. An agent can have changed that program, and a terminal does what some signs say. */
export const plain = (text: string) => text.replace(/[^\P{C}\n\t]/gu, "");

const MAX_OUTPUT = 8 * 1024 * 1024;
const KILL_AFTER_MS = 5_000;

const launch = (input: ProcessInput, output: "collect" | "show") =>
  Effect.callback<ProcessOutput, ProcessError>((resume) => {
    const shown = output === "show" ? "inherit" : "pipe";
    const own = typeof input.stdin === "object" && "caller" in input.stdin;
    const stdin = input.stdin === undefined ? "ignore" : own ? "inherit" : "pipe";
    const stdio: StdioOptions = [stdin, shown, shown];
    const child = spawn(input.command, [...input.args], {
      stdio,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.env === undefined ? {} : { env: { ...input.env } }),
      ...(input.group === true ? { detached: true } : {}),
    });
    /** False if it cannot be stopped. */
    const stop = (signal: "SIGTERM" | "SIGKILL"): boolean => {
      if (input.group !== true) return child.kill(signal);
      try {
        process.kill(-child.pid!, signal);
      } catch {} // Nothing is left.
      return true;
    };
    const collect = (stream: NodeJS.ReadableStream | null, wanted?: (line: string) => boolean) => {
      let text = "";
      let rest = "";
      stream?.setEncoding("utf8");
      // The end says how it went.
      const add = (more: string) => (text = (text + more).slice(-(input.most ?? MAX_OUTPUT)));
      stream?.on("data", (chunk: string) => {
        if (wanted === undefined) return add(chunk);
        const lines = (rest + chunk).split("\n");
        rest = lines.pop()!;
        add(lines.filter(wanted).map((line) => `${line}\n`).join(""));
      });
      return () => (rest !== "" && wanted?.(rest) === true ? text + rest : text);
    };
    const [stdout, stderr] = [collect(child.stdout, input.lines), collect(child.stderr)];
    const failed = (detail: string) =>
      resume(Effect.fail(new ProcessError({ command: input.command, detail })));
    child.on("error", (error) => failed(`did not start: ${error.message}`));
    child.on("close", (code, signal) =>
      code === null && output === "collect"
        ? failed(`was stopped by ${signal}`)
        : resume(
            Effect.succeed({
              // As a shell tells it, such as after `| head`.
              code: code ?? 128 + constants.signals[signal!],
              stdout: stdout(),
              stderr: stderr(),
            }),
          ),
    );
    if (child.stdin !== null) {
      // A command that ends early closes its input. Its exit code tells.
      child.stdin.on("error", () => {});
      if (typeof input.stdin === "string") child.stdin.end(input.stdin);
      else if (input.stdin !== undefined && "file" in input.stdin)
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
          // Nobody can stop what runs as another user, such as with sudo. Then this does not wait for it.
          if (!stop("SIGTERM")) {
            clearTimeout(force);
            resolve();
          }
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
