---
name: box-powershell
description: Use this for a job on the data in JSON or CSV files - convert, sort, add up, count, join, change a value. How to do it with PowerShell in the box without the usual mistakes. Файли JSON і CSV, таблиці, порахувати, перетворити.
license: MIT
---

# PowerShell in your box

## First look at the data, then write the command

Print a little of every file the job names, and use the field names you see there. Never guess one: a field that is
not there is empty and not an error, so a loop adds it up to 0 and nothing complains.

- JSON: `(Get-Content o.json -Raw | ConvertFrom-Json)[0] | ConvertTo-Json -Depth 10`
- CSV, a log, any text: `Get-Content a.csv -TotalCount 5`

When you have written a file, read it. Empty, or all zeros, means a wrong field name: look at the data again.

## What is easy to get wrong

Each line here was tried in a real box. Shell is Windows PowerShell 5.1 with .NET Framework, nothing else.

- **No Python, no Node** unless your instructions say that the box has them. Do it in PowerShell.
- **No network** unless the user gave you some. `Invoke-WebRequest` fails; use WebFetch or Browser for the web.
- **`$PWD` is `Box:\`, which .NET does not understand.** `[IO.File]::ReadAllText("$PWD\a.txt")` fails with
  "The given path's format is not supported". Use `$PWD.ProviderPath`, or `(Convert-Path a.txt)` for a file
  that exists. PowerShell's own commands (`Get-Content a.txt`) take relative paths as they are.
- **A JSON array goes down the pipe as one thing.** `Get-Content o.json -Raw | ConvertFrom-Json | ForEach-Object`
  runs once, for the whole array. Put brackets round it: `(Get-Content o.json -Raw | ConvertFrom-Json) | ForEach-Object`.
- **`ConvertTo-Json` stops at depth 2.** What is deeper comes out as text: "@{vip=100}" or "System.Collections.Hashtable".
  Always write `ConvertTo-Json -Depth 10`.
- **`Export-Csv` puts every field in quotes**: `"id","total"`. When the user wants a plain CSV, build the lines:
  `$lines = @('id,total') + ($rows | ForEach-Object { "$($_.id),$($_.total)" })`. Quote a field yourself only
  when it has a comma, a quote or a line break in it.
- **`Set-Content` and `Out-File` write UTF-8 with a mark at the start** (bytes EF BB BF), and there is no
  `-Encoding UTF8NoBOM` here. For a file that must not have it, a CSV or JSON another program reads:
  `[IO.File]::WriteAllLines((Join-Path $PWD.ProviderPath 'out.csv'), [string[]]$lines, (New-Object Text.UTF8Encoding $false))`.
  For one string, such as JSON, the same with `WriteAllText`; given a list of lines, that one puts them all on one line.
  Your Write tool writes JSON and CSV without the mark.
- **What comes out of a CSV is text.** `Sort-Object amount -Descending` puts 9.5 before 100, and `$a.amount + $b.amount` makes
  `9.5100`. Write `Sort-Object { [double]$_.amount } -Descending` and `[double]$a.amount + [double]$b.amount`.
- **Numbers have a dot** (`9.5`), whatever the user's language. Two decimals: `'{0:F2}' -f [double]$x`. Not `{0:N}`, which
  writes `1,234.50`. Add a column with `(... | Measure-Object total -Sum).Sum`.
- Ukrainian and other letters are fine in a command and in files.
