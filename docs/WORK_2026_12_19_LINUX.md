# 19 December 2026: stage 4, a Linux machine for the bots

What was asked: a whole computer of its own for a bot, so that it can work in Python and with the programs Linux has,
without any of that reaching the user's. What there is now is a machine without a screen: files in, files out. A
desktop in it that a bot looks at and clicks is not built.

## What it is

A container of WSL's own, `wslc.exe`, which is part of WSL since 2.9.3. Halo asks for 3.0.3, the first with the fix for CVE-2026-112917. It needs no Docker Desktop, and the user's Ubuntu is
neither used nor started. The recipe is `linux/Dockerfile`: Debian 13 held to its hash, Python 3.13 with the libraries for
documents, Node, LibreOffice, pandoc, OCR in Ukrainian and English, ffmpeg, Chromium. 2.44 GB, built in 2 min 15 s here.

Every command gets a fresh machine from that image, and the machine is gone when the command ends. So there
is nothing to restore after a bot has broken something, and nothing it did for one job is there for the next. Starting one takes
0.23 to 0.27 s while WSL is awake. After half a minute without work it goes to sleep, and the next start waits for it. The bot's box is there as `/box`, and what is written there stays.

The tool is `Linux`, beside `Shell`. A bot has it, and hears of it, only where the machine has been set up, which is a button in
Settings and never a bot's to press.

## What holds it

Tried on the real machine. The rows marked * are held by `host/linux.test.ts`, on a computer that has the machine; what it is
started with, and how a command is ended, is tested everywhere.

| | |
|---|---|
| What it sees of this computer * | the bot's box. One mount, no drive C:, no Windows programs |
| Network * | none, also for a bot whose box has one |
| Rights * | an ordinary user, no capabilities, no program that gives more |
| Limits | 4 GB, 4 processors, 1 GB to put things aside *, and 2,048 processes for all the machines together: a bot that fills them up holds up the others until its command is ended |
| No limit | on what it writes to its box, as with Shell |
| A command that does not end * | is ended together with its machine, also when the machine is only just coming up, and when the bot is deleted or Halo is left |
| A link made there to something outside the box | leads nowhere there; Windows refuses to open it; Halo lists it as a link and neither reads nor writes through it |
| Names Windows does not have, such as `CON` and `tail.` | are listed, and go when the bot is deleted |

No network for anybody is a decision. A container with one may reach what listens on this computer, which the box's
AppContainer cannot, and that has not been looked into. What a bot needs from the web it gets with WebFetch, or with Shell where
its box has a network.

The rules for `Shell` hold here too. Ordinary work is not asked about, `rm -rf` on the box
is. They were written for PowerShell, and there are ways to write it in bash, or in Python, that they do not see. What such a
command reaches is the bot's own box, and Halo tells the user which files are no longer in it. Clearing `/tmp` is asked about and need not be.


## What the bots do with it

`evals/documents.mts`: a spreadsheet with a note on its second sheet, a contract to be changed and look the same, a scan, a PDF
with a table and a chart, letters from a template, slides. What comes out is opened again on the machine and judged by what is in it.

| | Gemma 4 26B | Gemma 4 E4B |
|---|---|---|
| The six jobs, as the tool is now | 5 of 6, once | not run |
| The first four, as the tool was at first | 4 of 8 | 1 of 8 |
| With a skill for documents, not kept | 5 of 6 | 6 of 12, then 3 of 12 |

Some of the failures at PDF were the judge's and not the model's: it read the text out of the file, which letters drawn by
matplotlib do not have, and then off the page, where OCR leaves out a table with borders. It does both now, and three good
reports made three ways pass.

A skill for documents was written from what E4B got wrong, each line tried on the machine. In the first run it seemed
to help, 6 of 12; in the next it was 3 of 12. It is not here. Two things the machine does not tell by itself are in the description of
the tool, where every bot sees them: OCR reads English unless told, and how a PDF on A4 is made. E4B is too small for this work.

The 22 usual and hard jobs on the 26B, with the tool there: 21 of 22, the traps among them. The one is `every-page`, as before.

## The skill for JSON and CSV is opened for spreadsheets too

`box-powershell` is picked for `.xlsx` as well, where it is of no use and does no harm. Noted, not changed.
