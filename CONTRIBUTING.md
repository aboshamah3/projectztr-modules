# Working on the tools

Thank you for helping. A small fix can come as a pull request right away. For something larger, open an issue first and
say what you want to change, so that nobody works for nothing. Something unsafe is reported
privately: see `SECURITY.md` in ProjectZTR.

A good way to start: connect a service with an account of your own, use it, and send a fix when something is not right.

What you send in is published under [Apache-2.0](LICENSE), like the rest. Send only what you may give away. If you take
code, a picture or a list from somebody else, name its source and licence in the `NOTICE` of the tool.

## What happens to your pull request

We work in a private repository, and each version is exported from there to here. So your pull request is not merged with
the button on GitHub. We put your change into the private repository first, with your name in the message, and it comes
back here with the next export. Then we close the pull request and say in which version it is. That is why every commit
here is by "ProjectZTR".

## Which repository?

| You change | Repository |
|---|---|
| one tool: its code, texts, prices, `tool.json` | this one |
| what tools can do at all: the shared packages, the rules, how a panel looks | `ProjectZTR` |
| the page about a tool (`docs/tools/<id>.md`), the recommended services (`registry/recommended.json`) | `ProjectZTR` |

A new tool usually needs both: first the change in ProjectZTR, then this repository with the new commit in
`.github/projectztr-commit`.

## Start

This repository is worked on as the folder `tools/` inside a checkout of ProjectZTR: see
[Build](README.md#build). All commands below run in the folder above, the one of ProjectZTR. With less
than 16 GB of memory, add `--concurrency=1` to `pnpm build`.

The full description of a tool is `docs/tool-authoring.md` in ProjectZTR. `node scripts/new-tool.mjs <id>` makes the folder
of a new one, with a list of what is left to do (`DONE.md`). It is not built into a release while its `.draft` file is there.

## Before you open a pull request

| What | Command |
|---|---|
| Every tool builds and packs | `pnpm tools:build` |
| Types of the tool | `pnpm --filter @ztr/tool-<id> typecheck` |
| Licences | `pnpm licences:check` |
| A new tool or a new package | `pnpm install --no-frozen-lockfile` first and `pnpm licences:check` after; `pnpm tools:build` writes the package and its licence into the `NOTICE` that ships |

GitHub runs these on every pull request, for all tools, and looks for keys and passwords in the files
(`.github/workflows/checks.yml`). The tests are not here: they live in our private repository, and we run them there for
every change that is sent in. You do not have to write one.

- Say in the pull request what you changed, how you tried it, and what should happen.
- `pnpm-lock.yaml` and the list of all licences belong to ProjectZTR. When yours changes them, send the change there too.
- **A changed tool needs a new version number** in its `tool.json` and `package.json`, once the old one was released. ZTR
  keeps an installed version as it is, so a release with other content under an old number is refused.
- Every call to a service goes through `ctx.fetch`, to an address that `tool.json` names.
- Text that people read is everyday English, and true. Say what a service costs.
- No real person, address or key in any file. Use `example.com`.

## Making a release

For the people who may publish. This repository is written by an export from the private repository we work in, together
with ProjectZTR. Nobody changes or commits anything here by hand.

1. In the private repository, give every changed tool a new version number, and commit. When a shared package has changed
   since the last release, every tool that contains it needs one too.
2. Export, then push ProjectZTR first and this repository second. The export writes the commit of ProjectZTR that the tools
   belong to into `.github/projectztr-commit`. ProjectZTR must have that commit (on `main` or in a tag), with every
   package of the tools in its `pnpm-lock.yaml`: anything else is refused. So if you use a pull request for an export,
   merge with a **merge commit, never squashed or rebased**.
3. `git tag v0.1.1 && git push origin v0.1.1`. GitHub runs all checks, compares with every earlier release, and makes the
   archives and the list of tools, `index.json`. The numbers of these tags are their own; the version of a tool is in its
   `tool.json`.
4. **The job `sign` waits for your approval**, for up to 7 days. Look at what the tag contains before you allow it: ZTR
   installs what a signed list names. The key is `ZTR_LIST_SIGNING_KEY` in the environment `release` of this repository.
   That environment must have you as required reviewer and allow tags `v*` only, or the key is not protected. After
   that, the archives, the list and its signature are published.
5. In the private repository:
   `pnpm tools:pin https://github.com/<account>/projectztr-modules/releases/download/v0.1.1/index.json`. It refuses a list
   whose signature does not fit, and one made from a commit that is not on `main` or in a tag here. The next version of
   ProjectZTR then comes with these tools. An installation that looks for newer lists finds them before that.
