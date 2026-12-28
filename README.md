# The tools of ProjectZTR

ProjectZTR (Zero-To-Revenue, ZTR for short) helps small businesses find their first customers. It is the program: the
server, the web pages and the installer. What it can do with the outside world comes from **tools**: finding companies,
checking email addresses, sending through a service, booking meetings, taking payments and more. This repository,
`projectztr-modules`, holds them, one folder for each tool.

**You want to use ZTR?** Then you need nothing from here. Install `ProjectZTR`; it is in the same GitHub account as this
repository. When you ask for a tool there, ZTR downloads that one tool from the releases of this repository, and
installs it only when its checksum is the one in the list that came with your version of ZTR.

There is no release yet, neither here nor of ProjectZTR. To try ZTR now, build it as the README of ProjectZTR says.

## What is in a folder

| File | What |
|---|---|
| `tool.json` | what the tool is called, what it can do, which services it can use, and what each costs |
| `src/` | its code (TypeScript) |
| `migrations/` | its own database tables, when it has any |
| `prompts/`, `logos/`, `settings.schema.json` | texts for an AI model, pictures, settings, when it has any |
| `LICENSE`, `NOTICE` | its licence, and the software of others in its package |

`_template` is the start of a new tool and is never released. The page about each tool for the people who use it is in
`ProjectZTR`, under `docs/tools`.

## Build

A tool uses the shared packages of ProjectZTR and runs in its server. So this repository is not built alone: it
goes into the folder `tools/` of a checkout of `ProjectZTR`. You need Node 22.12 or newer and pnpm 9.

```sh
git clone https://github.com/<account>/ProjectZTR
cd ProjectZTR
git clone https://github.com/<account>/projectztr-modules tools
pnpm install
pnpm tools:build                              # builds and packs every tool
pnpm --filter @ztr/tool-booking typecheck     # the types of one tool
```

`.github/projectztr-commit` names the commit of ProjectZTR that these tools belong to. If the newest one does not
fit, use that. The other way round, `pnpm tools:checkout` in ProjectZTR gets the commit of this repository that belongs
to that version of the program.

The tests are not here: they live in our private repository, and we run them for every change that is sent in.

How to change a tool or write a new one: [CONTRIBUTING.md](CONTRIBUTING.md).

## Releases

A release holds one archive for each tool, `index.json` with their versions, sizes and SHA-256 checksums, and
`release.json` with the commit they were made from. A new version of ProjectZTR takes over that list, and from then on
people can install those tools. A version that was released once never changes.

## Licence

[Apache-2.0](LICENSE). Notices of others are in [NOTICE](NOTICE) and in the `NOTICE` of each tool. Something unsafe in a
tool? Please report it privately, the way `SECURITY.md` in ProjectZTR says, and not in a public issue.
