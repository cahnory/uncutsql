---
"@uncutsql/postgresql": major
---

PostgreSQL catalog objects parse and are modelled: operators, operator families and classes, casts, conversions, languages, transforms, access methods, text search objects, foreign data wrappers, servers, user mappings, foreign tables (with `IMPORT FOREIGN SCHEMA`), publications, subscriptions and `SECURITY LABEL`, with `COMMENT ON` for each. `DECLARE EXTERNAL PUBLICATION | FOREIGN DATA WRAPPER | SERVER` declares those objects when another tool owns them, and `ALTER PUBLICATION … ADD | DROP | SET TABLE` of an external publication manages the members that are managed tables. Each statement has its class and its effect in replay; `diff` and `generate` write the structural ones, and the data-flow model covers their effect on data statements (a read of a foreign table is opaque). Forms PostgreSQL refuses are refused with its message. Generated migrations of schemas that use none of the new forms are unchanged.

Breaking: the AST gains the statement nodes of these objects (`CreateOperator`, `CreateOperatorFamily`, `CreateOperatorClass`, `CreateCast`, `CreateConversion`, `CreateLanguage`, `CreateTransform`, `CreateAccessMethod`, `CreateTextSearchConfiguration`, `CreateTextSearchDictionary`, `CreateTextSearchParser`, `CreateTextSearchTemplate`, `CreateForeignDataWrapper`, `CreateServer`, `CreateUserMapping`, `CreateForeignTable`, `ImportForeignSchema`, `CreatePublication`, `CreateSubscription`, `SecurityLabel`, their `Alter…` and `Drop…` nodes, and `DropTextSearch`). `USING` of an index or exclusion constraint takes any identifier, and the `Expected …` list of unsupported statements changes.

Breaking: `toDatabaseSchema` and `fromDatabaseSchema` use the core lists `operators`, `operatorFamilies`, `casts`, `conversions`, `languages`, `transforms`, `accessMethods`, `textSearch`, `foreignData`, `publications`, `subscriptions` and `securityLabels`, and comments on these objects are the matching `CommentTarget` kinds (see `@uncutsql/core`).

Breaking: a routine in a language that is not declared is `UndeclaredLanguage`, and a table or materialized view with a table access method that is not `heap` or declared is `UndeclaredAccessMethod`, instead of being recorded as written. A name an extension outside the catalog may provide is still accepted.

Breaking: declared operators and casts join the typing of every query, default, `CHECK`, view and index expression. A call is typed by the operator's function, a shell operator is `UndeclaredOperator`, and a name that a declared operator makes ambiguous gives opaque values and fit questions instead of a proof. `ALTER COLUMN … TYPE` without `USING` is accepted through a declared assignment cast, and its values are opaque, so the fit check asks. A volatile declared operator or cast called in a data statement gives `sideWrites` "every table".

Breaking: `CREATE`, `ALTER` and `DROP SUBSCRIPTION` and `SECURITY LABEL` on database objects move from the environment class to the structural class.

Breaking: `UPDATE`, `DELETE`, `MERGE` with an `UPDATE` or `DELETE` action, and `INSERT … ON CONFLICT DO UPDATE` on a table that a publication publishes updates or deletes for, without a usable replica identity, are refused with PostgreSQL's message (55000), at the statement or the call that runs them.

Breaking: other messages and diagnostics change. An unknown or index table access method is refused instead of recorded, `USING rtree` replays as `gist`, and a table that becomes a foreign table is a removed table for `diff` (and one that stops being foreign, an added one).
