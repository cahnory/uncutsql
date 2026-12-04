---
"@uncutsql/duckdb-driver": minor
---

Opening the database file retries the file lock without limit while another process holds it, instead of failing after a short wait. The wait is reported once through the CLI, naming the path. An open that fails for another reason still fails at once.
