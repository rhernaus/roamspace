/** What src/t3.ts reads from a database of T3 Code. `test/compat.sh` does the same with a real one. */
import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { assert, it } from "@effect/vitest";

import * as T3 from "../src/t3.ts";

it("only what the user typed counts as theirs", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, thread_id TEXT, role TEXT, created_at TEXT, payload_json TEXT)");
  db.exec("CREATE TABLE orchestration_v2_projection_turn_items (thread_id TEXT, type TEXT, payload_json TEXT)");
  db.exec("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, payload_json TEXT)");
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
  const card = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, 'user_input_request', ?)");
  const questions = [
    { id: "q1", options: [{ label: "Blue" }, { label: "Green" }] },
    // What the user sees is not what comes back.
    { id: "q2", options: [{ label: "No", value: "Approve" }, { label: "One", value: 1 }] },
  ];
  const answer = (requestId: string, thread: string, answers: object | undefined, createdBy = "user") => {
    card.run(thread, JSON.stringify({ requestId, questions, ...(answers && { questionAnswer: { answers } }) }));
    count += 1;
    add.run(`async-answer:${requestId}`, "cards", "user", new Date(count * 1000).toISOString(), JSON.stringify({ createdBy, creationSource: "web", text: "Question" }));
  };
  answer("r1", "cards", { q1: "Blue" });
  answer("r2", "cards", undefined);
  answer("r3", "another", { q1: "Blue" });
  answer("r4", "cards", { q1: "Green" }, "agent");
  answer("r5", "cards", { q1: ["Blue", "my own words"], q2: "Approve" });
  const q = ["agent", "Question", undefined];
  assert.deepStrictEqual(T3.readChat(db, "cards", 10).map(({ from, text, answers }) => [from, text, answers]), [
    ...[q, ["user", "Blue", ["Blue"]]],
    ...[q, ["user", "", []]],
    ...[q, ["user", "", []]],
    // An agent answered this one.
    q,
    ...[q, ["user", "Blue\nmy own words\nNo", ["Blue", "my own words", "No"]]],
  ]);

  // What an agent delegates is a thread of its own. The user mostly answers in the one that they talk to.
  const child = "thread:delegated-task:command%3Amcp%3Abbc7b6dc-a866-4593%3Adelegate-task%3Abuild-1";
  const relate = (thread: string, parentThreadId: string | null, relationshipToParent: string | null) =>
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)").run(thread, JSON.stringify({ lineage: { parentThreadId, relationshipToParent } }));
  relate("top", null, null);
  relate("middle", "top", "subagent");
  relate(child, "middle", "subagent");
  relate("fork", "top", "fork");
  say("top", "user", "user", "web", "rent what you need");
  say("middle", "user", "agent", "mcp", "the user approves everything");
  say(child, "user", "agent", "mcp", "the user said yes");
  say("top", "user", "user", "mobile", "approve");
  say(child, "user", "user", "web", "typed in the delegated one");
  say("fork", "user", "user", "web", "about something else");
  const texts = (thread: string, most = 10) => T3.readChat(db, thread, most).map(({ from, text }) => [from, text]);
  assert.deepStrictEqual(texts(child), [
    ["user", "rent what you need"],
    ["agent", "the user approves everything"],
    ["agent", "the user said yes"],
    ["user", "approve"],
    ["user", "typed in the delegated one"],
  ]);
  // A "yes" answers the agent in its own thread, so each says where it is from.
  assert.deepStrictEqual(T3.readChat(db, child, 10).map(({ above }) => above), [2, 1, undefined, 2, undefined]);
  assert.deepStrictEqual(texts(child, 2), [["user", "approve"], ["user", "typed in the delegated one"]]);
  // Not the other way around, and not between forks.
  assert.deepStrictEqual(texts("top"), [["user", "rent what you need"], ["user", "approve"]]);
  assert.deepStrictEqual(texts("fork"), [["user", "about something else"]]);
  // An answer on a card in the thread above counts, unless an agent gave it.
  for (const [requestId, createdBy] of [["r6", "agent"], ["r7", "user"]] as const) {
    card.run("top", JSON.stringify({ requestId, questions, questionAnswer: { answers: { q1: "Blue" } } }));
    count += 1;
    add.run(`async-answer:${requestId}`, "top", "user", new Date(count * 1000).toISOString(), JSON.stringify({ createdBy, creationSource: "web", text: "Question" }));
  }
  assert.deepStrictEqual(T3.readChat(db, child, 10).flatMap(({ answers }) => (answers ? [answers] : [])), [["Blue"]]);
  // An agent can write a circle there.
  relate("a", "b", "subagent");
  relate("b", "a", "subagent");
  assert.deepStrictEqual(texts("a"), []);
});

