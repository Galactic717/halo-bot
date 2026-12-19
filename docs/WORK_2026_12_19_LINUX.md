# 19 December 2026: stage 4, a Linux machine for the bots

What was asked: a whole computer of its own for a bot, so that it can work in Python and with the programs Linux has,
without any of that reaching the user's. What there is now is a machine without a screen: files in, files out. A
desktop in it that a bot looks at and clicks is not built.

## What it is

A container of WSL's own, `wslc.exe`, which is part of WSL since 2.9.3. It needs no Docker Desktop, and the user's Ubuntu is
neither used nor started. The recipe is `linux/Dockerfile`: Debian 13 held to its hash, Python 3.13 with the libraries for
documents, Node, LibreOffice, pandoc, OCR in Ukrainian and English, ffmpeg, Chromium. 2.44 GB, built in 2 min 19 s here.

Every command gets a fresh machine from that image, and the machine is gone when the command ends. So there
is nothing to restore after a bot has broken something, and nothing it did for one job is there for the next. Starting one takes
0.23 to 0.27 s. The bot's box is there as `/box`, and what is written there stays.

The tool is `Linux`, beside `Shell`. A bot has it, and hears of it, only where the machine has been set up, which is a button in
Settings and never a bot's to press.

## What holds it

Tried on the real machine, and held by `host/linux.test.ts` wherever there is one:

| | |
|---|---|
| What it sees of this computer | the bot's box. One mount, no drive C:, no Windows programs |
| Network | none, also for a bot whose box has one |
| Rights | an ordinary user, no capabilities |
| Limits | 4 GB, 4 processors, 2,048 processes |
| A command that does not end | is killed together with the machine, 0.1 s |
| A link made there to something outside the box | leads nowhere there; Windows refuses to open it; Halo lists it as a link and neither reads nor writes through it |
| Names Windows does not have, such as `CON` and `tail.` | are listed, and go when the bot is deleted |

No network for anybody is a decision. A container with one may reach what listens on this computer, which the box's
AppContainer cannot, and that has not been looked into. What a bot needs from the web it gets with WebFetch, or with Shell where
its box has a network.

The rules for `Shell` hold here too. They read bash as they read PowerShell: ordinary work is not asked about, emptying the box
is, and `rm -rf /` is refused. Clearing `/tmp` is asked about and need not be.

