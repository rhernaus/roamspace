/** The docs name only commands, options, files and headings that exist. The programs themselves say which commands those are. */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { assert, it } from "@effect/vitest";
import type { Command, HelpDoc } from "effect/cli";

import { command } from "../src/cli.ts";
import { RECIPE } from "../src/image.ts";

const GUIDE = "docs/guide.md";
const COMMANDS = "docs/commands.md";
const UPDATES = "docs/updates.md";
const OLDER = "docs/older-versions.md";
const DOCS = ["README.md", "CONTRIBUTING.md", "image/agents.md", ...fs.readdirSync("docs").filter((name) => name.endsWith(".md")).map((name) => `docs/${name}`)];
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
      Object.entries({ away: "away.mjs", "workspace-save": "saves.mjs", "workspace-restore": "saves.mjs", "workspace-restart": "saves.mjs", "workspace-sign-in": "saves.mjs", "workspace-secret": "saves.mjs" }).map(([name, file]) => {
        // They look at their own name.
        const program = path.join(folder, `${name}.mjs`);
        fs.copyFileSync(`image/${file}`, program);
        // Without SAVES_ROOT, it starts itself again with sudo.
        const text = execFileSync(process.execPath, [program, "--help"], { encoding: "utf8", env: { ...process.env, SAVES_ROOT: "0" } });
        const found = [...text.matchAll(/(^ {2})?(--[a-z][a-z-]*)( <)?/gmu)].map(([, isOwnLine, option, value]) => ({ isOwnLine, option: option!, value: value !== undefined }));
        // The line of its own says it best. Some are only in the usage.
        const needsValue = (option: string) => (found.find((one) => one.option === option && one.isOwnLine) ?? found.find((one) => one.option === option && one.value))?.value === true;
        return [name, new Map([...found.map(({ option }) => [option, needsValue(option)] as const), ["--help", false], ["-h", false]])];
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
    else if (!["--help", "-h", "--version", "-v"].includes(name!)) {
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
const wrongOption = (program: string, words: ReadonlyArray<string>) => {
  for (let at = 0; at < words.length; at += 1) {
    const [name, value] = words[at]!.split(/=(.*)/su);
    // What comes after that is the command that `away` runs, with options of its own.
    if (name === "--" || (program === "away" && !name!.startsWith("-"))) return undefined;
    if (!name!.startsWith("-")) continue;
    const needsValue = optionsOf[program]!.get(name!);
    if (needsValue === undefined) return `there is no option ${name}`;
    if (needsValue && value === undefined) at += 1;
  }
  return undefined;
};

const FENCE = /^ *```[^\n]*\n(.*?)^ *```/gmsu;
const QUOTED = /"(?:\\.|[^"\\])*"|'[^']*'/u.source;
/** A comment, a file to read or write, the end of a command, or a word, which can have quotes or `<a name>` in it. */
const PART = new RegExp(`(#.*|\\d?>+ *[^\\s;&|]+|< +\\S+)|([|&;()]+)|((?:${QUOTED}|<[\\w -]+>|[^\\s'"|&;()<>])+)`, "gu");
/** The commands in one line of shell, also those in quotes, as for ssh. Each is a list of words. */
const commandsIn = (line: string): ReadonlyArray<ReadonlyArray<string>> => {
  const all: Array<Array<string>> = [[]];
  const inside: Array<ReadonlyArray<string>> = [];
  for (const [, , end, word] of line.matchAll(PART)) {
    if (end !== undefined) all.push([]);
    if (word === undefined) continue;
    all.at(-1)!.push(word);
    for (const [quoted] of word.matchAll(new RegExp(QUOTED, "gu"))) inside.push(...commandsIn(quoted.slice(1, -1)));
  }
  return [...all, ...inside];
};
const BEFORE = /^(?:sudo|if|then|else|while|until|do|!|\{|[A-Za-z_]\w*=.*)$/su;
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
    commandsIn(one).flatMap((all) => {
      const [first = "", ...words] = all.slice(all.findIndex((word) => !BEFORE.test(word)));
      const program = first.replace(/^~\/\.local\/bin\//u, "");
      return program === "roamspace" || Object.hasOwn(optionsOf, program) ? [{ program, words, isWhole }] : [];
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
    ...[...text.replace(FENCE, "").matchAll(/\]\(([^)\s]+)[^)]*\)/gu)]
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
    const wrong = program === "roamspace" ? wrongIn(words, isWhole) : wrongOption(program, words);
    return wrong === undefined ? [] : [`${file}: \`${[program, ...words].join(" ")}\`: ${wrong}`];
  });

