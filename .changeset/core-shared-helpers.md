---
"@uncutsql/core": minor
"@uncutsql/mysql-driver": patch
"@uncutsql/typescript": minor
---

`@uncutsql/core` exports helpers that dialects and drivers used to copy. Its main entry adds `describeChange` (one diff change as `Tag {identity}`), `statementEditor` (the `Dialect.editStatements` algorithm over a dialect's parser, name codec, retargeting and encoder) and `sortExtractOmissions` (the order `formatExtractOmissions` prints, now with the kind as a last tiebreak).

A new `@uncutsql/core/utils` entry holds helpers that are not about schemas: `isRecord`, `stringList`, `stableJson`, `escapeRegExp`, `lowercaseAscii`, `uppercaseAscii`, `compareCodePoints` and `redactUrlTarget` / `redactUrlMessage` (password redaction for URL targets).

Every sorted output of the dialects, drivers, CLI and generators now uses one order, Unicode code points (`compareCodePoints`), where some used UTF-16 code units: they differ only when a character past U+FFFF meets one in U+E000–U+FFFF.

`@uncutsql/mysql-driver` now uses core's redaction, so error messages also mask the form-decoded spelling of a `?password=` value, where `+` reads as a space.

`@uncutsql/typescript` no longer exports `compare`: use `compareCodePoints` from `@uncutsql/core/utils`.
