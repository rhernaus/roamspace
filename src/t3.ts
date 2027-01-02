/**
 * Everything this tool assumes about the inside of a T3 Code home. A T3 Code update can break
 * only what is listed here, and `test/compat.sh` checks each of these against a real server.
 */
import type { DatabaseSync } from "node:sqlite";

/** The release `create` uses unless told otherwise. */
export const TESTED_T3 = "0.1.18";

/** Relative to the workspace's state directory. */
export const HOME = "t3";
export const DATABASE = ["t3", "userdata", "statev2.sqlite"] as const;
/** Written once the server serves requests, removed when it stops. */
export const RUNTIME = ["t3", "userdata", "server-runtime.json"] as const;
export const SECRETS = ["t3", "userdata", "secrets"] as const;

/** Only has what differs from T3 Code's own choice. So the text generation model is not in it until the user chose one. */
export const SETTINGS = ["t3", "userdata", "settings.json"] as const;

/** What makes a home answer at its T3 Connect address, each in `<secrets>/<name>.bin`. */
export const CONNECT_SECRETS = [
  "cloud-endpoint-runtime-config",
  "cloud-endpoint-confirmed-origin",
  "cloud-relay-environment-credential",
  "cloud-linked-user-id",
  "cloud-link-revoked",
  "cloud-mint-ed25519-public-key",
  "cloud-mint-key-manifest",
  "cloud-relay-url",
  "cloud-relay-issuer",
  "cloud-publish-agent-activity",
  "cloud-agent-activity-pending-removals",
  "cloud-hold-webhooks-while-offline",
  "cloud-host-request",
  "cloud-cli-desired-link",
  "cloud-cli-oauth-token",
];

/** Answers without a sign-in. `image/doctor.sh` asks for it, and `test/compat.sh` checks it. */
export const ABOUT = "/.well-known/t3/environment";
/** How it takes port 443 on Tailscale and gives it back. `image/tailscale.sh` lets only these through for that port. */
export const SERVES = [
  ["serve", "--bg", "--https=443", "http://127.0.0.1:3773"],
  ["serve", "--https=443", "--set-path=/", "off"],
  ["serve", "--tcp=443", "off"],
];
/** Agents have the ID of their thread in this variable. `image/away.mjs` reads it. */
export const THREAD = "T3CODE_THREAD_ID";
/**
 * When a session of Claude Code closes, T3 Code ends every process with this variable, wherever it is. So `away --detach`
 * leaves out all variables that start with `T3CODE_`.
 */
export const SESSION = "T3CODE_CLAUDE_CLI";
/** So begins the ID of a thread that another agent started. The user does not read that one, so `image/news.sh` keeps the news for others. */
export const DELEGATED = "thread:delegated-task:";
/** A hook of Codex does not get the ID. But T3 Code tells Codex who started the thread, and Codex begins its file about the session with that. */
export const DELEGATED_CODEX = "subagent";
/** Each Claude Code of T3 Code has this in `CLAUDE_CODE_ENTRYPOINT`. One without the ID of a thread writes a title or commit message, and runs the hooks of the image too. */
export const CLAUDE = "t3-code";
/** So begins the title of a session in which OpenCode only writes a title or commit message for T3 Code. `image/opencode.js` looks for it. */
export const TEXTS = "T3 Code ";
/**
 * T3 Code decides what an ID looks like. That of a delegated thread has the ID of the call in it, with `%` for other
 * signs, and is up to a few thousand long. So this only keeps out what no ID can have.
 */
export const THREAD_ID = /^[\x21-\x7e]{1,5000}$/u;
/**
 * Where only a person types. Agents also write in threads, with T3 Code's tools and with `t3 thread send`. With other
 * names, nothing counts as typed, and then everything needs the user's approval.
 */
export const TYPED = ["web", "mobile"];

export interface Said {
  /** In milliseconds. */
  readonly at: number;
  readonly from: "user" | "agent";
  /** From the thread that delegated the work, so many steps up. A "yes" there answers the agent there. */
  readonly above?: number;
  readonly text: string;
  /** If this was on a question card: what they chose, as they saw it, or typed. The question is a message of the agent. */
  readonly answers?: ReadonlyArray<string>;
}
/** An answer on a card is a message of whoever gave it, with this before the ID of the question. */
export const ANSWER = "async-answer:";
/** A view or a virtual table with this name could be one that never ends. An agent can put anything in this file. */
function mustBeTable(db: DatabaseSync, name: string): void {
  if (db.prepare("SELECT type FROM pragma_table_list WHERE schema = 'main' AND name = ?").get(name)?.type !== "table")
    throw new Error(`there is no table ${name}`);
}

