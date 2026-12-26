/** What src/t3.ts reads from a database of T3 Code. `test/compat.sh` does the same with a real one. */
import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { assert, it } from "@effect/vitest";

import * as T3 from "../src/t3.ts";

it("only what the user typed counts as theirs", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT)");
  const add = db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?)");
  let count = 0;
  const say = (thread: string, role: string, createdBy: string | undefined, creationSource: string | undefined, text?: string) => {
    count += 1;
    add.run(`m${count}`, thread, role, new Date(count * 1000).toISOString(), JSON.stringify({ createdBy, creationSource, text }));
  };
  say("one", "user", "user", "web", "from the browser");
  say("two", "user", "user", "web", "in another thread");
  say("one", "user", "user", "mobile", "from a phone");
  say("one", "assistant", "agent", "provider", "an answer");
  // An agent can do all of these.
  say("one", "user", "agent", "mcp", "from an agent's tool");
  say("one", "user", "user", "server", "from the command line");
  say("one", "assistant", "user", "web", "odd");
  say("one", "user", undefined, undefined);
  const all = T3.readChat(db, "one", 10);
  assert.deepStrictEqual(all.map(({ from, text }) => [from, text]), [
    ["user", "from the browser"],
    ["user", "from a phone"],
    ["agent", "an answer"],
    ["agent", "from an agent's tool"],
    ["agent", "from the command line"],
    ["agent", "odd"],
    ["agent", ""],
  ]);
  assert.strictEqual(all[0]!.at, 1000);
  assert.deepStrictEqual(T3.readChat(db, "one", 2), all.slice(-2));
  assert.deepStrictEqual(T3.readChat(db, "none", 2), []);
});

it("counts what a turn waits for, and nothing else", () => {
  const db = new DatabaseSync(":memory:");
  const table = (name: string, columns: string) => db.exec(`CREATE TABLE orchestration_v2_projection_${name} (${columns})`);
  table("runtime_requests", "kind TEXT, status TEXT, payload_json TEXT");
  table("turn_items", "type TEXT, run_id TEXT, payload_json TEXT");
  table("runs", "run_id TEXT, status TEXT");
  db.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('busy', 'running'), ('old', 'completed')");
  const request = (kind: string, status: string, type: string) =>
    db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?)").run(kind, status, JSON.stringify({ responseCapability: { type } }));
  const secret = (run: string, secretStatus: string) =>
    db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES ('secret_request', ?, ?)").run(run, JSON.stringify({ secretStatus }));
  request("user_input", "resolved", "live");
  request("command", "expired", "not_resumable");
  request("dynamic_tool_call", "pending", "live");
  request("auth_refresh", "pending", "live");
  // It is still there after a restart.
  request("user_input", "pending", "message");
  secret("busy", "saved");
  secret("old", "pending");
  assert.strictEqual(T3.countAsking(db), 0);
  request("user_input", "pending", "live");
  request("command", "pending", "live");
  secret("busy", "pending");
  assert.strictEqual(T3.countAsking(db), 3);
});

it("away asks for the thread that T3 Code names", () => {
  assert.include(fs.readFileSync("image/away.mjs", "utf8"), `process.env.${T3.THREAD}`);
});
