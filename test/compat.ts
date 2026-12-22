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
  case "continue":
    T3.startHistoryAt(open(false), START, new Date().toISOString());
    break;
  case "renumbered": {
    const row = open(true).prepare("SELECT max(sequence) AS head FROM orchestration_events").get();
    process.exit(Number(row?.head) > START ? 0 : 1);
  }
  case "secrets":
    console.log(T3.CONNECT_SECRETS.join("\n"));
    break;
  default:
    throw new Error(`Unknown check ${check}`);
}
