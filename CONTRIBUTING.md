# Contributing

For people and for their agents. Everything on GitHub is public: leave out names, addresses, keys and private code, also in pictures.

## Report a problem or an idea

1. Look in the [known problems](docs/known-problems.md) and the [open issues](https://github.com/rhernaus/roamspace/issues).
2. [Open an issue](https://github.com/rhernaus/roamspace/issues/new/choose), and choose **Problem** or **Idea**. One thing in each issue.

**A security problem?** Never in an issue: [report it privately](https://github.com/rhernaus/roamspace/security/advisories/new). Only the owner sees that.

**Agents:** `gh` does not show those forms. Read [problem.yml](.github/ISSUE_TEMPLATE/problem.yml) or [idea.yml](.github/ISSUE_TEMPLATE/idea.yml),
and use each `label` as a heading, in the same order. First show the user the text, and only send it after their yes.

## Open a pull request

- **A new feature that the owner did not ask for?** First open an issue, so that you do not make something that does not fit.
- **One subject in each pull request.** Another fix or a cleanup gets its own.
- **Leave the version in `package.json` as it is.** The merge of a new one releases it, so only the owner does that.
- **The title** says in plain words what gets better, such as "Moving back to a machine downloads only what differs".
- **The text** follows [the template](.github/pull_request_template.md). GitHub fills it in on the website. `gh` and the tools of agents often do not: then
  read that file, and use its headings.
- **The docs and their pictures are part of the change.** They go in the same pull request, and not in a later one: see [below](#docs-and-pictures).
- **Tested** says what you did and what you saw. "Tests pass" alone is not enough. Say also what you did not try.
- [AGENTS.md](AGENTS.md) says how to set up the project, and which tests belong to which change.

## Docs and pictures

Does your change give people something new, or does something they use work in another way? Then the same pull request has:

| What | Where |
| --- | --- |
| **The text** | In [the guide](docs/guide.md): what it does, how to use it, and its limits. Short, because the picture shows the rest. A command also goes in [the list](docs/commands.md) |
| **A small picture** | At the top of its part of the guide, such as [this one](docs/guide.md#let-agents-sign-in-for-you). A main feature also gets a part in the [README](README.md), with that picture |
| **A picture with numbered steps** | In [How it works](docs/how-it-works.md), if several parts work together, such as the service, your storage and a workspace. [An example](docs/how-it-works.md#logins-and-keys-for-agents) |

Does a picture that is there already show the old way? Then change it too. A fix, a new option or a change inside that nobody notices needs no new picture.

**Draw them with [`scripts/diagrams.py`](scripts/diagrams.py),** so that all look the same. Add a function for yours, call it at the end of the file, and run
`python3 scripts/diagrams.py`. Commit the script and the `.svg` files that it makes in `docs/images/`. Never change those by hand.

- **Each arrow has a verb,** such as "asks" or "uploads". With steps, it also has a number, and the list below the picture explains each one.
- **Show what people want to know,** and leave out the rest: who does what, where something is kept, and what does not go along.
- **Describe the picture in words** in the text between `![` and `]`, for who cannot see it.
- **Look at it** in a browser before you commit: no text touches an edge, a line or another text.

## Screenshots

Does something change that people see? Then show it **before and after**, in the same situation and at the same size. That goes for:

- what a command prints, and the screens of the relay program
- a web page, such as the one that shows the screen of an agent
- a picture in the docs

Is it new? Then only after. Is it about movement or time? Add a short video. Do only the words of a message change? Then the text before and after is enough.

**Upload them, and never commit them.** Only the pictures of the docs are in the project. For those, upload a screenshot too. On the website, drag them into the text. With `gh` 2.108 or newer, name the files in the text, and add them:

```md
| ![Before](./before.png) | ![After](./after.png) |
```

```sh
gh pr create --title "<title>" --body-file body.md --attach ./before.png --attach ./after.png
```

`gh pr edit`, `gh pr comment` and `gh issue create` have `--attach` too. It only works with write access to this repository. Without that, leave the
pictures out of the text, and ask the user to drag them in on the website.

Use example names such as `demo` and `laptop` in what you show.
