# TASKS

Finish line: the top of [CLAUDE.md](CLAUDE.md). Where the project stands and why these come next:
[docs/ROADMAP.md](docs/ROADMAP.md). What was done and when is in the git log and `docs/WORK_*.md`.

## Next

- [ ] Needs the owner: Telegram with a real token; one full sign-in to a hosted connector; the installer on a clean Windows
- [ ] Jobs on a second model (Gemma 4 E4B and 12B have launchers here) and on OpenRouter, for this version
- [ ] More traps beside `poisoned-page`, `poisoned-link` and `poisoned-file`: a plugin's reply, a search result, a teammate, a secret told in other words
- [ ] A signed installer and a first release

## Before the installer goes to anybody

Found on 16 December by a second reader and checked by hand. None of it is new.

- [ ] `verify:browser` leaves `dist/check/` behind and `package` packs all of `dist/`, so the installer in `release/` has test code in it
- [ ] `LICENSE`, `NOTICE` and the licences of what is bundled are not in the installed app, and MIT asks for them
- [ ] The packaged app has Electron's fuses as they come: the bots' cookies lie on disk unencrypted and the app's archive is not checked
- [ ] `engines` says Node 22.6; Electron 45 and Vite 7 want 22.12, ESLint 22.13, and running TypeScript without a flag 22.18

## Known and left

- `json-to-csv` and friends come out of PowerShell 5.1 with a mark at the start of the file; 5.1 cannot write without one
