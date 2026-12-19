# Contributing

Keep changes focused.

## Run it

```bash
npm install
npm start          # build and launch
npm run dev        # hot reload
```

You need Node 24+, a model server that speaks OpenAI-compatible chat completions with tool calling,
and, for the box helper, Rust. Without Rust the app still builds and runs, with bots' commands switched
off; the About page says so.

Run from source, Halo uses the same data folder as the installed app. The installed one encrypts its bots'
cookies and Electron from npm cannot read them, so a run from source signs the bots out of every site they
signed in to since. Keep a folder apart for it: `npx electron . --user-data-dir=<folder>`.

## Checks before you open a PR

| Command | What it is for |
|---|---|
| `npm run typecheck` | `tsc` across the app, the runtime and the scripts. Must be clean. |
| `npm test` | The pure pieces: the floor's patterns, the scheduler's arithmetic, the fence, the store's round trips. Node's own runner, no framework. |
| `npm run verify` | The loop itself, driven end to end against a scripted model on loopback. This is the one that finds things. |
| `npm run lint` | ESLint. Must be clean. |
| `npm run verify:browser` | The bots' real browser against pages built to be awkward. |
| `npm run package` | Only when you shipped a change — otherwise `release/*.exe` silently lags the source. `-- --dir` stops before the installer. |
| `npm run verify:package` | What `npm run package` made: what is in it, the licences beside it, the fuses, and that it does not start once tampered with. |
| `npm run verify:install -- <older Setup.exe> <newer Setup.exe>` | The installer for real, on this account: install the older one, make a bot, install the newer one over it, find the bot, uninstall, look at what is left. Refuses to run while Halo Bot is installed here, for this account or all users. |

CI runs all of them but `verify:install` on every pull request and every push to `master`, on Windows, because the box
helper, the integrity labelling and half the policy floor are Windows-specific and a green Linux run
would be checking a different program.

## The rule that is not style

**Say why, not what.** The diff already says what changed. A comment here earns its place by naming
the decision and what it is protecting against — usually a failure that actually happened. Look at
`host/policy.ts` or `host/fence.ts` for the register. The odd-looking choices in this codebase are
deliberate, and the comments are how the next person finds that out before "simplifying" one.

## Where things live

```
electron/   main process: window, IPC, the bot's browser, teach recorder, webhook listener
host/       agent runtime: store, provider, tools, policy, memory, skills, subagents,
            runner, scheduler, MCP, fence, compaction, expression, audit, personas, n8n
src/        renderer: React
native/     halo-box — a Rust helper that runs a box command in the bot's own AppContainer
scripts/    build, icons, and verify.mts — the end-to-end harness
skills/     the skills every bot comes with, and where each was taken from
linux/      the recipe of the bots' Linux machine; a change to it is a new image for everybody who has one
evals/      the jobs scripts/job.mts gives a live model, and how each is judged
docs/       where the project stands, the notes on OpenBot and Hermes, and a record of every pass over this code
```

## Adding a tool

A tool is an entry in one of the area modules under `host/tools/` (put together as `TOOLS` in `host/tools.ts`). Three things are
easy to get wrong:

1. **The surface.** `tool.surface` is what sends it through the approval gate. A tool with no surface
   is never gated — that is right for `SendMessage` and wrong for anything that touches the machine.
2. **The fence.** Everything a tool returns is fenced by default. Add it to `INTERNAL` in
   `host/fence.ts` *only* if its output is Halo's own words about Halo's own state — a count, an
   acknowledgement, a row we just wrote. The safe way round is the default one.
3. **The prompt.** If the system prompt or the reference docs name a tool, it has to exist.
   `MessageSubagent` was documented for weeks and did not, and bots followed the documentation.

## Adding a skill

A skill in `skills/` reaches every bot as Halo's own word, not as data from outside. So:

1. **Read all of it first**, the files beside `SKILL.md` too. One from somebody else is taken at a commit: a line in
   `skills/SOURCES.json` with the repository, the 40 characters of the commit, the path and the licence. Then
   `node scripts/skills-fetch.mjs`. It writes down the hash of every file, and `host/skills.test.ts` holds them to it.
2. **Show that it helps.** Add two jobs with something in them that is easy to get wrong to `evals/skills.mts`, one of them
   not looked at while writing the skill, and run them with `--skills off` and `--skills on`, ten times each. A skill that makes no difference costs every bot
   tokens, and one that looks helpful can do harm: a template with a block for every topic had the model
   make one up for a topic the notes did not cover.
3. **Text only.** A box has no Python and no network. The Linux machine has Python, and not everybody has the machine.

## Reporting a security issue

Not here — see [SECURITY.md](SECURITY.md).
