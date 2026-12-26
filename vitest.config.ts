import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      name: "text",
      enforce: "pre",
      load: (id) =>
        /(?:\.sh|\.md|\.py|away\.mjs|Dockerfile|gitconfig|known_hosts)$/.test(id.split("?")[0]!)
          ? `export default ${JSON.stringify(readFileSync(id.split("?")[0]!, "utf8"))}`
          : null,
    },
  ],
  // Some tests repeat a scenario with a crash at each step.
  test: { include: ["test/**/*.test.ts"], testTimeout: 60_000 },
});
