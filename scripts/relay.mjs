// Builds the program for the machine that only the user can reach, from relay/. The same source always gives the same
// file, so others can compare theirs. Alone: node scripts/relay.mjs <file>
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const buildRelay = (file) => {
  const folder = resolve(import.meta.dirname, "../relay");
  const go = `go${/^go (.*)$/m.exec(readFileSync(`${folder}/go.mod`, "utf8"))[1]}`;
  execFileSync("go", ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", resolve(file), "."], {
    cwd: folder,
    stdio: "inherit",
    env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "amd64", GOAMD64: "v1", GOFLAGS: "", GOTOOLCHAIN: go },
  });
};
if (process.argv[1] === import.meta.filename) buildRelay(process.argv[2] ?? "roamspace-relay");
