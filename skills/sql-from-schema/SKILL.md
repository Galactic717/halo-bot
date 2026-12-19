---
name: sql-from-schema
description: Use this to write an SQL query or a report from a database. Where queries usually go wrong and how to check one before handing it over. SQL-запит, база даних, звіт з таблиць.
license: MIT
---

# A query that gives the right rows

## First read the schema

Open the file with the tables before you write a line. Use only the tables and columns that are in it, spelled as
they are there. A column you expect, like `is_paid` or `client_name`, is often not there, and the fact sits in another
table. Read the comments too: they say what a status means. No schema anywhere: ask for it, or say what you assumed.

## Where it goes wrong

- **"Those who have none"** start from the table of all of them. An inner join loses everybody without a match: use
  `LEFT JOIN`, or `NOT EXISTS (SELECT 1 ...)`.
- **A condition on the table you `LEFT JOIN`** goes in `ON`. In `WHERE` it throws out the rows that have no match.
- **"Not once in 2026"** is about all the rows of one client together: `NOT EXISTS` with the year inside it. A filter on
  the year only hides those rows and leaves the client in.
- **Joining a table that has several rows for one** repeats the one, and sums and counts come out too big. Add up in a
  subquery first, or `COUNT(DISTINCT ...)`.
- **A sum over nothing** is NULL, not 0: `COALESCE(SUM(x), 0)`.
- **NULLs first or last** differ between databases. `ORDER BY (d IS NULL) DESC, d, name` puts them first in SQLite,
  MySQL and PostgreSQL alike. Every "then by" the user names goes in there.
- **Dates kept as text** like 2026-03-01 compare as they are: `d >= '2026-01-01' AND d < '2027-01-01'`.

## Before you hand it over

Walk three clients through it by hand: one with nothing at all, one who is only in the other year, one with two rows.
Are the columns the ones asked for, in that order? A file for a query holds the query and nothing else.
