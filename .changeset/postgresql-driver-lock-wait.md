---
"@uncutsql/postgresql-driver": major
---

`apply` and `down` wait for the migration lock without limit, and report the wait once on stderr through the CLI. `lock_timeout` no longer bounds that wait; it still bounds table-lock waits, and `adopt` still fails at its deadline. Breaking: scripts that relied on a quick failure need their own timeout.
