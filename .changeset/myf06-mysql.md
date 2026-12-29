---
"@uncutsql/mysql": minor
---

Migrations may hold data statements: `finalize` accepts them and `generate --draft` writes a data-only draft. `encodeMigration` writes an empty plan as the header line. A `migrate` answer is refused with `NotModelledYet`. `LoweringProfile` has a new `dataStatements` field.