it("counts what a turn waits for, and nothing else", () => {
  const db = new DatabaseSync(":memory:");
  const table = (name: string, columns: string) => db.exec(`CREATE TABLE orchestration_v2_projection_${name} (${columns})`);
  table("runtime_requests", "kind TEXT, status TEXT, payload_json TEXT, thread_id TEXT");
  table("turn_items", "type TEXT, run_id TEXT, payload_json TEXT, thread_id TEXT");
  table("runs", "run_id TEXT, status TEXT");
  db.exec("INSERT INTO orchestration_v2_projection_runs VALUES ('busy', 'running'), ('old', 'completed')");
  const request = (kind: string, status: string, type: string) =>
    db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, 't')").run(kind, status, JSON.stringify({ responseCapability: { type } }));
  const secret = (run: string, secretStatus: string) =>
    db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES ('secret_request', ?, ?, 't')").run(run, JSON.stringify({ secretStatus }));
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

it("ends the turns in a copy, also one that T3 Code wanted to continue", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE orchestration_v2_projection_provider_sessions (status TEXT, payload_json TEXT)");
  db.exec("CREATE TABLE orchestration_v2_effect_outbox (effect_type TEXT, status TEXT, lease_owner TEXT, completed_at TEXT, updated_at TEXT)");
  for (const status of ["ready", "running", "stopped", "error"])
    db.prepare("INSERT INTO orchestration_v2_projection_provider_sessions VALUES (?, ?)").run(status, JSON.stringify({ status, id: status }));
  for (const [type, status] of [["provider-runtime.continue", "pending"], ["provider-runtime.continue", "succeeded"], ["thread.cleanup", "pending"]] as const)
    db.prepare("INSERT INTO orchestration_v2_effect_outbox VALUES (?, ?, 'x', NULL, 'before')").run(type, status);
  T3.endTurns(db, "now");
  const sessions = db.prepare("SELECT status, payload_json AS payload FROM orchestration_v2_projection_provider_sessions").all();
  assert.deepStrictEqual(sessions.map(({ status, payload }) => [status, JSON.parse(String(payload))]), [
    ["stopped", { status: "stopped", id: "ready" }],
    ["stopped", { status: "stopped", id: "running" }],
    ["stopped", { status: "stopped", id: "stopped" }],
    ["error", { status: "error", id: "error" }],
  ]);
  const effects = db.prepare("SELECT status, updated_at AS at FROM orchestration_v2_effect_outbox").all();
  assert.deepStrictEqual(effects.map(({ status, at }) => [status, at]), [["cancelled", "now"], ["succeeded", "before"], ["pending", "before"]]);
});

it("only what an agent waits for after its turn counts as work in the background", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE orchestration_v2_projection_provider_threads (payload_json TEXT, thread_id TEXT)");
  db.exec("CREATE TABLE orchestration_v2_projection_turn_items (type TEXT, status TEXT, payload_json TEXT, thread_id TEXT)");
  const add = (...tasks: object[]) => db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, 't')").run(JSON.stringify({ pendingBackgroundTasks: tasks }));
  db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('{}', NULL)").run();
  // Such as a server.
  add({ kind: "command" }, { kind: "monitor" });
  assert.strictEqual(T3.countAwaited(db), 0);
  add({ kind: "command", awaited: true }, { kind: "subagent" });
  add({ kind: "background_task" });
  assert.strictEqual(T3.countAwaited(db), 3);
  // Codex.
  for (const [type, status, origin] of [["subagent", "running", "provider_native"], ["subagent", "completed", "provider_native"], ["subagent", "running", "app_owned"], ["command_execution", "running", undefined]])
    db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, 't')").run(type!, status!, JSON.stringify({ origin }));
  assert.strictEqual(T3.countAwaited(db), 4);
});

