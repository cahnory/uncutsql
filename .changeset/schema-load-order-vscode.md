---
"uncutsql-vscode": patch
---

A schema directory is analysed in dependency order, as the CLI loads it: a file that declares a table, type or schema is read before the files that need it. Two files that need each other are reported as a cycle, and the status keeps the last result.
