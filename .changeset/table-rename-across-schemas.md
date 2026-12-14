---
"@uncutsql/core": minor
---

A removed table's rename candidates also list the added tables of the other schemas of its catalog, written `schema.name`; `rename` resolutions may target such a name. A decisions file of a single-schema database does not change. A multi-schema diff with a removed table and an added one in another schema now asks "Drop table …, or rename it to an added table?". The owned sequences (identity and `OWNED BY`) of a table that moves schema pair as `SequenceRenamed`, as PostgreSQL moves them with `SET SCHEMA`.
