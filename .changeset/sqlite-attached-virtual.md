---
"@uncutsql/sqlite": major
---

**Breaking:** Schemas and migrations may use virtual tables (FTS3, FTS4, FTS5, R*Tree, Geopoly, `dbstat`, the vocabulary and tokenizer tables, and unknown modules) and `ATTACH`/`DETACH`. `generate` writes virtual tables and asks what happens to their rows when it drops or recreates one. Attached databases are checked, not applied, and their content is opaque.

Breaking: `fromDatabaseSchema` and the model hold virtual tables (`virtualTables`, `CreateVirtualTable` in `SqliteModelObject`), and `MigrationOperation` gains `CreateVirtualTable`, `CopyVirtualTable` and `RebuildVirtualTable`.

Breaking: the semantic schema holds virtual tables as relations of kind `virtualTable`, with `hiddenColumns`.

Breaking: `ATTACH` and `DETACH` are session statements that replay checks, and `CREATE VIRTUAL TABLE` is a structural one; neither is refused with `NotModelledYet`, except the known limits of the README.

Breaking: the arguments of `CreateVirtualTable` stay `ModuleArgument` tokens in the AST, but replay now reads those of the modules SQLite ships: it refuses what SQLite refuses, and generated SQL spells them canonically.

Breaking: refusal messages of the new forms follow SQLite's. Shadow tables are protected and their names reserved, and an FTS table's external content cannot be dropped or renamed under it.
