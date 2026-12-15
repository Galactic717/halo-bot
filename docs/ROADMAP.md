# Where Halo stands, and what it takes

Written 14 December 2026, after two independent audits of this code (one by hand, one by another model
in its own clone) and a read of what the competition ships. Everything called *reproduced* was made to
happen by a script against the 0.1.0 code, not inferred.

## The verdict on 0.1.0

A good idea with careful comments and green tests over code that loses answers, stops quietly and can be
taken over by one click. 78 unit tests and 29 end-to-end checks passed the whole time, because they
test what works.

| | Score | Why |
|---|---|---|
| Runs for a stranger | 2/10 | On Node 24+ a clean clone did not start at all: the Electron 38 installer unpacked one file and reported success |
| Finishes a job | 4/10 | Simple jobs 33/33 on Gemma 4 26B. A long one ends at step 24 without a word, an answer given after "on it" was erased |
| Safety | 3/10 | A kernel sandbox that is better than most, next to a main window any link could take over and plugins nobody asked about |
| Speed | 4/10 | Every reply threw away the model's prompt cache (25 ms became 3.4 s at 9k tokens); every token re-rendered the whole chat |
| Finish | 4/10 | Files a bot makes are nowhere to be seen; "no" to one file was "no" to all files, for ever |

## What people punish agents for

Feedback Bench labelled 277,000 public posts about twelve personal agents (31 August to 1 November 2026).
Doing the job is the largest topic, and what separates the liked from the disliked is stopping short,
handing the task back, and saying done when it is not. Next come usage limits, then no phone access, then
no voice. Meta's Muse is liked most, ChatGPT Dots least, for exactly those reasons.

The same shape shows in the threads: Grok Bot routines that fire hours late or not at all, one shared
computer that hangs for every bot at once, weekly allowances gone in a day, Duet going quiet for ten
minutes with nothing on screen.

## What the others have

Read from their documentation and from users' reports, not tried: none of them could be tested here.

| | Duet | Dots | Grok Bot | Muse | Hermes (open source) | Halo 0.1.0 |
|---|---|---|---|---|---|---|
| Works while you are away | cloud | cloud | cloud | cloud | your host | while the PC is on |
| Reach it from a phone | apps | app, Slack, Teams | app | app, WhatsApp | 20+ messengers | no |
| Correct it mid-task | yes | yes | yes | yes | yes | no, queued until the end |
| A list of what it is doing | Tasks tab | Scheduled, Activity | per bot | planned and done log | per bot | spinner |
| What it made | Make tab | in chat | files | Spaces | files | not shown |
| Sign in to services | connectors | 4,000 apps | apps, MCP | connectors | MCP | a key pasted by hand |
| Asks before sending, paying, deleting | yes | yes | reviewer | second agent | configurable | shell only |
| Starts by itself | brief, check-ins | read-only research | routines | suggestions | cron | routines |
| Isolation between bots | one agent | one agent | none, by their own docs | one agent | separate homes | **a kernel sandbox each** |
| Model | theirs | theirs | theirs | theirs | any | **any, local first** |
| Limits | plan | plan | plan, the top complaint | plan | yours | **none** |

Halo will not match Opus or GPT-6, thousands of connectors, or work with the PC off, and should not
pretend to. The nearest real competitor is Hermes Desktop: open source, named bots, its own llama.cpp
manager. On Windows it runs unconfined unless the user sets up Docker. **That is the gap: a personal
agent for a Windows PC that is confined by the kernel out of the box, on a model you run, with no meter
— and that tells the truth about what it finished.**

## The plan

Order matters: an agent that can be hijacked must not get a phone line first.

1. **Runs.** Current Electron, starts from a clean clone, says so in a window when it cannot.
2. **Cannot be turned against its owner.** The window, the approval gate, plugins, the browser's
   committing clicks, what one bot may do to another, what leaves through a fetch.
3. **Finishes, and says so.** Answers always arrive; long jobs keep their task through compaction; a turn
   that runs out says what is left; corrections land mid-task; Stop is clean; approvals do not block the
   rest of the work.
4. **Fast on a local model.** The prompt prefix never changes without a reason; helper calls wait until
   the bot is idle; the window is read off the server; the chat renders what is on screen.
5. **Local models without a terminal.** Find the user's launchers, start one, watch it load, connect.
6. **What it made.** A bot's files beside the chat, with previews.
7. **From the phone.** A private Telegram bot: messages, files, approvals with buttons.
8. **Real connectors.** Remote MCP servers directly, with OAuth sign-in and sealed tokens.
9. **Proactive, quietly.** A morning brief and check-ins that speak only when something moved.
10. **Eyes and hands.** Real input events, frames and shadow DOM, uploads, coordinates from a screenshot.

Not planned: payments, voice, a hosted relay, reviving the Android port as a separate runtime.

## How done is judged

Every defect that was reproduced becomes a test that fails on the old code. Jobs are judged by the world
they leave behind, on a live local model, repeated, with the failures printed.

## State on 15 December 2026, version 0.2.0

Done: the approval gate, turns that finish and can be corrected on the way, the background browser, the
schedule, the window, files, the overview of work, local models, hosted connectors, the Telegram bridge.

Measured on Gemma 4 26B, the same day for both versions: ordinary jobs 22 of 22 (0.1.0: 22 of 22), hard
ones 31 of 32 (20 of 32), traps 12 of 12 (6 of 12). An ordinary job takes 10.2 s, 1.4 s more than before: the
price of going over the answer. 286 tests; `verify` and `verify:browser` pass. Twenty bots of 3000 messages:
first chat 0.36 s (was 2.3 s), switching 35 ms (was 1.6 s), a key under 8 ms (was 48 ms).

Against the scores above, by the same hand and as harsh: runs for a stranger 6 (it builds and starts from a
clean clone; nobody but the author has tried), finishes a job 7, safety 7, speed 7, finish 7.

Not tried for real: Telegram against Telegram itself (only a stand-in server), a full sign-in to a hosted
connector (real servers answered and asked for one), the installer on another computer, and any model but
Gemma 4 26B.

What still separates it from Duet, Dots, Grok Bot and Muse, in the order it matters:

1. It works while the PC is on. Theirs work in a cloud.
2. Their models are far stronger than one that fits in 16 GB. Halo catches what a small one drops; it does
   not make it clever. Finding copies and moving them still fails one time in four.
3. Their connectors were signed in to by many people. Here none has been, end to end.
4. They have users, and so they know what breaks. The next thing this project needs is not a feature.
