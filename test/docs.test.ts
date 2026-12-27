/** The docs name only commands, options, files and headings that exist. The programs themselves say which commands those are. */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { assert, it } from "@effect/vitest";
import type { Command, HelpDoc } from "effect/cli";

import { command } from "../src/cli.ts";

const GUIDE = "docs/guide.md";
const DOCS = ["README.md", "image/agents.md", ...fs.readdirSync("docs").filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`)];
const read = (file: string) => fs.readFileSync(file, "utf8");

interface Known {
  readonly help: HelpDoc.HelpDoc;
  readonly children: ReadonlyMap<string, Known>;
  readonly isHidden: boolean;
}
/** `--help` is made from the same. */
const lookAt = (one: Command.Command.Any): Known => ({
  help: (one as unknown as { buildHelpDoc: (at: ReadonlyArray<string>) => HelpDoc.HelpDoc }).buildHelpDoc([]),
  children: new Map(
    one.subcommands
      .flatMap(({ commands }) => [...commands])
      .flatMap((child) => [child.name, ...(child.alias === undefined ? [] : [child.alias])].map((name) => [name, lookAt(child)] as const)),
  ),
  isHidden: one.unlisted,
});
const roamspace = lookAt(command);

/** The options in what `<name> --help` prints, and whether each needs a value. */
const optionsOf = (() => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "docs-"));
  try {
    return Object.fromEntries(
      Object.entries({ away: "away.mjs", "workspace-save": "saves.mjs", "workspace-restore": "saves.mjs" }).map(([name, file]) => {
        // They look at their own name.
        const program = path.join(folder, `${name}.mjs`);
        fs.copyFileSync(`image/${file}`, program);
        const text = execFileSync(process.execPath, [program, "--help"], { encoding: "utf8" });
        return [name, new Map([["--help", false], ...[...text.matchAll(/(--[a-z]+)( <)?/gu)].map(([, option, value]) => [option!, value !== undefined] as const)])];
      }),
    );
  } finally {
    fs.rmSync(folder, { recursive: true });
  }
})();

/** What is wrong with these words after `roamspace`, or undefined. A sentence can leave out what the command needs. */
const wrongIn = (words: ReadonlyArray<string>, isWhole: boolean): string | undefined => {
  let [known, at] = [roamspace, 0];
  for (; known.children.size > 0 && words[at] !== undefined && !words[at]!.startsWith("-"); at += 1) {
    const next = known.children.get(words[at]!);
    if (next === undefined) return `there is no command ${words[at]}`;
    known = next;
  }
  const { flags, args = [] } = known.help;
  let count = 0;
  for (; at < words.length; at += 1) {
    const [name, value] = words[at]!.split(/=(.*)/su);
    if (name === "--") {
      count += words.length - at - 1;
      break;
    }
    if (!name!.startsWith("-")) count += 1;
    else if (!["--help", "--version"].includes(name!)) {
      const flag = flags.find((one) => name === `--${one.name}` || one.aliases.includes(name!) || (one.type === "boolean" && name === `--no-${one.name}`));
      if (flag === undefined) return `there is no option ${name}`;
      if (flag.type !== "boolean" && value === undefined && words[(at += 1)] === undefined && isWhole) return `${name} needs a value`;
    }
  }
  if (count > args.length && !args.some(({ variadic }) => variadic)) return "it has too many words";
  if (!isWhole) return undefined;
  const missing = args.slice(count).find(({ required }) => required);
  return missing === undefined ? undefined : `it needs <${missing.name}>`;
};
/** Only the options before the command that it runs. */
const wrongOption = (options: ReadonlyMap<string, boolean>, words: ReadonlyArray<string>) => {
  for (let at = 0; words[at]?.startsWith("--") && words[at] !== "--"; at += 1) {
    const [name, value] = words[at]!.split(/=(.*)/su);
    if (!options.has(name!)) return `there is no option ${name}`;
    if (options.get(name!) && value === undefined) at += 1;
  }
  return undefined;
};

const FENCE = /^ *```[^\n]*\n(.*?)^ *```/gmsu;
interface Line {
  readonly program: string;
  readonly words: ReadonlyArray<string>;
  readonly isWhole: boolean;
}
const linesIn = (text: string): ReadonlyArray<Line> => {
  const code = [...text.matchAll(FENCE)].flatMap(([, block]) => block!.replace(/\\\n/gu, " ").split("\n"));
  // A backtick that is left over in one paragraph says nothing about the next.
  const inline = text.replace(FENCE, "\n\n").split(/\n\s*\n/u).flatMap((part) => [...part.matchAll(/`([^`]+)`/gu)].map(([, one]) => one!.replace(/\s+/gu, " ")));
  return [...code.map((one) => ({ one, isWhole: true })), ...inline.map((one) => ({ one, isWhole: false }))].flatMap(({ one, isWhole }) =>
    // Where a command can start, so not the service `roamspace` or its folder.
    [...one.matchAll(/(?:^|[|;&('])\s*(?:~\/\.local\/bin\/)?(roamspace|away|workspace-save|workspace-restore)(?= |$)([^\n]*)/gu)].map(([, program, rest]) => {
      const words = rest!.match(/"[^"]*"|'[^']*'|[^\s'"]+/gu) ?? [];
      const end = words.findIndex((word) => /^(?:#|[|&;]|\d?>|<$)/u.test(word));
      return { program: program!, words: (end === -1 ? words : words.slice(0, end)).map((word) => word.replace(/\)$/u, "")), isWhole };
    }),
  );
};

/** As GitHub names them. */
const anchorsIn = (text: string) => {
  const counts = new Map<string, number>();
  return new Set(
    [...text.replace(FENCE, "").matchAll(/^#{1,6} +(.+?) *$/gmu)].map(([, heading]) => {
      const anchor = heading!.replace(/\]\([^)]*\)/gu, "").toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replaceAll(" ", "-");
      const count = counts.get(anchor) ?? 0;
      counts.set(anchor, count + 1);
      return count === 0 ? anchor : `${anchor}-${count}`;
    }),
  );
};
const HERE = /https:\/\/(?:github\.com\/rhernaus\/roamspace\/blob|raw\.githubusercontent\.com\/rhernaus\/roamspace)\/main\/([\w./-]*[\w/-](?:#[\w-]+)?)/gu;
const brokenLinks = (file: string, text: string, textOf = read) =>
  [
    ...[...text.replace(FENCE, "").matchAll(/\]\(([^)\s]+)\)/gu)]
      .map(([, to]) => to!)
      .filter((to) => !/^[a-z]+:/u.test(to))
      .map((to) => (to.startsWith("#") ? `${file}${to}` : path.join(path.dirname(file), to))),
    ...[...text.matchAll(HERE)].map(([, to]) => to!),
  ].flatMap((to) => {
    const [target, anchor] = to.split("#") as [string, string | undefined];
    if (target !== file && !fs.existsSync(target)) return [`${file}: there is no ${target}`];
    return anchor === undefined || anchorsIn(target === file ? text : textOf(target)).has(anchor) ? [] : [`${file}: there is no heading for ${to}`];
  });
