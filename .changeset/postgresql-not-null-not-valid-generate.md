---
"@uncutsql/postgresql": patch
---

`generate` writes a NOT NULL added to an existing or new column with `NOT VALID` or `NO INHERIT` as `ADD CONSTRAINT … NOT NULL`, no longer as `SET NOT NULL` or inside the column definition.
