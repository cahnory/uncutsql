---
"uncutsql-vscode": minor
---

Migration down files (`NNNNNN.down.sql`, `draft.down.sql`) of a configured project are checked, with completion, against the schema after their up. SQLite files accept `DELETE`, `INSERT … VALUES`, `ON CONFLICT` and `UPDATE … FROM`.
