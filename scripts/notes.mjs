// Prints the notes of one version from docs/updates.md, for the page of its release. Usage: node scripts/notes.mjs 0.26.1
import { readFileSync } from "node:fs";

const [version] = process.argv.slice(2);
const start = `### ${version}\n`;
const notes = readFileSync(new URL("../docs/updates.md", import.meta.url), "utf8")
  .split(/^(?=##+ )/mu)
  .find((part) => part.startsWith(start))
  ?.slice(start.length)
  .trim();
if (notes === undefined || !/^\*\*You have to do\*\*\n\n- .*\n\n\*\*New\*\*\n\n- /su.test(notes)) {
  console.error(`docs/updates.md has no notes for ${version}, or not in the right form: a heading "### ${version}", and then the lists **You have to do** and **New**.`);
  process.exit(1);
}
const page = `https://github.com/rhernaus/roamspace/blob/v${version}/docs/updates.md`;
console.log(
  notes
    .replace(/\]\(([^)\s]+)/gu, (_, to) => `](${new URL(to, page)}`)
    // The page of a release starts a new line at each one in the text, so a sentence has to be on one line. Code stays as it is.
    .split(/(^ *```.*?^ *```$)/msu)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/(?<=\S)\n +(?=[^\s-])/gu, " ")))
    .join(""),
);
