---
"@uncutsql/sqlite": minor
---

Dialects built on SQLite can reuse its grammar, schema model and migrations: `sqliteGrammar({ tableOptions })` accepts other table options (with `sqliteTableOptions` and `tableOptionsRule`), `sqliteModel(profile)` maps them to the schema model, and `sqliteLowering(profile)` writes migrations for engines with other script requirements. The default grammar, model and migration scripts are unchanged.
