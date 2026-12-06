---
"@uncutsql/core": minor
"@uncutsql/mysql-driver": patch
"@uncutsql/typescript": minor
---

`@uncutsql/core` exports helpers that dialects and drivers used to copy. Its main entry adds `describeChange` (one diff change as `Tag {identity}`), `statementEditor` (the `Dialect.editStatements` algorithm over a dialect's parser, name codec, retargeting and encoder) and `sortExtractOmissions` (the order `formatExtractOmissions` prints, now with the kind as a last tiebreak).

A new `@uncutsql/core/utils` entry holds helpers that are not about schemas: `isRecord`, `stringList`, `stableJson`, `escapeRegExp`, the string orders `compareCodeUnits` (UTF-16, as `<` does) and `compareCodePoints` (Unicode code points), and `redactUrlTarget` / `redactUrlMessage` (password redaction for URL targets).

`@uncutsql/mysql-driver` now uses core's redaction, so error messages also mask the form-decoded spelling of a `?password=` value, where `+` reads as a space.

`@uncutsql/typescript` no longer exports `compare`: use `compareCodeUnits` from `@uncutsql/core/utils`.
