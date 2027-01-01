// Bundles the tool and packs it with Node into one file for Linux x64: dist/roamspace
import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

import { buildRelay } from "./relay.mjs";

await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/roamspace.cjs",
  bundle: true,
  platform: "node",
  target: "node26",
  format: "cjs",
  // See `program` in src/threads.ts.
  define: { "import.meta.filename": "undefined" },
  loader: { ".sh": "text", ".md": "text", ".py": "text", ".html": "text", ".desktop": "text", ".list": "text" },
  plugins: [
    {
      name: "text-without-extension",
      setup: (b) => {
        b.onLoad({ filter: /(Dockerfile|gitconfig|known_hosts|sudoers|tint2rc|xterm|hooks|(?:away|fill|saves)\.mjs|(?:opencode|sign-in)\.js)$/ }, async ({ path }) => ({
          contents: await (await import("node:fs/promises")).readFile(path, "utf8"),
          loader: "text",
        }));
      },
    },
  ],
});
if (process.argv.includes("--bundle-only")) process.exit();
buildRelay("dist/roamspace-relay");
writeFileSync(
  "dist/sea.json",
  JSON.stringify({
    main: "dist/roamspace.cjs",
    output: "dist/roamspace",
    disableExperimentalSEAWarning: true,
    useCodeCache: true,
    assets: { relay: "dist/roamspace-relay" },
  }),
);
execFileSync(process.execPath, ["--build-sea", "dist/sea.json"], { stdio: "inherit" });
chmodSync("dist/roamspace", 0o755);
