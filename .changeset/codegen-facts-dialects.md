---
"@uncutsql/sqlite": minor
"@uncutsql/postgresql": minor
"@uncutsql/mysql": minor
"@uncutsql/duckdb": minor
"@uncutsql/libsql": minor
---

The semantic schema says which dialect resolved it (`"sqlite"`, `"postgresql"`, `"mysql"`, `"duckdb"`, `"libsql"`; D1 resolves as SQLite), and a foreign key carries its constraint's name when the SQL declares one (`CONSTRAINT author FOREIGN KEY ...`).
