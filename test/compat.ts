// Runs src/t3.ts itself on the state directory of a real server. See compat.sh.
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as T3 from "../src/t3.ts";

const [check, state] = [process.argv[2], process.argv[3]!];
const open = (readOnly: boolean) =>
  new DatabaseSync(NodePath.join(state, ...T3.DATABASE), { readOnly, timeout: 5000 });
const START = 4_000_000_000;

switch (check) {
  case "busy":
    process.exit(T3.countRuns(open(true)).busy > 0 ? 0 : 1);
  case "named": {
    // `t3 thread start` gave it a title. Nothing in it waits for the user.
    const { asks, works, awaits } = T3.readWork(open(true));
    process.exit(works.length === 1 && works[0] !== "" && asks.length + awaits.length === 0 ? 0 : 1);
  }
  case "title":
    // Of the thread that has this session of its agent.
    process.exit(open(true).prepare(T3.TITLE_OF_SESSION).get(process.argv[4]!)?.title ? 0 : 1);
  case "awaited":
    process.exit(T3.countAwaited(open(true)) === 0 ? 0 : 1);
  case "awaits":
    // Its rule for a thread that still works after its turn.
    console.log(`awaited===!0.{1,40}\n[.]pendingBackgroundTasks\ncase["\`]subagent["\`]:case["\`]background_task["\`]:return!0\norigin:["\`]provider_native["\`]`);
    break;
  case "delivered":
    process.exit(open(true).prepare("SELECT 1 FROM orchestration_v2_projection_provider_turns WHERE status = 'running'").get() ? 0 : 1);
  case "asking":
    process.exit(T3.countAsking(open(true)) === 0 ? 0 : 1);
  case "resumed": {
    const runs = open(true).prepare("SELECT payload_json AS payload FROM orchestration_v2_projection_runs").all();
    const continued = runs.filter(({ payload }) => JSON.parse(String(payload)).restartContinuationOfRunId !== undefined);
    process.exit(continued.length >= Number(process.argv[4] ?? 1) ? 0 : 1);
  }
  // An older save, which was made during a turn. See `endTurns`.
  case "end":
    T3.endTurns(open(false), new Date().toISOString());
    break;
  case "again": {
    // The turn from the save is over, and the agent has the message from after it.
    const db = open(true);
    const count = (sql: string) => Number(db.prepare(`SELECT count(*) AS n FROM orchestration_v2_projection_${sql}`).get()?.n);
    process.exit(count("runs WHERE status = 'cancelled'") > 0 && count("runs") > 1 && count("provider_turns WHERE status = 'running'") > 0 ? 0 : 1);
  }
  case "ended": {
    // Nothing went on, and all that would is gone.
    const db = open(true);
    const waiting = db.prepare("SELECT 1 FROM orchestration_v2_effect_outbox WHERE effect_type = 'provider-runtime.continue' AND status <> 'cancelled'").get();
    const runs = db.prepare("SELECT payload_json AS payload FROM orchestration_v2_projection_runs").all();
    process.exit(waiting === undefined && runs.every(({ payload }) => JSON.parse(String(payload)).restartContinuationOfRunId === undefined) ? 0 : 1);
  }
  case "continue":
    T3.startHistoryAt(open(false), START, new Date().toISOString());
    break;
  case "renumbered": {
    const row = open(true).prepare("SELECT max(sequence) AS head FROM orchestration_events").get();
    process.exit(Number(row?.head) > START ? 0 : 1);
  }
  case "thread": {
    // It was started with `t3 thread start`, which an agent can do too. So it is there, and does not count as typed.
    const db = open(true);
    const row = db.prepare("SELECT thread_id AS id FROM orchestration_v2_projection_messages WHERE role = 'user'").get();
    const [said] = T3.readChat(db, String(row?.id), 10);
    if (said?.text !== "Hello" || said.from !== "agent" || !(Date.now() - said.at < 600_000)) process.exit(1);
    if (!T3.THREAD_ID.test(String(row!.id))) process.exit(1);
    console.log(`${T3.THREAD}=${row!.id}`);
    break;
  }
  case "parent": {
    // Nobody delegated this one. A delegated one has the same fields, with other values.
    const db = open(true);
    const row = db.prepare("SELECT thread_id AS id, payload_json AS payload FROM orchestration_v2_projection_threads").get();
    const { lineage } = JSON.parse(String(row?.payload));
    process.exit(lineage.parentThreadId === null && lineage.relationshipToParent === null && T3.parentOf(db, String(row!.id)) === undefined ? 0 : 1);
  }
  case "session":
    console.log(T3.SESSION);
    break;
  case "texts":
    console.log(`title:\`${T3.TEXTS}\${`);
    break;
  case "chosen":
    // Its own choice of a model for text, in the form in which it keeps the choice of the user. See `textModelOf`.
    console.log(`textGenerationModelSelection:[^{]{1,40}[{]instanceId:[^{}]{1,30}codex["\`][)]?,model:[^{}]{1,30},options:\\[[{]id:["\`]${T3.EFFORTS[1]}["\`],value:`);
    for (const word of [...Object.keys(T3.DRIVERS), T3.EFFORTS[0]]) console.log(`["\`]${word}["\`]`);
    console.log(T3.SETTINGS.at(-1)!.replace(".", "[.]"));
    break;
  case "unread": {
    // What `image/news.sh` looks for: the ID of a delegated thread, what Codex hears about it, and what each Claude Code has.
    const word = (text: string) => `["\`]${text}["\`]`;
    console.log([T3.DELEGATED, `threadSource:.{1,40}[?][[:space:]]*${word(T3.DELEGATED_CODEX)}`, `CLAUDE_CODE_ENTRYPOINT:[[:space:]]*${word(T3.CLAUDE)}`].join("\n"));
    break;
  }
  case "typed":
    console.log(T3.TYPED.map((source) => `["\`]${source}["\`]`).join(",[[:space:]]*"));
    break;
  case "serves": {
    // In its code, the ports and the path are variables, and there can be conditions between the arguments.
    const variable = "[$][{][^}]{1,40}[}]";
    for (const args of T3.SERVES)
      console.log(args.map((one) => `["\`]${one.replace("443", variable).replace("127.0.0.1:3773", `${variable}:${variable}`).replace(/=\/$/u, `=${variable}`)}["\`]`).join(".{1,150}"));
    break;
  }
  case "answer":
    // How it makes the message for an answer on a card, with who gave it.
    console.log(`["\`]${T3.ANSWER}.{1,40}requestId.{1,60}join.{1,20}createdBy:`);
    break;
  case "secrets":
    console.log(T3.CONNECT_SECRETS.join("\n"));
    break;
  default:
    throw new Error(`Unknown check ${check}`);
}