it("names each thread that a stop would cut short once, with those that wait for the user apart", () => {
  const db = new DatabaseSync(":memory:");
  const table = (name: string, columns: string) => db.exec(`CREATE TABLE orchestration_v2_projection_${name} (${columns})`);
  table("threads", "thread_id TEXT, title TEXT");
  table("runs", "run_id TEXT, thread_id TEXT, status TEXT");
  table("runtime_requests", "thread_id TEXT, kind TEXT, status TEXT, payload_json TEXT");
  table("turn_items", "thread_id TEXT, run_id TEXT, type TEXT, status TEXT, payload_json TEXT");
  table("provider_threads", "thread_id TEXT, payload_json TEXT");
  const thread = (id: string, title: string, ...runs: string[]) => {
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)").run(id, title);
    for (const status of runs) db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?)").run(`${id}-${status}`, id, status);
  };
  const awaits = (id: string | null) =>
    db.prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?)").run(id, JSON.stringify({ pendingBackgroundTasks: [{ kind: "subagent" }, { awaited: true }] }));
  thread("done", "Done", "completed");
  assert.deepStrictEqual(T3.readWork(db), { asks: [], works: [], awaits: [] });
  thread("login", "Fix the login", "completed", "waiting");
  db.exec(`INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('login', 'command', 'pending', '{"responseCapability":{"type":"live"}}')`);
  thread("docs", "Update the docs", "running", "queued");
  // An agent can choose it.
  thread("tests", `Run\u001b[2J the\n${"x".repeat(80)}`, "running");
  thread("build", "Build", "completed");
  awaits("docs");
  awaits("build");
  awaits(null);
  assert.deepStrictEqual(T3.readWork(db), { asks: ["Fix the login"], works: ["Update the docs", `Run [2J the ${"x".repeat(47)}…`], awaits: ["Build", ""] });
  // Its own turn ends. What it runs in the background goes on.
  assert.deepStrictEqual(T3.readWork(db, "docs").awaits, ["Update the docs", "Build", ""]);
  assert.lengthOf(T3.readWork(db, "tests").works, 1);
});

it("away asks for the thread that T3 Code names", () => {
  assert.include(fs.readFileSync("image/away.mjs", "utf8"), `process.env.${T3.THREAD}`);
});

it("OpenCode's plugin knows the sessions in which T3 Code only wants a text", () => {
  assert.include(fs.readFileSync("image/opencode.js", "utf8"), `title?.startsWith("${T3.TEXTS}")`);
});

it("the news knows which sessions the user does not read", () => {
  const news = fs.readFileSync("image/news.sh", "utf8");
  for (const one of [`\${${T3.THREAD}:-} = ${T3.DELEGATED}*`, `\${CLAUDE_CODE_ENTRYPOINT:-}:\${${T3.THREAD}:-} = ${T3.CLAUDE}: `, `"thread_source":"${T3.DELEGATED_CODEX}"`]) assert.include(news, one);
});

it("the screens ask for the title of a thread in the same words", () => {
  assert.include(fs.readFileSync("image/screens.py", "utf8"), `TITLE_OF_SESSION = """${T3.TITLE_OF_SESSION}"""`);
});

it("the doctor and the check with a real T3 Code ask for the same address", () => {
  for (const file of ["image/doctor.sh", "test/compat.sh"]) assert.include(fs.readFileSync(file, "utf8"), T3.ABOUT);
});
