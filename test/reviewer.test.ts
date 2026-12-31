/** Which program judges a command for `roamspace relay`, and how it starts. `scripts/check-reviewer.ts` asks real ones. */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { judgeWith, reviewersFor, type Verdict } from "../src/reviewer.ts";
import { textModelOf } from "../src/t3.ts";

const LOW: Verdict = { risk: "low", fits: "yes", reason: "Reads only." };
const settings = (instanceId: string, model: string, options?: object) =>
  JSON.stringify({ textGenerationModelSelection: { instanceId, model, ...options }, providerInstances: { codex_work: { driver: "codex" }, antigravity: { driver: "antigravity" } } });

it("takes the text generation model of T3 Code, if it is one of Claude Code or Codex", () => {
  assert.deepStrictEqual(textModelOf(settings("claudeAgent", "claude-haiku-5-5")), { agent: "claude", model: "claude-haiku-5-5" });
  assert.deepStrictEqual(textModelOf(settings("codex", "gpt-6-luna", { options: [{ id: "serviceTier", value: "fast" }, { id: "reasoningEffort", value: "low" }] })), { agent: "codex", model: "gpt-6-luna", effort: "low" });
  // An account that the user added.
  assert.deepStrictEqual(textModelOf(settings("codex_work", "gpt-6-luna")), { agent: "codex", model: "gpt-6-luna" });
  for (const none of ["", "{", "{}", "null", settings("antigravity", "gemini-4-neon"), settings("openai", "gpt-6-luna"), settings("codex", "--yolo")])
    assert.isUndefined(textModelOf(none), none);
});

it("asks the next one if one gives no answer, and says so if none does", async () => {
  const claude = JSON.stringify({ structured_output: LOW });
  /** What each prints. One that is not here fails, as it does without a sign-in. */
  const ask = async (chosen: string, answers: Record<string, string>) => {
    const asked: string[] = [];
    const verdict = await Effect.runPromise(
      judgeWith((args, input) => {
        if (args[0] === "cat") {
          assert.deepStrictEqual(args, ["cat", "/state/t3/userdata/settings.json"]);
          return Effect.succeed(chosen);
        }
        assert.strictEqual(input, "a command");
        const model = args.includes("--model") ? args[args.indexOf("--model") + 1]! : "codex";
        asked.push(model);
        return answers[model] === undefined ? Effect.fail({ message: "not signed in" }) : Effect.succeed(answers[model]);
      }, "a command").pipe(Effect.orElseSucceed(() => undefined)),
    );
    return [asked, verdict] as const;
  };
  assert.deepStrictEqual(await ask(settings("codex", "gpt-6-luna"), { "gpt-6-luna": JSON.stringify(LOW), sonnet: claude }), [["gpt-6-luna"], LOW]);
  assert.deepStrictEqual(await ask("{}", { sonnet: claude }), [["sonnet"], LOW]);
  // Someone with only Codex, who chose nothing.
  assert.deepStrictEqual(await ask("{}", { codex: JSON.stringify(LOW) }), [["sonnet", "codex"], LOW]);
  // Something else than a verdict is no answer.
  for (const odd of ["", "{}", "low", JSON.stringify({ ...LOW, reason: " " }), JSON.stringify({ ...LOW, fits: "maybe" }), claude])
    assert.deepStrictEqual(await ask(settings("codex", "gpt-6-luna"), { "gpt-6-luna": odd, sonnet: odd === claude ? "{}" : claude }), odd === claude ? [["gpt-6-luna", "sonnet", "codex"], undefined] : [["gpt-6-luna", "sonnet"], LOW]);
});

it("starts a program that an agent cannot change, without the settings and tools of one", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "reviewer-"));
  fs.mkdirSync(path.join(folder, "old"));
  const [claude, codex] = [reviewersFor({ agent: "claude", model: "haiku", effort: "low" })[0]!, reviewersFor({ agent: "codex", model: "gpt-6-luna", effort: "low" })[0]!];
  for (const { agent, args } of [claude, codex]) {
    assert.deepStrictEqual(args.slice(0, 6), ["/usr/bin/env", "PATH=/usr/local/bin:/usr/bin:/bin", "CLAUDE_CODE_DISABLE_CLAUDE_MDS=1", "ROAMSPACE_REVIEWER=1", "/bin/sh", "-c"]);
    const [program, ...rest] = args.map((one, i) => (i === 6 ? one.replace("/opt/roamspace/lib", folder).replace("/usr/local/bin", `${folder}/old`) : one));
    // Until a workspace restarts after an update, it only has the other one.
    for (const name of [`old/${agent}`, agent]) {
      // Says who it is, what it got, and what is in the files that it got.
      fs.writeFileSync(path.join(folder, name), `#!/bin/sh\necho "${name}"; cat; printf '%s\\n' "$@"; for one in "$@"; do case $one in model_instructions_file=*) cat "$(echo "$one" | cut -d'"' -f2)" ;; */verdict) cat "$one"; pwd ;; esac; done\n`, { mode: 0o755 });
      const said = execFileSync(program!, rest, { input: "the command\n", encoding: "utf8" });
      assert.isTrue(said.startsWith(`${name}\nthe command\n`), said.slice(0, 200));
      for (const part of ["You judge one shell command", '"fits":{"enum":["yes","no","unsure"]}', "--model\n", "low"]) assert.include(said, part);
      // Codex gets those in files, which are gone afterwards.
      if (agent === "codex") assert.isFalse(fs.existsSync(said.trimEnd().split("\n").at(-1)!));
    }
  }
  fs.rmSync(folder, { recursive: true });
  for (const [flag, value] of [["--tools", ""], ["--setting-sources", ""]]) assert.strictEqual(claude.args[claude.args.indexOf(flag!) + 1], value);
  assert.include(claude.args, "--strict-mcp-config");
  for (const part of ["--ephemeral", "--ignore-user-config", "read-only", "features.shell_tool=false", "features.hooks=false"]) assert.include(codex.args, part);
});
