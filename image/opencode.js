// OpenCode gets here what Claude Code and Codex have: the note, the news, the tools for a screen, and shells that find that
// screen. as-root.sh links it in /etc/opencode/plugins. Who does not want it: "plugins": ["-roamspace"] in OpenCode's settings.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

const lib = "/opt/roamspace/lib";
const screens = "/opt/roamspace/bin/screens";
/** What a program of roamspace says. It may never keep the agent from its work. */
const says = (program, args, input) =>
  new Promise((resolve) => {
    const child = execFile(program, args, { timeout: 10_000 }, (_, out) => resolve(out.trim()));
    child.stdin.on("error", () => {}).end(input);
  });

export default {
  id: "roamspace",
  setup: async (ctx) => {
    const note = readFileSync(`${lib}/agents.md`, "utf8");
    await ctx.session.hook("context", (event) => void event.system.push({ type: "text", text: note }));

    const heard = new Set();
    await ctx.session.hook("experimental.step", async ({ sessionID, messages }) => {
      const { parentID, title, time } = await ctx.session.get({ sessionID });
      // A title or commit message for T3 Code. The user never sees that session.
      if (title?.startsWith("T3 Code ")) return;
      const load = await says(`${lib}/load`, [], "");
      if (load) messages.push({ text: JSON.parse(load).hookSpecificOutput.additionalContext });
      // Most news comes once, and a subagent cannot tell the user.
      if (parentID || heard.has(sessionID)) return;
      heard.add(sessionID);
      const source = time.created < performance.timeOrigin ? "resume" : "startup";
      const text = await says(`${lib}/news`, [], JSON.stringify({ session_id: sessionID, source }));
      if (text) messages.push({ text });
    });

    // The user's own server with this name comes first, also if they turned it off.
    await ctx.mcp.transform((servers) => {
      if (!servers.get("screen")) servers.set("screen", { type: "local", command: [screens, "tools"], codemode: false });
    });

    // The tools go on for as long as OpenCode's server does. So this says when an agent stops, and its screen begins to wait.
    await ctx.session.hook("experimental.idle", async ({ sessionID, background }) => {
      if (background.length === 0) await says(screens, ["away", sessionID]);
    });

    // If another agent started this OpenCode, its session has another screen. See bash-env.sh.
    await ctx.shell.hook("create.before", ({ env }) => {
      env.CLAUDE_CODE_SESSION_ID = env.CODEX_THREAD_ID = undefined;
    });
  },
};
