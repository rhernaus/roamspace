// OpenCode gets here what Claude Code and Codex have: the note, the news, the tools for a screen, and shells that find that
// screen. as-root.sh links it in /etc/opencode/plugins. Who does not want it: "plugins": ["-roamspace"] in OpenCode's settings.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

const lib = "/opt/roamspace/lib";
/** What a program of roamspace says. It may never keep the agent from its work. */
const says = (name, input) =>
  new Promise((resolve) => {
    const child = execFile(`${lib}/${name}`, { timeout: 10_000 }, (_, out) => resolve(out.trim()));
    child.stdin.on("error", () => {}).end(JSON.stringify(input));
  });

export default {
  id: "roamspace",
  setup: async (ctx) => {
    const note = readFileSync(`${lib}/agents.md`, "utf8");
    await ctx.session.hook("context", (event) => void event.system.push({ type: "text", text: note }));

    // Only what the user talks to: a subagent cannot tell them, and most news comes once.
    const heard = new Set();
    await ctx.session.hook("experimental.step", async ({ sessionID, messages }) => {
      if (heard.has(sessionID)) return;
      heard.add(sessionID);
      const { parentID, time } = await ctx.session.get({ sessionID });
      if (parentID) return;
      const source = time.created < performance.timeOrigin ? "resume" : "startup";
      const text = await says("news", { session_id: sessionID, source });
      if (text) messages.push({ text });
    });

    // The user's own server with this name comes first, also if they turned it off.
    await ctx.mcp.transform((servers) => {
      if (!servers.get("screen")) servers.set("screen", { type: "local", command: ["/opt/roamspace/bin/screens", "tools"], codemode: false });
    });

    // If another agent started this OpenCode, its session has another screen. See bash-env.sh.
    await ctx.shell.hook("create.before", ({ env }) => {
      env.CLAUDE_CODE_SESSION_ID = env.CODEX_THREAD_ID = undefined;
    });
  },
};
