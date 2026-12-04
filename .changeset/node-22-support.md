---
"@uncutsql/cli": minor
"@uncutsql/codec": minor
"@uncutsql/core": minor
"@uncutsql/d1": minor
"@uncutsql/duckdb-driver": minor
"@uncutsql/duckdb": minor
"@uncutsql/generator-effect": minor
"@uncutsql/generator-kysely": minor
"@uncutsql/libsql": minor
"@uncutsql/mariadb-driver": minor
"@uncutsql/mariadb": minor
"@uncutsql/mysql-driver": minor
"@uncutsql/mysql": minor
"@uncutsql/postgresql-driver": minor
"@uncutsql/postgresql": minor
"@uncutsql/sqlite": minor
"@uncutsql/typescript": minor
"uncutsql": minor
---

Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.
