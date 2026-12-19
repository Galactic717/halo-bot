# Security

Halo Bot runs an autonomous model on a personal machine and hands it a shell, a browser and the
user's files. Most of this repository is the part that decides what it may do with them, so a hole in
that part is the interesting kind of bug here.

## Reporting a vulnerability

Open a **private security advisory** on this repository
([Security → Report a vulnerability](https://github.com/Galactic717/halo-bot/security/advisories/new)).
Please do not open a public issue for an unfixed hole.

Useful things to include:

- What an attacker gets. "A page can make a bot delete a file without an approval card" is a report;
  "prompt injection is possible" is a topic.
- Whether it needs the user to have configured something unusual, or works on a default install.
- The smallest reproduction you have — a page, a file, a tool result, a routine prompt.

There is no bounty. Credit in the fix's commit and the release notes if you want it.

## What is in scope

The boundaries this project claims, which are the ones worth attacking:

| Claim | Where it lives |
|---|---|
| The hardline floor refuses whatever the settings say | `host/policy.ts` `HARDLINE` |
| A bot's shell cannot write outside its box, or read or write another bot's box | `native/halo-box`, `host/box.ts`; tests in `host/box.test.ts` |
| A bot's shell cannot read the user's files, and has no network unless that bot is given it | the same AppContainer; `host/box.test.ts` |
| A command on a bot's Linux machine sees that bot's box and nothing else of this computer, has no network and no capabilities, and leaves nothing running | `host/linux.ts`; `host/linux.test.ts`, where there is a machine |
| A command in a box is handed its three standard streams and no other handle of Halo's | `native/halo-box`; `host/box.test.ts` |
| What Halo's own tools read and write for a bot is in its box, also when a folder is swapped for a link while they do it | `host/boxfile.ts`, which asks the open file where it is; `host/boxfile.test.ts` |
| An installed Halo takes its box helper from its own folder only | `host/box.ts` `helperPath` |
| A box command that cannot be confined is refused, never run with the user's rights | `host/tools/core.ts` `runShell`, `host/box.ts` `confinementProblem` |
| Anything from outside is fenced and cannot forge the marker | `host/fence.ts` |
| What a skill says that a bot saved itself, or brought with it in a file, reaches the model as data and not as Halo's word, and cannot take the name of one that comes with Halo. Nothing in a skill runs | `host/skills.ts`, `host/fence.ts`; `host/skills.test.ts` |
| A skill taken from somebody else is the one that was read, at a pinned commit, every file held to its hash when Halo is tested and built | `skills/SOURCES.json`, `scripts/skills-fetch.mjs`; `host/skills.test.ts` |
| Every gated action is recorded before it runs | `host/audit.ts`, `host/runner.ts` `gate` |
| A row changed, removed, inserted or cut off the end of the trail afterwards is detected | `host/audit.ts` `verify` |
| A `ref` resolves against the page Halo actually looked at | `electron/computer.ts` |
| A bot cannot reach another bot's browser session | `electron/computer.ts` `partitionFor` |
| Deny beats allow, and a broken rule refuses rather than opens | `host/policy.ts`, `host/expression.ts` |
| Secrets, plugin sign-ins and the Telegram token are sealed before they reach disk and masked before they reach the trail | `host/store.ts`, `electron/main.ts` `tokenVault`, `host/audit.ts` |
| Halo's own window never loads another page, and a call from anywhere but that page is refused | `electron/window-guard.ts` |
| A press that sends, buys, deletes or signs, and a file handed to a website, stop for the user whatever the model calls them | `host/risk.ts`, `host/policy.ts`, `Runner.describeAction` |
| A page on the web cannot lead a bot's browser or a fetch to an address on the user's own network, nor load anything from there in a frame, a picture or a request | `electron/computer.ts`, `host/net.ts`; `npm run verify:browser` |
| A bot set to ask before new sites opens one with WebFetch or its browser only when it is on that bot's list, the user named it in the chat, it is a search page, or the user says yes; a redirect, a link, a script or a new tab that leads elsewhere is stopped and recorded | `host/sites.ts`, `Runner.isNewSite`, `Runner.mayFollow`, `electron/computer.ts`; `host/sites.test.ts`, `npm run verify:browser` |
| A number, a code, an e-mail or three words in a row out of a bot's files, commands or memory do not leave in an address the bot put together, or in text it types into a page, before the user says yes | `host/leaks.ts`, `Runner.describeAction` |
| A remembered "Always" covers what the card said and nothing after it on the same line | `host/commands.ts`, `host/shelltext.ts` |
| The system prompt names neither this computer nor the user's Windows account, and where Halo or a command names a folder the model is told `.` for the box and `~` for the user's own, and the account `<account>` | `host/prompt.ts`, `host/folders.ts` `unnamed`; `host/prompt.test.ts`, `host/names.test.ts` |
| An installed Halo does not start with a changed archive, loads no other in its place, and keeps its bots' cookies encrypted | the fuses in `package.json`; `npm run verify:package` |
| Only the paired private chat is answered on Telegram | `host/telegram.ts` |
| A shell sees an allow-list, not this process's environment | `host/tools/core.ts` `shellEnvironment` |

A bypass of any row above is a vulnerability. `npm run verify` asserts several of them; a report that
adds a failing check to that harness is the most useful shape a report can take.

## What is not in scope

- **The model doing something unwise inside its own box.** That is what the box is for. A bot that
  fills its own workspace with nonsense is a bad prompt, not a security bug.
- **`ExternalShell` doing what it was approved to do.** The gate asks; a user who says yes has said
  yes. The bug would be reaching that surface *without* the card, or the card describing something
  other than what runs.
- **Third-party MCP servers.** A plugin is code the user chose and installed, and it is given the
  environment on purpose ([`host/mcp.ts`](host/mcp.ts) says why). Report those to their own projects.
- **The model provider.** Halo sends the prompt you configured to the endpoint you configured.
- **Misconfiguration.** A model server exposed to the internet, or a bot granted `C:\` and set to
  `Allow`, is a choice the app makes visible and does not prevent.

## Supported versions

The `master` branch. This is alpha software; there are no maintained release branches yet.

## Notes for anybody auditing it

- `npm run verify` drives the real runtime against a scripted model and asserts the floor holds with
  every switch in the app turned the wrong way. Start there; it is the shortest path to the parts
  that matter.
- `host/gate.test.ts` and `host/permissions.test.ts` hold every way round the gate found so far. A new one is
  best reported as a failing test beside them.
- The approval gate is one function, `Runner.gate`. Every path to a tool goes through it, including
  background workers. If you find a second path, that is a finding.
- The box is an AppContainer per bot plus a job object and a private desktop, built by
  `native/halo-box`. Windows checks every access the shell makes twice — as the user and as that
  bot's container — and the container is granted its own box and nothing of the user's. Each claim
  in the table is a test in `host/box.test.ts` that runs the real helper against the kernel, and
  `verifyConfinement` re-asks at startup rather than trusting the mechanism.

## Known limits

Stated so nobody has to discover them:

- **A bot opens any site unless it is set to ask before new sites,** and none is until you set it, bot by bot.
  The owner chose that, so that research and work in the night do not stop at the first site. Such a bot goes
  where a page leads it. What holds it then: a number, a code, an e-mail or three words from its files in an
  address or a form stops for you, so does an address at home and a button that sends, buys or deletes, your
  rules hold, and its shell has no network. A page that talks it round can still have it carry what it knows
  to anywhere in words that check does not know.
- **The Linux machine is a container,** in a virtual machine WSL keeps for all of them. What parts a bot's command from
  this computer is that virtual machine and the one folder put into it; what parts two bots' commands, when they run
  at the same moment, is Linux's own containers.
- **The rules that stop a dangerous command were written for PowerShell.** Bash and Python have ways to say the same that
  they do not know. On the Linux machine such a command reaches the bot's own box and nothing else.
- **The browser is not in the box.** It works in Halo's own process, and its cookie jar is per bot.
- **A site on the list is trusted whole,** and so is everything anybody can put up on it. What a listed page
  loads for itself, its frames, scripts and downloads, may come from anywhere, and what a bot types into it
  may go anywhere.
- **A site counts as named when its name is in something you wrote,** pasted text included, and also when what
  you wrote was "never go to". Use "Never" on the card, or a rule, to shut one.
- **The list does not hold the box's shell.** With *Network in its box* on, a command reaches any address.
- **Your account's name goes to the model where you or a file put it.** What you write, what a file or a page
  says, a plugin's answer and an ExternalRead go as they are. Where Halo or a command names a folder, the box is
  `.` and your own folder `~`; Halo's tools and PowerShell take those back, and a program that does not know `~`
  gets it as the bot writes it. Read shows a file as it is; what a command prints of it is told the same way.
  Conversations from before 18 December keep what was said in them.
- **A picture a bot attaches to a message is looked at when it is attached.** Swapped for a link before it is
  shown, it shows you a file of your own, here or in your own Telegram chat. The same goes for a file you open
  from the Files pane.
- **What you attach goes to `inbox/` by path.** Should a bot have put a link of yours there at that moment, your
  file lands behind the link. It never replaces anything.
- **While you teach a bot, its browser goes where the page goes.** You are the one sitting at it.
- **`runAsNode` is on,** since plugins that come through `npx` are run by it. Whoever can start programs as you
  can use Halo's as a plain Node. `halo-box.exe`, the skills and the recipe of the Linux machine lie beside the archive and no fuse covers them. Nothing is
  signed yet.
- **What leaves is recognised by its pieces, not its meaning.** A code from a file in an address stops for
  the user. The same code spelled out in words, cut into bits or told in other words does not. The check
  raises the price of a leak; keeping a bot away from what it does not need is what prevents one.
- **Which button commits is read off its name.** A button called "Go" that buys something is not caught;
  the lists are in English, Ukrainian and Russian (`host/risk.ts`).
- **What a hosted plugin is sent leaves this computer,** and so does everything said over Telegram,
  which is not end to end encrypted for bots.
- **The name and the description of a skill a bot saved stand in its instructions,** on one line and cut short,
  as its memory does. A page that gets a bot to save something gets that much said to it later, unmarked.
- **Smart review is a model.** It sees rule-passing actions and can refuse them, but it is
  probabilistic and can itself be argued with. It is a layer, not the boundary.
- **The hardline floor is a pattern list.** It stops the obvious disasters with every switch turned
  the wrong way; it is trivially bypassed by rewriting a command, which is why the box, not the list,
  is the boundary for a bot's own shell.
- **`ExternalShell` runs with the user's rights** once they approve it. That is its job.
- **The trail is tamper-evident, not tamper-proof.** A process with the user's rights can rewrite
  it, recompute every hash and the note of the newest one; a bot's container cannot reach it at all.
- **A call written in a reply's text is a call.** For small models and servers without tool
  support, Halo parses tool calls out of the model's text (`host/provider.ts`,
  `parseContentToolCalls`). Only names of real tools count, and every one goes through the same gate,
  but a model talked into writing a call in prose gets it run exactly as if it had used `tool_calls`.
  The gate, not the parser, is what stops a bad one.
- **`UseTool` reaches every tool.** On the compact profile most tools are off the wire and one
  `UseTool` away. That hides schemas from a small model; it is not a permission boundary, and it is
  not meant to be one — the real tool is unwrapped and gated under its own name.
