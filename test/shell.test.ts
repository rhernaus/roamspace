/**
 * Do the shells of the real Claude Code and Codex find the agent's screen? A model of our own (model.mjs) runs commands in them.
 * Without these two programs there is nothing to test. workspace.test.ts does the same in the real image.
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest";

const IMAGE = path.resolve(process.env.SCREENS_IMAGE ?? "image");
const able = ["claude", "codex"].every((name) => spawnSync("which", [name]).status === 0);
// Codex does not want its folder in /tmp.
const folder = fs.mkdtempSync(path.join(able ? os.homedir() : os.tmpdir(), ".shell-test-"));
const file = (name: string) => path.join(folder, name);
const read = (name: string) => fs.readFileSync(file(name), "utf8");

type Environment = Record<string, string>;
const env = { ...process.env, SCREENS_DIR: folder, BASH_ENV: file("bash-env"), CLAUDE_CONFIG_DIR: file("claude"), CODEX_HOME: file("codex"), CODEX_SQLITE_HOME: file("codex") } as Environment;
// With those of SSH, as on a machine that lends, Bash reads other files at its start.
for (const name of ["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "SHLVL", "DISPLAY", "CLAUDECODE", "CLAUDE_ENV_FILE", "ROAMSPACE_DISPLAY", "ROAMSPACE_SESSION", "ROAMSPACE_SESSIONS", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) delete env[name];

/** Starts a model for these commands. Gives its port, and what the commands said once the agent is done. */
const model = async (commands: string[]) => {
  const child = spawn("node", ["test/model.mjs", ...commands], { stdio: ["ignore", "pipe", "inherit"] });
  const lines = readline.createInterface(child.stdout);
  const outputs: string[] = [];
  const port = await new Promise<string>((resolve) => lines.once("line", resolve));
  lines.on("line", (line) => outputs.push(JSON.parse(line)));
  return { port, outputs, end: () => new Promise<void>((resolve) => { child.on("close", () => resolve()); child.kill(); }) };
};
type Start = { command: string; args: string[]; more: Environment };
const run = ({ command, args, more }: Start) =>
  new Promise<string>((resolve) => {
    const child = spawn(command, args, { cwd: file("work"), env: { ...env, ...more }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (out += data));
    child.on("close", () => resolve(out));
  });
const claude = (port: string): Start =>
  ({ command: "claude", args: ["-p", "hi", "--model", "claude-sonnet-5-6", "--dangerously-skip-permissions"], more: { ANTHROPIC_AUTH_TOKEN: "none", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` } });
const codex = (port: string, ...resume: string[]): Start =>
  ({ command: "codex", args: ["exec", ...resume, "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-c", `model_providers.f.base_url="http://127.0.0.1:${port}/v1"`, "hi"], more: {} });

/** Gives the agent of the shell that runs this a screen, or another one. */
const gets = (id: string, display: string) => `echo ${display} > ${file("by-session")}/$${id}`;
const SAYS = `echo "[\${DISPLAY-none}]"`;
const shown = (outputs: string[]) => outputs.map((output) => /\[(.*)\]/u.exec(output)?.[1]);

describe.skipIf(!able)("the shells of agents", { timeout: 300_000 }, () => {
  beforeAll(() => {
    for (const name of ["claude", "codex", "work", "by-session"]) fs.mkdirSync(file(name));
    const ours = (name: string) => fs.readFileSync(path.join(IMAGE, name), "utf8").replaceAll("/opt/roamspace/lib/bash-env", file("bash-env")).replaceAll("/opt/roamspace/lib/news", "true").replaceAll("/tmp/roamspace-screens", folder);
    fs.writeFileSync(file("bash-env"), ours("bash-env.sh"));
    // In a workspace, they are in /etc, for all users.
    fs.writeFileSync(file("claude/settings.json"), ours("hooks"));
    fs.writeFileSync(file("codex/hooks.json"), ours("hooks"));
    fs.writeFileSync(file("codex/config.toml"), `model = "x"\nmodel_provider = "f"\n[model_providers.f]\nname = "f"\nwire_api = "responses"\nbase_url = ""\n`);
  });
  afterAll(() => fs.rmSync(folder, { recursive: true, force: true }));

  for (const [name, id, start] of [["Claude Code", "CLAUDE_CODE_SESSION_ID", claude], ["Codex", "CODEX_THREAD_ID", codex]] as const)
    it(`find the screen in ${name}, also a new one, and leave it if the agent wants that`, async () => {
      const { port, outputs, end } = await model([
        SAYS,
        gets(id, ":171"),
        // With and without a heredoc, which changes the input of the shell.
        SAYS,
        `cat <<'X'\nx\nX\n${SAYS}`,
        `env -u DISPLAY bash -c '${SAYS}'`,
        `DISPLAY=:7 bash -c '${SAYS}'`,
        gets(id, ":172"),
        SAYS,
        `mv ${file("by-session")}/$${id} ${file("gone")}`,
        SAYS,
      ]);
      const out = await run(start(port));
      await end();
      assert.deepStrictEqual(shown(outputs), ["none", undefined, ":171", ":171", "none", ":7", undefined, ":172", undefined, "none"], out);
      assert.notMatch(out, /hook.*(?:fail|error)/iu);
    });

  it("find the new screen when Codex goes on with a session that had another one", async () => {
    const first = await model([gets("CODEX_THREAD_ID", ":171"), `${SAYS}; echo "id=$CODEX_THREAD_ID"`]);
    const before = await run(codex(first.port));
    await first.end();
    const session = /id=(\S+)/u.exec(first.outputs[1] ?? "")?.[1];
    assert.isDefined(session, before);
    fs.writeFileSync(file(`by-session/${session}`), ":173\n");
    // It gets the outputs of the first time again, and then runs this one.
    const second = await model(["true", "true", SAYS]);
    // As if whoever started it still had the old one, so that its snapshot has that.
    const { command, args } = codex(second.port, "resume", session!);
    const out = await run({ command, args: [...args.slice(0, 2), ...args.slice(3, -1), session!, "hi"], more: { DISPLAY: ":171", ROAMSPACE_DISPLAY: ":171" } });
    await second.end();
    assert.strictEqual(shown(second.outputs).at(-1), ":173", out);
  });

  it("keep the screens of an agent and the one that it started apart, both ways", async () => {
    for (const [outer, inner, outerId, innerId] of [[claude, codex, "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"], [codex, claude, "CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"]] as const) {
      const nested = await model([SAYS, gets(innerId, ":175"), SAYS]);
      const { command, args, more } = inner(nested.port);
      const start = `env -u DISPLAY ${Object.entries(more).map(([name, value]) => `${name}=${value}`).join(" ")} ${command} ${args.map((arg) => `'${arg}'`).join(" ")} < /dev/null > ${file("nested")} 2>&1`;
      const { port, outputs, end } = await model([gets(outerId, ":174"), `${start.replace("-u DISPLAY ", "")}; ${SAYS}`, SAYS]);
      const out = await run(outer(port));
      await Promise.all([end(), nested.end()]);
      assert.deepStrictEqual(shown(outputs), [undefined, ":174", ":174"], `${out}\n${read("nested")}`);
      assert.deepStrictEqual(shown(nested.outputs), ["none", undefined, ":175"], read("nested"));
      // Also if the first one started it without a screen.
      const again = await model([gets(innerId, ":176"), SAYS]);
      const other = await model([gets(outerId, ":174"), start.replaceAll(`127.0.0.1:${nested.port}`, `127.0.0.1:${again.port}`)]);
      const last = await run(outer(other.port));
      await Promise.all([other.end(), again.end()]);
      assert.deepStrictEqual(shown(again.outputs), [undefined, ":176"], `${last}\n${read("nested")}`);
    }
  });
});