/** An agent makes the card, and can give an option another value than the text that is on it. */
function answersOn(db: DatabaseSync, thread: string, request: string): ReadonlyArray<string> {
  const card = db
    .prepare(
      `SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
       WHERE thread_id = ? AND type = 'user_input_request' AND json_extract(payload_json, '$.requestId') = ?`,
    )
    .get(thread, request);
  const { questions = [], questionAnswer } = JSON.parse(String(card?.payload ?? "{}"));
  return Object.entries(questionAnswer?.answers ?? {}).flatMap(([id, chosen]) => {
    const options = questions.find((one: { id: string }) => one.id === id)?.options ?? [];
    return [chosen]
      .flat()
      .map((value) => String(options.find((one: { value?: string; label: string }) => (one.value ?? one.label) === value)?.label ?? value));
  });
}

/**
 * The thread that delegated a task to this one. A fork has a parent too, but goes its own way after that, and nobody
 * delegated anything to it.
 */
export function parentOf(db: DatabaseSync, thread: string): string | undefined {
  mustBeTable(db, "orchestration_v2_projection_threads");
  const row = db.prepare("SELECT payload_json AS payload FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(thread);
  const { lineage } = JSON.parse(String(row?.payload ?? "{}"));
  return lineage?.relationshipToParent === "subagent" && typeof lineage.parentThreadId === "string" ? lineage.parentThreadId : undefined;
}

/** A delegated thread can delegate too. An agent can also write a circle in this file. */
const MOST_PARENTS = 10;

/**
 * The last messages that are about the work in a thread, the oldest first. The user mostly talks to the thread that
 * delegated it, and answers there. What the agent there says or answers stays the word of an agent.
 */
export function readChat(db: DatabaseSync, thread: string, most: number): ReadonlyArray<Said> {
  const threads = new Set<string>();
  for (let one: string | undefined = thread; one !== undefined && !threads.has(one) && threads.size <= MOST_PARENTS; one = parentOf(db, one))
    threads.add(one);
  return [...threads]
    .flatMap((one, above) => readThread(db, one, most).map((said) => (above === 0 ? said : { ...said, above })))
    .sort((a, b) => a.at - b.at)
    .slice(-most);
}

/** Those of one thread. Nothing that the user did not type counts as theirs. */
function readThread(db: DatabaseSync, thread: string, most: number): ReadonlyArray<Said> {
  mustBeTable(db, "orchestration_v2_projection_messages");
  mustBeTable(db, "orchestration_v2_projection_turn_items");
  return db
    .prepare(
      `SELECT message_id AS id, role, created_at AS at, payload_json AS payload FROM orchestration_v2_projection_messages
       WHERE thread_id = ? ORDER BY created_at DESC, message_id DESC LIMIT ?`,
    )
    .all(thread, most)
    .reverse()
    .flatMap(({ id, role, at, payload }): ReadonlyArray<Said> => {
      const { text, createdBy, creationSource } = JSON.parse(String(payload));
      const isTyped = role === "user" && createdBy === "user" && TYPED.includes(creationSource);
      const said = { at: Date.parse(String(at)), from: isTyped ? "user" : "agent", text: String(text ?? "") } as const;
      if (!isTyped || !String(id).startsWith(ANSWER)) return [said];
      const answers = answersOn(db, thread, String(id).slice(ANSWER.length));
      // The text has the questions too, and with only a picture as the answer, nothing else.
      return [{ ...said, from: "agent" }, { ...said, text: answers.join("\n"), answers }];
    });
}

/** The names of its providers that roamspace has a reviewer for. */
export const DRIVERS = { claudeAgent: "claude", codex: "codex" } as const;
/** How each calls the setting for how long a model thinks. */
export const EFFORTS = ["effort", "reasoningEffort"];
export interface TextModel {
  readonly agent: (typeof DRIVERS)[keyof typeof DRIVERS];
  readonly model: string;
  readonly effort?: string;
}
/** The text generation model in its settings. Undefined if the user chose none, or one of another provider. */
export function textModelOf(settings: string): TextModel | undefined {
  try {
    const { textGenerationModelSelection: chosen, providerInstances } = JSON.parse(settings);
    // An account that the user added has a name of its own.
    const driver = providerInstances?.[chosen.instanceId]?.driver ?? chosen.instanceId;
    if (!Object.hasOwn(DRIVERS, driver) || !/^\w[\w.:/[\]-]*$/u.test(chosen.model)) return undefined;
    const effort = chosen.options?.find((one: { id: string }) => EFFORTS.includes(one.id))?.value;
    return { agent: DRIVERS[driver as keyof typeof DRIVERS], model: chosen.model, ...(/^[a-z]+$/u.test(effort ?? "") && { effort }) };
  } catch {
    return undefined;
  }
}

const BUSY = ["preparing", "queued", "starting", "running", "waiting"];

/** Runs that a stop would cut short, and all runs. */
export function countRuns(db: DatabaseSync): { readonly busy: number; readonly total: number } {
  mustBeTable(db, "orchestration_v2_projection_runs");
  const rows = db
    .prepare("SELECT status, count(*) AS n FROM orchestration_v2_projection_runs GROUP BY status")
    .all();
  let busy = 0;
  let total = 0;
  for (const row of rows) {
    total += Number(row.n);
    if (BUSY.includes(String(row.status))) busy += Number(row.n);
  }
  return { busy, total };
}

const BUSY_RUNS = `status IN (${BUSY.map((one) => `'${one}'`).join(", ")})`;
/** The thread of each row. A provider's thread can have none. */
const threadsOf = (db: DatabaseSync, sql: string) => db.prepare(sql).all().map(({ thread_id: id }) => String(id ?? ""));

/**
 * What agents left running when their turn ended, and T3 Code wakes them for: a stop cuts it off, and then nothing wakes them. The
 * rule is T3 Code's own for a thread that still works. So a server that an agent started, and does not wait for, does not count.
 */
function awaitedIn(db: DatabaseSync): ReadonlyArray<string> {
  const [threads, items] = ["orchestration_v2_projection_provider_threads", "orchestration_v2_projection_turn_items"] as const;
  for (const table of [threads, items]) mustBeTable(db, table);
  return threadsOf(
    db,
    `SELECT thread.thread_id FROM ${threads} AS thread, json_each(thread.payload_json, '$.pendingBackgroundTasks') AS task
     WHERE json_extract(task.value, '$.awaited') OR json_extract(task.value, '$.kind') IN ('subagent', 'background_task')
     UNION ALL
     -- Those of Codex are only here. A delegated one has a thread with runs of its own.
     SELECT thread_id FROM ${items} WHERE type = 'subagent' AND status IN ('pending', 'running', 'waiting')
     AND json_extract(payload_json, '$.origin') = 'provider_native'`,
  );
}
export const countAwaited = (db: DatabaseSync): number => awaitedIn(db).length;

/**
 * Questions, approvals and secrets that a turn waits for. After a restart, T3 Code continues a turn that was cut short, but
 * not one of these: approvals and secrets are cancelled. A question that is a message stays, and holds nothing up.
 */
function askingIn(db: DatabaseSync): ReadonlyArray<string> {
  const [requests, items, runs] = ["runtime_requests", "turn_items", "runs"].map((name) => `orchestration_v2_projection_${name}`) as [string, string, string];
  for (const table of [requests, items, runs]) mustBeTable(db, table);
  return threadsOf(
    db,
    `SELECT thread_id FROM ${requests} WHERE status = 'pending' AND kind NOT IN ('dynamic_tool_call', 'auth_refresh')
     AND json_extract(payload_json, '$.responseCapability.type') IS NOT 'message'
     UNION ALL
     SELECT thread_id FROM ${items} WHERE type = 'secret_request' AND json_extract(payload_json, '$.secretStatus') = 'pending'
     AND run_id IN (SELECT run_id FROM ${runs} WHERE ${BUSY_RUNS})`,
  );
}
export const countAsking = (db: DatabaseSync): number => askingIn(db).length;

/** The threads that a stop would cut short, each once, with its title. That is empty if it has none. */
export interface Work {
  /** Their turn waits for the user. */
  readonly asks: ReadonlyArray<string>;
  readonly works: ReadonlyArray<string>;
  /** Their turn is over, and they wait for what they run in the background. */
  readonly awaits: ReadonlyArray<string>;
}
/** An agent can choose a title too. So nothing in it can hide or move something on a screen, and it is not longer than this. */
const LONGEST_TITLE = 60;
const titleOf = (title: unknown) => {
  const signs = [...String(title ?? "").replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").trim()];
  return signs.length > LONGEST_TITLE ? `${signs.slice(0, LONGEST_TITLE - 1).join("")}…` : signs.join("");
};
/** The title of the thread that has this session of Claude Code, Codex or OpenCode. `image/screens.py` asks for it in these words. */
export const TITLE_OF_SESSION = `SELECT thread.title FROM orchestration_v2_projection_provider_threads AS its
JOIN orchestration_v2_projection_threads AS thread USING (thread_id)
WHERE json_extract(its.payload_json, '$.nativeThreadRef.nativeId') = ? ORDER BY its.updated_at DESC LIMIT 1`;
/** Without the turn that runs in `but`: whoever asks from there ends it. */
export function readWork(db: DatabaseSync, but?: string): Work {
  const [runs, threads] = ["orchestration_v2_projection_runs", "orchestration_v2_projection_threads"] as const;
  for (const table of [runs, threads]) mustBeTable(db, table);
  const running = new Set(threadsOf(db, `SELECT thread_id FROM ${runs} WHERE ${BUSY_RUNS}`).filter((id) => id !== but));
  const asking = new Set(askingIn(db));
  const all = [...new Set([...running, ...awaitedIn(db)])];
  const find = db.prepare(`SELECT title FROM ${threads} WHERE thread_id = ?`);
  const titles = (isOne: (id: string) => boolean) => all.filter(isOne).map((id) => titleOf(find.get(id)?.title));
  return {
    asks: titles((id) => asking.has(id)),
    works: titles((id) => !asking.has(id) && running.has(id)),
    awaits: titles((id) => !asking.has(id) && !running.has(id)),
  };
}

/** So begins the row that T3 Code writes at each start, with the last event number before it. */
const RUN = "event-log-run:";
/**
 * Continues the event numbers from `next` and marks every earlier one as pruned. T3 Code cannot
 * tell that a device's position comes from another copy (pingdotgg/t3code#63536), but it answers
 * a pruned position with a full snapshot.
 *
 * Since 0.1.19 (pingdotgg/t3code#71188) it counts in memory. It then goes on from the highest number in the rows of its
 * starts, and answers each position from before its last start with a full snapshot. Older ones use the other two.
 */
export function startHistoryAt(db: DatabaseSync, minimum: number, now: string): void {
  const table = "orchestration_events";
  const last = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = ?").get(table)?.seq;
  const next = Math.max(Number(last ?? 0), minimum);
  db.exec("BEGIN IMMEDIATE");
  db.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(table);
  db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(table, next);
  const mark = db.prepare(
    `INSERT INTO orchestration_v2_projection_metadata
       (projection_name, schema_version, last_sequence, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(projection_name) DO UPDATE SET
       last_sequence = excluded.last_sequence, updated_at = excluded.updated_at`,
  );
  mark.run("event-log-pruned-through", 2, next, now);
  mark.run(`${RUN}roamspace-${next}`, 1, next, now);
  db.exec("COMMIT");
}

/**
 * Marks the agent sessions in a copy as stopped, so that no turn of it goes on by itself: T3 Code continues a turn only if its
 * session was open. When it stops during a turn, it also writes down that it has to continue that one, so that goes too. The turns
 * are then cancelled at the next start, and a new message works.
 */
export function endTurns(db: DatabaseSync, now: string): void {
  const [sessions, effects] = ["orchestration_v2_projection_provider_sessions", "orchestration_v2_effect_outbox"];
  for (const table of [sessions, effects]) mustBeTable(db, table);
  db.exec("BEGIN IMMEDIATE");
  db.exec(
    `UPDATE ${sessions} SET status = 'stopped', payload_json = json_set(payload_json, '$.status', 'stopped') WHERE status NOT IN ('stopped', 'error')`,
  );
  db.prepare(
    `UPDATE ${effects} SET status = 'cancelled', lease_owner = NULL, completed_at = ?, updated_at = ?
     WHERE effect_type = 'provider-runtime.continue' AND status IN ('pending', 'running')`,
  ).run(now, now);
  db.exec("COMMIT");
}
