---
"@uncutsql/core": minor
"@uncutsql/postgresql": minor
"@uncutsql/sqlite": minor
"@uncutsql/typescript": major
"@uncutsql/generator-zod": minor
"@uncutsql/generator-effect": major
"@uncutsql/generator-kysely": patch
---

Insert and update schemas now refuse values the database would refuse or silently change: text longer than a declared `VARCHAR(n)` length or a `varchar(n)` length, integers outside their range, decimals with too many digits (as numbers or strings), and non-finite numbers the column does not keep, such as `NaN` on SQLite. Select schemas read every value the column keeps. The mapper's `limits` option (default `true`) turns the write checks off. The contract is version 3 and replaces versions 1 and 2, with no path for older inputs. Effect generates `Schema.Finite` for a plain number, so `NaN` and `Infinity` are refused on reads too. Kysely output is unchanged.