it("each command in the docs exists, with its options", () => {
  // The notes for each version also tell what older ones had.
  const now = (file: string) => ([UPDATES, OLDER].includes(file) ? read(file).split("\n## Notes for each version\n")[0]! : read(file));
  assert.deepStrictEqual(DOCS.flatMap((file) => wrongCommands(file, now(file))), []);
  assert.isAbove(linesIn(read(GUIDE)).length, 50);
});

/** With a space at the end, so that `list` is not the start of another one. */
const allCommands = (() => {
  const all = (known: Known, at: string): ReadonlyArray<string> =>
    known.children.size === 0 ? [at] : [...known.children].flatMap(([name, child]) => (child.isHidden ? [] : all(child, `${at}${name} `)));
  return [...all(roamspace, "roamspace "), ...Object.keys(optionsOf).map((name) => `${name} `)];
})();

it("each command is in the guide", () => {
  const used = linesIn(read(GUIDE)).map(({ program, words }) => `${[program, ...words].join(" ")} `);
  assert.deepStrictEqual(allCommands.filter((name) => !used.some((one) => one.startsWith(name))), []);
});

it("the table of all commands has each one, once", () => {
  const rows = [...read(COMMANDS).matchAll(/^\| (`[^|]+) \|/gmu)].flatMap(([, cell]) => [...cell!.matchAll(/`([^`]+)`/gu)].map(([, one]) => `${one} `));
  // This one has no options. And `roamspace storage` also works without a command behind it.
  const all = [...allCommands, "workspace-doctor "];
  assert.lengthOf(rows.filter((row) => row === "roamspace storage "), 1);
  assert.deepStrictEqual(all.filter((name) => rows.filter((row) => row.startsWith(name)).length !== 1), []);
  assert.strictEqual(rows.length, all.length + 1);
});

it("each message in the known problems is still one that a program shows", () => {
  const programs = ["src", "image"].flatMap((folder) => fs.readdirSync(folder).map((name) => read(`${folder}/${name}`)));
  const messages = [...read("docs/known-problems.md").matchAll(/\*\*"([^"]+)"\*\*/gu)].map(([, message]) => message!);
  // What differs each time is a `…` there.
  assert.deepStrictEqual(messages.filter((message) => !programs.some((text) => message.split("…").every((part) => text.includes(part)))), []);
  assert.isAbove(messages.length, 10);
});

it("a report by an agent has the headings of the form", () => {
  const [, ...labels] = [...read(".github/ISSUE_TEMPLATE/problem.yml").matchAll(/^ {6}label: (.+)$/gmu)].map(([, label]) => label!);
  assert.include(read("docs/known-problems.md").replace(/\s+/gu, " "), `${labels.join(", ")}.`);
  assert.include(labels, "What happened");
});

it("a link to the notes of a version still works after they moved", () => {
  const moved = [...anchorsIn(read(OLDER))].filter((anchor) => anchor.startsWith("to-"));
  assert.deepStrictEqual(moved.filter((anchor) => !read(UPDATES).includes(`<a id="${anchor}"></a>`)), []);
  assert.include(moved, "to-0180");
});

it("the version in package.json has notes for the page of its release, and so has each other one that is still here", () => {
  const versions = [...read(UPDATES).matchAll(/^### (\d+\.\d+\.\d+)$/gmu)].map(([, version]) => version!);
  assert.include(versions, JSON.parse(read("package.json")).version);
  // It fails if one does not have both lists.
  for (const version of versions) assert.notMatch(execFileSync(process.execPath, ["scripts/notes.mjs", version], { encoding: "utf8" }), /\]\((?!https:)/u);
});

it("the headings that messages of released versions name are still in the guide", () => {
  const anchors = anchorsIn(read(GUIDE));
  assert.deepStrictEqual(["when-a-machine-is-lost", "use-the-second-copy", "a-second-copy", "damaged-saves", "a-disk-with-btrfs"].filter((one) => !anchors.has(one)), []);
});

it("each link to a file or a heading leads somewhere, also those that the programs show", () => {
  const programs = [...["src", "image", "relay"].flatMap((folder) => fs.readdirSync(folder).map((name) => `${folder}/${name}`))].filter((file) => !DOCS.includes(file) && fs.statSync(file).isFile());
  assert.deepStrictEqual(DOCS.flatMap((file) => brokenLinks(file, read(file))), []);
  assert.deepStrictEqual(programs.flatMap((file) => brokenLinks(file, [...read(file).matchAll(HERE)].join("\n"))), []);
});

it("each workspace gets all pages, and the links in them work there too", () => {
  const pages = DOCS.filter((file) => file.startsWith("docs/"));
  assert.deepStrictEqual(Object.keys(RECIPE).filter((file) => file.startsWith("docs/")).sort(), pages.toSorted());
  assert.match(RECIPE.Dockerfile!, /^COPY docs\/ \/opt\/roamspace\/docs\/$/mu);
  // The pictures stay behind, and their text says the same.
  const linked = pages.flatMap((file) => [...RECIPE[file]!.replace(FENCE, "").matchAll(/(?<!!)\[[^\]]*\]\(([^)#\s]+)/gu)].map(([, to]) => to!).filter((to) => !/^[a-z]+:/u.test(to)).map((to) => path.join("docs", to)));
  assert.deepStrictEqual(linked.filter((file) => !pages.includes(file)), []);
  assert.isAbove(linked.length, 10);
  const named = ["src", "image"].flatMap((folder) => fs.readdirSync(folder).map((name) => `${folder}/${name}`)).filter((file) => fs.statSync(file).isFile()).flatMap((file) => [...read(file).matchAll(/\/opt\/roamspace\/(docs\/[\w-]+\.md)/gu)].map(([, page]) => page!));
  assert.deepStrictEqual(named.filter((file) => !pages.includes(file)), []);
});

it("the note that goes into every session of an agent stays short: the rest is in `--help` and the docs", () => {
  assert.isBelow(read("image/agents.md").split(/\s+/u).length, 700);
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
    ["Use `away --on my-server --bakc dist pnpm build`.", "no option --bakc"],
    ["Use `away --relay --why \"a reason\" --wiat`.", "no option --wiat"],
    ["Use `workspace-restore notes.md --lits`.", "no option --lits"],
    [block("roamspace list && roamspace strat demo"), "no command strat"],
    [block("if sudo A=1 true; then B='c d' sudo ~/.local/bin/roamspace strat demo; fi"), "no command strat"],
    [block('ssh my-server "roamspace strat demo"'), "no command strat"],
  ] as const) {
    const found = wrongCommands("one.md", text);
    assert.strictEqual(found.length, 1, text);
    assert.include(found[0], problem);
  }
  for (const text of ["`systemctl --user restart roamspace`", "`roamspace start demo --no-docker`", "`away pnpm test --watch`", block("roamspace restore demo a --to ~/b # add --sav"), block("roamspace list; echo done"), block("roamspace list|grep x"), block("roamspace list -h > a.txt")])
    assert.deepStrictEqual(wrongCommands("one.md", text), []);

  const doc = "# One `two`: three & four\n## Same\n## Same\n";
  assert.deepStrictEqual([...anchorsIn(doc)], ["one-two-three--four", "same", "same-1"]);
  for (const link of ["#same-2", "none.md", 'none.md "title"', "../LICENSE/none", "guide.md#none", "https://github.com/rhernaus/roamspace/blob/main/docs/guide.md#none"])
    assert.strictEqual(brokenLinks("docs/one.md", `${doc}[a](${link})`).length, 1, link);
  for (const link of ["#same-1", "../LICENSE", "guide.md#saves", "https://example.com/#none"])
    assert.deepStrictEqual(brokenLinks("docs/one.md", `${doc}[a](${link})`), []);
});
