---
"@uncutsql/d1": patch
"@uncutsql/libsql": patch
"@uncutsql/duckdb": patch
"@uncutsql/mysql": patch
"@uncutsql/mariadb": patch
---

Data statements in migrations are not supported yet for this dialect: `finalize` refuses a draft that holds one, `generate --draft` needs a schema change, and `generate` refuses a `migrate` answer.
