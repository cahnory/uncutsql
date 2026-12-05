---
"uncutsql-vscode": minor
---

Migrations are now `NNNNNN.up.sql` / `NNNNNN.down.sql` pairs. The extension skips `*.down.sql` files for schema analysis, even when one is configured as the schema file.