const wrongCommands = (file: string, text: string) =>
  linesIn(text).flatMap(({ program, words, isWhole }) => {
    const wrong = program === "roamspace" ? wrongIn(words, isWhole) : wrongOption(optionsOf[program]!, words);
    return wrong === undefined ? [] : [`${file}: \`${[program, ...words].join(" ")}\`: ${wrong}`];
  });

it("each command in the docs exists, with its options", () => {
  // The notes for each version also tell what older ones had.
  const now = (file: string) => (file === "docs/updates.md" ? read(file).split("\n## Notes for each version\n")[0]! : read(file));
  assert.deepStrictEqual(DOCS.flatMap((file) => wrongCommands(file, now(file))), []);
  assert.isAbove(linesIn(read(GUIDE)).length, 50);
});

it("each command is in the guide", () => {
  const used = linesIn(read(GUIDE)).flatMap(({ program, words }) => (program === "roamspace" ? [`${words.join(" ")} `] : []));
  const all = (known: Known, at: string): ReadonlyArray<string> =>
    known.children.size === 0 ? [at] : [...known.children].flatMap(([name, child]) => (child.isHidden ? [] : all(child, `${at}${name} `)));
  assert.deepStrictEqual(all(roamspace, "").filter((name) => !used.some((one) => one.startsWith(name))), []);
});

it("each link to a file or a heading leads somewhere, also those that the programs show", () => {
  const programs = ["src", "image"].flatMap((folder) => fs.readdirSync(folder).map((name) => `${folder}/${name}`)).filter((file) => !DOCS.includes(file) && fs.statSync(file).isFile());
  assert.deepStrictEqual(DOCS.flatMap((file) => brokenLinks(file, read(file))), []);
  assert.deepStrictEqual(programs.flatMap((file) => brokenLinks(file, [...read(file).matchAll(HERE)].join("\n"))), []);
});

it("each file in AGENTS.md exists", () => {
  const files = [...read("AGENTS.md").matchAll(/`((?:src|test|image|scripts|docs|\.github)\/[\w./-]+)/gu)].map(([, file]) => file!);
  assert.deepStrictEqual(files.filter((file) => !fs.existsSync(file)), []);
  assert.isAbove(files.length, 10);
});

it("finds what is wrong", () => {
  const block = (text: string) => `\`\`\`sh\n${text}\n\`\`\``;
  for (const [text, problem] of [
    ["Run `roamspace strat demo`.", "no command strat"],
    ["Run `roamspace start demo\n--dokcer`.", "no option --dokcer"],
    ["Run `roamspace list demo site`.", "too many words"],
    [block("roamspace move demo"), "needs <machine>"],
    [block("ssh my-server '~/.local/bin/roamspace exce demo -- tar'"), "no command exce"],
    [block("a=$(roamspace setup --logn agents.env) && echo"), "no option --logn"],
    [block("roamspace cloud budget --total"), "--total needs a value"],
    ["Use `away --bakc dist pnpm build`.", "no option --bakc"],
    ["Use `workspace-restore --lits notes.md`.", "no option --lits"],
  ] as const) {
    const found = wrongCommands("one.md", text);
    assert.strictEqual(found.length, 1, text);
    assert.include(found[0], problem);
  }
  for (const text of ["`systemctl --user restart roamspace`", "`roamspace start demo --no-docker`", "`away pnpm test --watch`", block("roamspace restore demo a --to ~/b # add --sav")])
    assert.deepStrictEqual(wrongCommands("one.md", text), []);

  const doc = "# One `two`: three & four\n## Same\n## Same\n";
  assert.deepStrictEqual([...anchorsIn(doc)], ["one-two-three--four", "same", "same-1"]);
  for (const link of ["#same-2", "none.md", "../LICENSE/none", "guide.md#none", "https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#none"])
    assert.strictEqual(brokenLinks("docs/one.md", `${doc}[a](${link})`).length, 1, link);
  for (const link of ["#same-1", "../LICENSE", "guide.md#saves", "https://example.com/#none"])
    assert.deepStrictEqual(brokenLinks("docs/one.md", `${doc}[a](${link})`), []);
});
