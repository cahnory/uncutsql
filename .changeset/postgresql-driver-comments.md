---
"@uncutsql/postgresql-driver": major
---

Comments on the objects of managed schemas are introspected and checked for drift. A comment added, changed or removed outside UncutSQL is reported, including one set before this release: declare it with `COMMENT ON` or remove it. A live database is refused for a comment on a `NOT NULL` constraint, a constraint trigger's constraint, the index of a primary key or unique constraint, or an identity column's sequence. Migration scripts may contain `COMMENT ON`.
