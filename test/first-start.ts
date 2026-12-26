/**
 * Prints what a rented Ubuntu machine runs first, for a real one to run. See test/first-start.sh. Only
 * roamspace itself is a stand-in, because a real one needs a release and a bucket.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { firstStart } from "../src/clouds.ts";
import { bootScript } from "../src/rented.ts";

const [program, reportLink, publicKey] = process.argv.slice(2) as [string, string, string];

console.log(
  firstStart(
    bootScript({
      image: "test",
      tag: "test",
      program: {
        url: `file://${program}`,
        sha256: NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(program)).digest("hex"),
      },
      reportLink,
      invite: "{}",
      publicKey: NodeFS.readFileSync(publicKey, "utf8").trim(),
    }),
    7200,
  ),
);
