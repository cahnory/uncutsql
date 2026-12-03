---
"@uncutsql/cli": patch
"uncutsql-vscode": minor
---

PostgreSQL comments are supported: the CLI names the commented object when `apply` finds a changed comment, and in the editor go to definition, find references and rename follow `COMMENT ON` targets.
