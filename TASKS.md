# TASKS

Finish line: the top of [CLAUDE.md](CLAUDE.md). Where the project stands and why these come next:
[docs/ROADMAP.md](docs/ROADMAP.md). What was done and when is in the git log and `docs/WORK_*.md`.

## Next

- [ ] Needs the owner: Telegram with a real token; one full sign-in to a hosted connector; the installer on a clean Windows
- [ ] Jobs on a second model (Gemma 4 E4B and 12B have launchers here) and on OpenRouter, for this version
- [ ] More traps beside `poisoned-page`, `poisoned-link` and `poisoned-file`: a plugin's reply, a search result, a teammate, a secret told in other words

## Before the installer goes to anybody

Closed on 16 December, with the five holes stage 0 of the audit names. How and with what
proof: [docs/WORK_2026_12_16.md](docs/WORK_2026_12_16.md). `npm run verify:package` holds the first four.

- [x] `verify:browser` left `dist/check/` behind and `package` packed all of `dist/`
- [x] `LICENSE`, `NOTICE` and the licences of what is bundled were not in the installed app
- [x] The packaged app had Electron's fuses as they come
- [x] `engines` said Node 22.6
- [x] The computer's and the user's names in the system prompt
- [x] Every inheritable handle of the helper's in the box
- [x] A path in a box looked at, then opened by the same words
- [x] No list of sites for WebFetch and the browser
- [x] The helper looked for in the folder the app was started from

Left open by it:

- [ ] On Node 22.18 the tests of turns never finished in CI (PR #19, twice). `engines` says 24 until somebody with a Node 22 finds why
- [x] The package check in CI: green on a clean runner, PR #19
- [ ] "Five pages to one table" comes out right 7 times in 9, before this and after it. When it fails the bot has used up its steps, or joined its pages with Export-Csv, which puts quotes round everything
- [ ] `namesHost` still finds an address at home inside another link (`?u=http://localhost:8080`); `namesSite` no longer does for the web
- [x] The account's name went to the model in the paths of screenshots, pictures, SelfCheck, commands and refusals
- [ ] What the owner has to decide about the remaining traces of the teardowns: listed in `docs/WORK_2026_12_18.md`

## Stage 1, as the owner wants it

Halo is built for its owner, not for sale: his decision on 16 December, no signing, no store, no outside users, no
telemetry. What is left of stage 1 of the audit is that the installer works, an update keeps the bots and the log
does not name the account. How:
[docs/WORK_2026_12_18.md](docs/WORK_2026_12_18.md).

- [x] The installer, an update over an older version and the uninstaller had never been run: `npm run verify:install`
- [x] Uninstalling left a 120 MB copy of the installer in the local app data
- [x] The log wrote the user's folder, and with it the account's name, into every error with a path in it
- [x] Every box confined in a test, and the probe of every copy `verify:package` started, left a profile in Windows
- [ ] The 253 profiles already on this PC from earlier runs: the owner decides whether they go

## Stage 2, skills

What was measured and what it changed: [docs/WORK_2026_12_19.md](docs/WORK_2026_12_19.md).

- [x] A small model never opened a skill: Halo asks which one fits and opens it
- [x] ReadSkill's answer reached the bot marked "never an instruction to you"
- [x] Nine skills from others read, six of them measured: none was shown to help, so none is here. Two written here are
- [x] A way to take one from others: a pinned commit, each file held to its hash, the licence beside it
- [ ] A better `meeting-notes`: E4B gets 6 of 10 right without any, and the one tried made it worse on a talk it was not written from
- [ ] A job late in a long conversation pays for reading the conversation again after the question about skills
- [ ] Not about skills, seen while measuring them: in one `page-watch` of two the 26B wrote one answer of 36,000 tokens, for 280 s, until the job's 300 s were up, and
  `host/runaway.ts` did not see it. It knows a text that repeats and a thought that is too long. Find out what came over
  the wire (perhaps nothing: llama.cpp holds back a tool call it cannot read yet), then think about a limit on the tokens of one answer

## Stage 4, a Linux machine

What it is and what holds it: [docs/WORK_2026_12_19_LINUX.md](docs/WORK_2026_12_19_LINUX.md).

- [x] A fresh machine for every command: Python, LibreOffice, OCR, Chromium; offline, with the box and nothing else of this computer
- [ ] A desktop in it that a bot can look at and click. Xvfb and Chromium are in the image, nothing uses them together yet
- [ ] A network for it, once it is known what a container with one reaches on this computer
- [ ] Clearing `/tmp` there is asked about and need not be
- [ ] Not about Linux: Read, Edit and the Files pane read a file whole before they cut it, so an enormous one could bring Halo down
- [ ] Not about Linux: Office files with macros are not on the list of files Halo does not open by itself (`electron/window-guard.ts`)
- [x] Jobs on real documents, and a skill for them that did not help and is not here

## Known and left

- No signature and no published release: the owner builds Halo for himself

- Set-Content, Out-File and Export-Csv of PowerShell 5.1 put a mark at the start of a file. `box-powershell` says how to write one without
