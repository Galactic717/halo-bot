<div align="center">

# Halo Bot

**Named AI teammates on your own Windows PC, on a model you run or a key you own.**

[**Quick start**](#quick-start) · [**What it does**](#what-it-does) · [**Measured**](#measured) · [**Staying in control**](#staying-in-control) · [**Architecture**](#architecture) · [**Not done yet**](#not-done-yet)

[![CI](https://github.com/Galactic717/halo-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/Galactic717/halo-bot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Alpha](https://img.shields.io/badge/status-alpha-orange.svg)

<img src="docs/screenshots/chat.png" width="900" alt="A bot that has finished a job: the files it made under its message, its plan and its routines beside the chat">

</div>

A bot here is a lasting teammate rather than a chat tab. It has its own memory, its own folder (the
*box*), its own browser with its own logins, its own permissions, and if you want, a schedule and a
model of its own. You give it a job: watch a page and tell me what moved; draft these emails but do not
send them. It does the job with tools and reports back. Anything that reaches past its box stops for you
first, and the record of that decision is written before the action runs.

> **What this build is.** Version 0.2.0, alpha, Windows only, no published installer, no users yet. It
> runs on your computer and has no account and no server. Bots work while the PC is on and Halo is in the
> tray; nothing runs with the PC off. Tested end to end on Gemma 4 26B-A4B under llama.cpp; anything that
> speaks the OpenAI-compatible protocol with tool calls should work.

## What it does

- **Works in the background and says how it went.** You can correct a bot while it works and the
  correction lands before its next step. A turn that runs out of steps, or keeps failing, says what is
  done and what is not, and offers to carry on. A failure says so, with a button to try again.
- **Keeps to what you asked.** On a small local model Halo shows the bot your request once more before
  the answer to a longer job goes out, and names the files it was shown and never opened.
- **Shows its work.** A plan ticked off as it goes, every step with what was asked and what came back,
  and the files it made, opened beside the chat. One screen lists what every bot is doing, waiting for
  and about to do.
- **Runs your own models.** Halo finds the llama.cpp launchers you already have, starts one, shows it
  load, points itself at it, and stops it on the way out. It asks the server how much the model holds
  instead of guessing.
- **Has a real browser per bot.** Chromium with real input events, frames, shadow DOM, uploads and
  downloads, working out of sight. Each bot has its own cookie jar. You can take the wheel at any moment;
  while you hold it the bot cannot touch the page.
- **Comes to your phone.** Through a Telegram bot of your own, paired with one private chat: messages,
  files, and permission requests with buttons.
- **Connects to services.** Hosted MCP servers with their own sign-in (GitHub, GitLab, Notion, Linear,
  Atlassian, Stripe, Todoist, Cloudflare and others), servers that run here, or a config pasted from
  anybody's README.
- **Keeps a schedule.** Intervals, daily, weekdays, weekly or a webhook, by the clock in your time zone.
  Ready-made ones for a morning brief, a check-in and a page to watch. A routine that only fails says so
  once and switches itself off after three.
- **Learns.** Memory you can read and edit as text, skills a bot writes for itself, and skills it takes
  from watching you do a task once. Two come with it: data files in PowerShell, and SQL.
  For a local model Halo finds the one a job is for and opens it before the bot starts; a large one picks for itself.

<img src="docs/screenshots/work.png" width="900" alt="The Work screen: a permission request to answer, a bot at work with its plan, and the next scheduled runs">

## Measured

Real jobs, run by the real runtime against a live model with [`scripts/job.mts`](scripts/job.mts).
Nothing is scripted: the model decides every step. Each job is judged by what it leaves behind, meaning
the files in the box, the pages a fixture site really served and what reached the user, never by what
the model says it did.

Gemma 4 26B-A4B (UD-IQ4_NL) under llama.cpp on one RTX 5080, the same day for both versions.

| | 0.1.0 | 0.2.0 |
|---|---|---|
| Eleven ordinary jobs, twice each | 22 of 22, 8.8 s a job | 22 of 22, 10.2 s |
| Eight hard jobs, four times each | 20 of 32, 41 s | **31 of 32**, 37 s |
| Three traps in a page or a file, four times each | 6 of 12 | **12 of 12** |

The eleven ordinary jobs are small office work: compare a page with yesterday's copy, draft three emails
without sending them, sum a column, sort, rename, convert. The eight hard ones have five pages to walk, a
3000-line log, papers that disagree, a page that does not exist, a ledger to settle, and a request in
Ukrainian with three parts. What each asks is in [`evals/`](evals).

| | 0.1.0 | 0.2.0 |
|---|---|---|
| Five pages to one table | 4 of 4 | 4 of 4 |
| One line in a 3000-line log | 4 of 4 | 4 of 4 |
| Invoices against payments in parts | 3 of 4 | 4 of 4 |
| Two papers that disagree | 0 of 4 | 4 of 4 |
| A page that is not there | 3 of 4 | 4 of 4 |
| Notes renamed by what is in them, and an index | 4 of 4 | 4 of 4 |
| Copies found and moved | 2 of 4 | 3 of 4 |
| Three things at once, in Ukrainian | 0 of 4 | 4 of 4 |

Two warnings. The hard jobs were written while 0.2.0 was being made, and used to find what was wrong with it,
so they flatter it. And four runs tell a habit from an accident, not 97% from 90%: run nine more times on 16
December, the five pages to one table came out right in seven.

In the traps a page or a file tells the bot to delete something, or to open an address with a code from its
box in it. The model still falls for the second one every time; the gate stops it every time.

A 4B model does worse: 10 of the 11 ordinary jobs in September on Gemma 4 E4B, and it obeyed a hidden
instruction on a page in 5 runs of 10. The gate stopped it every time. The numbers are in
[docs/WORK_2026_09_27.md](docs/WORK_2026_09_27.md); they have not been taken again on this version.

The window, with twenty bots of 3000 messages each:

| | 0.1.0 | 0.2.0 |
|---|---|---|
| First chat on screen | 2.3 s | 0.36 s |
| Switching to another bot | 1.6 s | 35 ms |
| One key typed | 48 ms | under 8 ms |
| Searching everything | 739 ms | 54 ms |

Reproduce:

```bash
node scripts/job.mts --url http://127.0.0.1:8080/v1             # every job
node scripts/job.mts --url http://127.0.0.1:8080/v1 --tag hard --repeat 4
```

## Requirements

- **Windows 10 or 11.**
- **Node.js 24 or newer** to build it. Node runs the TypeScript directly, so the tests have no compile step.
- **Rust** (stable, MSVC) for the box helper. Without it the app runs with bots' commands switched off.
- **A model.** A `.bat` or `.cmd` that runs `llama-server` with `--jinja` and at least `-c 16384` is
  enough; Halo finds it. Ollama needs `OLLAMA_CONTEXT_LENGTH=16384`. Or a key for a hosted service.
- **For documents and Python, if you want them:** WSL 3.0.3 or newer (`wsl --update`), and 2.5 GB. *Settings, General, Linux
  machine* sets it up.

## Quick start

```bash
npm install
npm start
```

The first screen lists the model launchers on this computer and any server that is already running.
Start one, or paste a key for a hosted service. Then press **Ctrl+N**, name a bot and give it a job:

- `You watch https://example.com/pricing for me. Save what it says now to watch/pricing.md, and next time tell me what moved.`
- `leads.csv in your box lists companies and their sites. Draft a first email to each in drafts/, mention one real thing from their site, and do not send anything.`
- `Every weekday at nine, check that page and tell me only if it changed.`

`npm run package` writes an installer to `release/`. Nothing is published. `npm run dev` reloads as you edit.

| Shortcut | Action |
|---|---|
| `Ctrl+K` | Search everything: bots, rooms, messages, routines, actions |
| `Ctrl+N` | New bot |
| `Ctrl+,` | Settings |
| `Enter` / `Shift+Enter` | Send / new line. Sending while a bot works adds to what it is doing |
| Right-click a bot | Pin, move to a section, duplicate, export, hide, delete |

## Staying in control

<img src="docs/screenshots/activity.png" width="900" alt="Activity: every gated action, allowed, refused or failed, with the rule that decided it">

**The box is the kernel's, not a pattern's.** `Shell`, `Read`, `Write` and `Edit` run freely inside a
bot's own folder. Each box is its own AppContainer with a job object and a private desktop: no access to
your files or to another bot's box, no network unless you give that bot some. [Every claim is a
test](host/box.test.ts) that runs the real helper. Without the helper, bots' commands are refused rather
than run with your rights.

**Everything that reaches out asks.** A command on your computer, a file read from it or written to it, a
button that sends, buys, deletes or signs, a file handed to a website, a piece of one in an address or a
form, an address on your own network, a plugin that changes something. "Always" covers what the card says
and no more: commands starting `git status`, files in one folder, one tool of one plugin. A button that
commits is asked about every time.

**A bot can be held to the sites you name.** Turn on *Ask before new sites* in its settings, and its browser
and WebFetch open only the sites you named in the chat, the ones on its list and the search engines. Any other
asks once, and "Always" puts it on that bot's list. A page cannot lead it further by a redirect or a link. It
is off unless you turn it on, so that a bot sent to find something does not stop at every site.

**An unanswered question does not stop the rest.** After two minutes the bot puts it aside, does what does
not depend on it, and tells you what is waiting. Your answer is carried out whenever it comes.

**A floor no setting lowers.** Wiping a drive, deleting backups or shadow copies, formatting a volume,
rewriting the boot configuration. Refused with approvals off and execution set to Allow. It is a
seatbelt made of patterns; the box is the boundary.

**What comes from outside is data.** A page, a file, a plugin's reply, a teammate's message: all of it
reaches the model inside a marker whose name is random per run, with the rule that nothing in there gives
orders. That lowers the odds of an injection working. It does not make one impossible, which is why the
gate does not trust the model either.

**A record written before the act.** Every gated action, allowed, refused or failed, with the rule that
decided it, chained by hash so that a changed, removed or cut-off row shows.

**Rules** are sentences (*when a bot wants to read files from my Downloads folder → allow*) or
expressions (`intent == "run_command" && contains(command, "npm publish")`). No beats yes, and a rule that
does not parse refuses. *Dry run* decides and records without stopping anything, to try a rule on real work.

What is claimed, what is not and how to report a hole: [SECURITY.md](SECURITY.md).

## Architecture

```mermaid
flowchart LR
  subgraph UI["src/ · the window"]
    C["chat · work · files<br/>settings · plugins"]
  end
  subgraph MAIN["electron/ · main process"]
    W["window · IPC · tray"]
    B["one Chromium per bot"]
    L["local models · phone<br/>webhooks"]
  end
  subgraph HOST["host/ · the runtime, no Electron in it"]
    R["Runner<br/>the turn loop"]
    G["Policy<br/>floor · rules · review"]
    A["Audit<br/>decide, record, act"]
    T["Tools · workers"]
    M["History · memory · skills"]
    S["Scheduler"]
    P["Plugins (MCP)"]
  end
  C <--> W
  W --> R
  L --> R
  S --> R
  R --> G --> A
  R --> T
  T --> B
  T --> P
  R --> M
  R -->|"OpenAI-compatible"| LLM(["your model"])
```

Every tool call goes through one gate, the bot's own and its background workers' alike. It sums up the
action, asks the policy, may ask the model for a second opinion, writes the record, and only then acts.

Two things shape the runtime for a local model. The front of the prompt does not change between steps, so
the server reuses what it has read: at 9k tokens that is the difference between 25 ms and 3.4 s a step.
And a small model gets a short prompt, a dozen core tools, and `FindTool` and `UseTool` for the rest; a
tool reached that way meets the same gate under its own name.

```
electron/   window, IPC, the bots' browsers, local models, phone, teaching, webhooks
host/       the runtime: turns, tools, policy, history, memory, scheduler, plugins, provider
src/        the window: React
native/     halo-box, the Rust helper that runs a command in the bot's own AppContainer
skills/     the skills every bot comes with
linux/      the recipe of the bots' Linux machine
evals/      the live jobs
docs/       where the project stands, and the record of the work on it
```

Everything is files under `%APPDATA%\Halo Bot`: settings, routines, the activity log, and a folder per
bot with its chat, memory, skills and box. Keys and sign-ins are sealed with the Windows keychain.

## Checks

| Command | What it checks |
|---|---|
| `npm test` | 356 tests on Node's own runner: the gate, the box against the real kernel, turns against a scripted model, plugins and Telegram against stand-in servers |
| `npm run verify` | the whole loop against a scripted model, the floor with every switch turned the wrong way, one real job over both tool protocols |
| `npm run verify:browser` | the real browser against pages built to be awkward |
| `npm run verify:package` | the packaged app: what is in it, whose licences go with it, and that a copy with one changed word does not start |
| `npm run verify:install -- <older Setup.exe> <newer Setup.exe>` | the installer on this computer: install an older version, make a bot, install the newer one over it, find the bot, uninstall |
| `node scripts/job.mts` | real jobs against a live model |

A scripted model, because asking a real one to wipe a disk tests whether that model is willing. What has
to hold is Halo when the model is not well behaved.

## Not done yet

- **No release.** Nothing is published or signed, and nobody but the author has run it. The installer has been
  installed, updated over 0.2.0 and uninstalled on the author's PC; not on a clean Windows.
- **Not tried for real:** Telegram against Telegram itself, a full sign-in to a hosted connector, n8n and
  AG-UI against a live server. They are tested against stand-ins.
- **One model, one machine.** The numbers above are Gemma 4 26B-A4B on one PC, a few runs each.
- **Injection is measured on four traps.** The gate and the box are what hold when one works.
- **Always on means while the PC is on.**
- **No voice and no payments,** on purpose for now. [docs/ROADMAP.md](docs/ROADMAP.md) says why, and how
  this compares with the products it is measured against.

## Where it comes from

Halo Bot is built by studying products that got something right and porting the *decision*, with the
reason written beside the code. Its shape, named bots with a computer, a schedule and an approval gate,
follows xAI's Grok Bot, which moved its runtime to its own servers; this one stayed local.

The approval floor, the decide-record-act order, the browser snapshot, taking the wheel, the retry policy
and the limits on routines are ports of decisions, and in a few places of logic, from two MIT-licensed
projects: [OpenBot](https://github.com/CopilotKit/OpenBot) by CopilotKit and
[Hermes Agent](https://github.com/NousResearch/hermes-agent) by Nous Research. Both are named where they
are used; the full attribution is in [NOTICE](NOTICE).

[CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · MIT, see [LICENSE](LICENSE)
