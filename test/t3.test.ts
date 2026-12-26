/** What src/t3.ts reads from a database of T3 Code. `test/compat.sh` does the same with a real one. */
import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { assert, it } from "@effect/vitest";

import * as T3 from "../src/t3.ts";

it("only what the user typed counts as theirs", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT)");
  db.exec("CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id TEXT, thread_id TEXT, payload_json TEXT)");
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
  assert.isTrue(all.every((one) => !("answers" in one)));

  // On a card, the question is of an agent. If the answer is only a picture, the text is only the question.
  const card = db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?)");
  const answer = (id: string, thread: string, answers: object | undefined, createdBy = "user") => {
    card.run(id, thread, JSON.stringify({ answers }));
    count += 1;
    add.run(`async-answer:${id}`, "cards", "user", new Date(count * 1000).toISOString(), JSON.stringify({ createdBy, creationSource: "web", text: "Question" }));
  };
  answer("r1", "cards", { Which: "Blue", "How many": ["1", "2"] });
  answer("r2", "cards", undefined);
  answer("r3", "another", { Which: "Red" });
  answer("r4", "cards", { Which: "Green" }, "agent");
  assert.deepStrictEqual(T3.readChat(db, "cards", 10).map(({ from, answers }) => [from, answers]), [
    ["user", ["Blue", "1", "2"]],
    ["user", []],
    ["user", []],
    ["agent", ["Green"]],
  ]);
});

it("away asks for the thread that T3 Code names", () => {
  assert.include(fs.readFileSync("image/away.mjs", "utf8"), `process.env.${T3.THREAD}`);
});
