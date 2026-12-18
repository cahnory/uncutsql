---
"@uncutsql/postgresql": major
---

PostgreSQL schema objects parse and are modelled: views and materialized views (with `REFRESH MATERIALIZED VIEW`), schemas and sequences, functions, procedures, routines, aggregates, triggers, event triggers, rules, policies and row security, extensions, comments on every kind of object, and extended statistics. Each statement has its class and its effect in replay; `diff` and `generate` write the structural ones, and the data-flow model covers their effect on data statements. Forms PostgreSQL refuses are refused with its message. Generated migrations of schemas that use none of the new forms are unchanged.

Breaking: the AST gains the statement nodes of these objects and of `REFRESH MATERIALIZED VIEW` (`RefreshMaterializedView`); `AlterTable.action` is `actions`, `DropIndex.name` and `schema` are `indexes`, `DropFunction` takes `RoutineReference` items, `CreateTemporaryTable.onCommitDrop` is `onCommit`, and `RenamedIdentitySequence` and `takeRenamedSequences` are removed.

Breaking: `toDatabaseSchema` and `fromDatabaseSchema` use the core lists `eventTriggers`, `rules`, `policies` and `statistics`, and comments on them are the `CommentTarget` kinds `eventTrigger`, `rule`, `policy` and `statistics` (see `@uncutsql/core`).

Breaking: `REFRESH MATERIALIZED VIEW` is a data statement, no longer an operational one. A read of a materialized view that replay knows is unpopulated, and `CREATE TABLE … AS` or `CREATE MATERIALIZED VIEW` over one, is refused.

Breaking: `OR REPLACE` replaces in every document. A second `CREATE OR REPLACE FUNCTION` of a signature replaces the first, so the schema-file `DuplicateFunction` rule for it is gone; so is the schema-file `DuplicateTrigger` rule for `OR REPLACE` (the message of a plain duplicate is PostgreSQL's).

Breaking: `UnknownExtension` and `BuiltinExtension` are removed. An extension outside the catalog is accepted and recorded, and provides nothing the dialect knows; `plpgsql` is a default extension that can be dropped.

Breaking: the refusal of an index on a materialized view (`UnsupportedMaterializedViewIndex`) is removed.

Breaking: data flows change. A read of a table with row security is filtered by its applicable policies, as an `OpaqueCondition`. A volatile call anywhere a statement runs (views, defaults, checks, domain checks, policies, aggregate support functions and the calls the statement makes) gives `sideWrites` "every table"; a declared aggregate counts as volatile only through its support functions.
