---
"@uncutsql/postgresql": major
---

- Migrations accept `UPDATE`, `DELETE`, `TRUNCATE`, `INSERT … VALUES | DEFAULT VALUES` and `ON CONFLICT`, check their names and report their read and write sets. The parsed `Statement` type has the new members, and `Insert.query` is optional.
- In a script with `BEGIN … COMMIT`, `CONCURRENTLY` inside the transaction, a data statement after `COMMIT` and the use of an enum label added in the same transaction are errors.
- A migration can replace a function with `CREATE OR REPLACE FUNCTION`, so `verify` accepts the in-place function changes that `generate` writes.
- An empty migration plan encodes to `BEGIN;` and `COMMIT;`.
- The language service can analyze and complete a script that follows other scripts.
