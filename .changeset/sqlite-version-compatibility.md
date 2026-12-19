---
"@uncutsql/sqlite": major
"@uncutsql/libsql": major
"@uncutsql/d1": major
"uncutsql-vscode": major
---

Static replay in SQLite and the inherited libSQL and D1 profiles now refuses `DROP CONSTRAINT` of a column `REFERENCES` or table `FOREIGN KEY` on every SQLite version: SQLite 3.53 refuses these drops and 3.54 accepts them, so conservative replay no longer accepts SQL that the local engine can reject. The bundled VS Code SQLite service shows the new diagnostic. Drivers receive their usual dependency bumps; generic hosts keep their own contracts. `CHECK` and `NOT NULL` drops and name-only drops are unchanged, and `generate` does not emit these statements. Native compatibility probes now cover the measured SQLite 3.50.4, 3.53.x and 3.54.x behavior.
