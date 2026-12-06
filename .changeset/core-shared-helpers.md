---
"@uncutsql/core": minor
"@uncutsql/mysql-driver": patch
---

`@uncutsql/core` exports helpers that dialects and drivers used to copy: `redactUrlTarget` and `redactUrlMessage` (password redaction for URL targets), `describeChange` (one diff change as `Tag {identity}`) and `statementEditor` (the `Dialect.editStatements` algorithm over a dialect's parser, name codec, retargeting and encoder).

`@uncutsql/mysql-driver` now uses core's redaction, so error messages also mask the form-decoded spelling of a `?password=` value, where `+` reads as a space.
