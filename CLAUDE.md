# Halo Bot — working notes for an agent on shift

## Finish line (the product contract — do not trade any of it away)

1. A named bot is a durable teammate: own memory, workspace (box), browser session, permissions,
   optional schedule, optional model.
2. On this Windows PC, with llama.cpp at localhost:8080 (Gemma 4 E4B) **and** with an OpenRouter key,
   a bot takes a real job and finishes it (watch a page → extract what changed → write an artifact in
   its box → leave a review list; or research a list → draft messages that are never sent). Proven by
   an end-to-end run against a scripted model **and** a live turn where tools fire.
3. A ~4B local model can ACT: compact tool catalog, short contract prompt, and tool calls parsed out of
   content when native tool calling fails.
4. Hosted APIs are first-class: OpenRouter headers (HTTP-Referer, X-Title), fallbacks, usage + cost
   recorded. llama.cpp quirks (stream_options, missing tool_calls) handled, not assumed away.
5. Irreversible actions stop for a human; the audit row exists before the action; bots stay out of each
   other's logins; anything from web/files/other bots arrives fenced as data.
6. Builds and runs on Windows. `npm run typecheck`, `npm run lint`, `npm test`, `npm run verify`, `npm run verify:browser` green; `npm run verify:package` after `npm run package`, and `npm run verify:install` with the last installer and the new one before a version goes to another computer.
7. README / Setup / About say what this build actually does.

## Layout

- `host/` — runtime, no Electron imports. `runner.ts` is the loop + the one gate. `provider.ts` speaks to
  models. `tools.ts` puts the tool table together from the area modules in `tools/`. `prompt.ts` builds the system prompt. `policy.ts` decides,
  `audit.ts` records (hash-chained), `fence.ts` marks untrusted text, `box.ts` + `native/halo-box`
  confine a bot's shell in its own AppContainer. `boxfile.ts` is how Halo's tools reach a file in a box: it opens it, then asks
  the open handle where it is. Anything new that reads or writes there for a bot goes through it. `sites.ts` reads a bot's list of sites, which it uses only
  when `asksBeforeNewSites` is on. Whatever Halo tells the model or writes to its log that names a folder goes through `unnamed` in `folders.ts`.
- `host/linux.ts` + `linux/Dockerfile` — the bots' second shell: a fresh container (`wslc.exe`) per command, offline, with the box as `/box`. The image is named
  after the hash of the recipe. The user's own WSL distributions are never touched.
- `electron/` — main process, IPC, per-bot browser (`computer.ts`, `page.ts`), local models, phone, box files.
- `src/` — React renderer. Conversations live in `conversations.ts`, outside React, so a streaming bot redraws one message.
- `skills/` — skills every bot comes with. One taken from somebody else is pinned and hashed in `skills/SOURCES.json` (`scripts/skills-fetch.mjs`). A small model does not open one by itself, so `host/skills.ts` `chooseSkill` asks it
  which one fits, in a request of its own, and the runner opens that one. None goes in without `evals/skills.mts` run both ways.
- `host/shelltext.ts` splits a PowerShell command; the gate, the floor and the review all read it through that.
- `scripts/verify.mts` — scripted-model end-to-end checks of the gate, fence, floor and a real job.
- `scripts/browser.mjs` — the real browser against awkward pages.
- `scripts/job.mts` + `evals/` — real jobs against a live model (llama.cpp or OpenRouter); `--tag hard` for the ones that still fail sometimes.

## Rules

- npm may be off the Bash tool PATH: add the Node folder, or use PowerShell.
- A test window pops up on the owner's screen and they will click in it. Start test copies with `--hidden` and their own `--user-data-dir`; never touch `%APPDATA%\Halo Bot`.
- Commits are authored by the owner only: no Co-Authored-By / "Generated with" lines.
- Never print or commit keys. OpenRouter key: `D:\openrouterAPI.md` → env `OPENROUTER_API_KEY` at run time.
- Local models on the desktop PC: launchers in `%LOCALAPPDATA%\Programs\llama.cpp\*.bat|*.cmd`, run with `--no-pause`; Gemma 4 26B
  answers on :9934. Stop only a server you started.
- The front of the prompt is the cost on a local model: never put anything that changes per step into the system prompt, because
  llama.cpp reuses its cache only up to the first differing token.
- OpenRouter free models only (`:free`); 50 requests/day on this account.
- Never start Halo from source on the data folder of the installed app: the installed one encrypts its cookies, and a run from
  source signs every bot out.
- The owner's app data (`%APPDATA%\Halo Bot`) had its old bots moved to `_archive_2026-09-27\` on request —
  moved, not deleted.
- Track work in `TASKS.md`. End-of-shift log goes in `docs/WORK_<date>.md`, brutal register.
