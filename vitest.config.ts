import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

/** These take minutes, so each runs in this many parts at once. See test/part.ts. */
const PARTS = { relay: 14, away: 5 };
const part = (name: string, title: string, TEST_PART: string) => ({
  extends: true as const,
  test: { name: `${name} ${title}`, include: [`test/${name}.test.ts`], env: { TEST_PART } },
});
/** One test by its line, such as `test/away.test.ts:76`, is only in one of the parts, and Vitest wants it in all. */
const isLine = process.argv.some((one) => /\.test\.ts:\d+$/u.test(one));

/** `--shard` goes by the file, which the parts have in common. Without an order, two shards can take the same part. */
class InOrder extends BaseSequencer {
  override shard(files: TestSpecification[]) {
    return super.shard(files.toSorted((a, b) => a.project.name.localeCompare(b.project.name)));
  }
}

export default defineConfig({
  plugins: [
    {
      name: "text",
      enforce: "pre",
      load: (id) =>
        /(?:\.sh|\.md|\.py|\.html|\.desktop|\.list|(?:away|fill|saves)\.mjs|(?:opencode|sign-in)\.js|Dockerfile|gitconfig|known_hosts|sudoers|tint2rc|xterm|hooks)$/.test(id.split("?")[0]!)
          ? `export default ${JSON.stringify(readFileSync(id.split("?")[0]!, "utf8"))}`
          : null,
    },
  ],
  test: {
    // Some tests repeat a scenario with a crash at each step, and they are slower beside others. What waits in a test does so for five
    // minutes at most and then says for what, so this is a little longer.
    testTimeout: 330_000,
    hookTimeout: 330_000,
    // More than there are CPUs, because the long ones mostly wait.
    maxWorkers: Math.min(16, 4 * availableParallelism()),
    sequence: { sequencer: InOrder },
    projects: [
      {
        extends: true,
        test: { name: "short", include: ["test/**/*.test.ts"], exclude: Object.keys(PARTS).map((name) => `test/${name}.test.ts`) },
      },
      ...Object.entries(PARTS).flatMap(([name, count]) => {
        const parts = isLine ? 1 : count;
        return Array.from({ length: parts }, (_, i) => part(name, `${i + 1}`, `${i + 1}/${parts}`));
      }),
    ],
  },
});
