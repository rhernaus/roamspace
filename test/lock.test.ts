import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, assert, it } from "@effect/vitest";

import { acquireLock } from "../src/lock.ts";

const now = Date.now;
const folder = fs.mkdtempSync(path.join(os.tmpdir(), "lock-"));
afterEach(() => {
  Date.now = now;
  fs.rmSync(folder, { recursive: true, force: true });
});
const waits = { waitForRetry: () => Promise.reject(new Error("held")) };

it("a clock that is set does not break a lock, and a restart or a dead owner does", async () => {
  const at = path.join(folder, "one");
  const release = await acquireLock(at);
  for (const by of [120_000, -120_000]) {
    Date.now = () => now() + by;
    await acquireLock(at, waits).then(() => assert.fail(), (error) => assert.include(String(error), "held"));
  }
  Date.now = now;
  release();
  (await acquireLock(at, waits))();

  const heldBy = (owner: string) => {
    fs.mkdirSync(`${at}.lock`);
    fs.writeFileSync(path.join(`${at}.lock`, owner), "");
  };
  // One of a version until 0.12.2, whose program still runs.
  heldBy(`${process.pid}.1700000000.x`);
  await acquireLock(at, waits).then(() => assert.fail(), (error) => assert.include(String(error), "held"));
  fs.rmSync(`${at}.lock`, { recursive: true });
  // Nor one of a machine that does not say which start it is.
  const other = path.join(folder, "two");
  fs.mkdirSync(`${other}.lock`);
  fs.writeFileSync(path.join(`${other}.lock`, `${process.pid}.unknown.x`), "");
  await acquireLock(other, waits).then(() => assert.fail(), (error) => assert.include(String(error), "held"));
  // Its number belongs to another program after a restart. The second one is just gone.
  for (const owner of process.platform === "linux" ? [`${process.pid}.${"0".repeat(32)}.x`, "4194303.1700000000.x"] : ["4194303.1700000000.x"]) {
    heldBy(owner);
    (await acquireLock(at))();
  }
});
