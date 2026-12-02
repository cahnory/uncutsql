# @uncutsql/core

## 0.3.0

### Minor Changes

- 6328dbe: Language services can offer completion. The new optional `complete(source, offset)` method reports the names expected at the cursor, typed with `SchemaCompletion` and `SchemaCandidate`. Declarations gain `kind`, `text` and `qualifiedText`, and the `completionCandidates` helper builds the candidates from them. Services that do not implement `complete` behave as before.
- 1feeaaf: The database model can describe sequences, functions, external objects and index options, and checks a schema against its managed scope. Dialects that do not support one of them refuse it by name.

## 0.2.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.

## 0.2.0

### Minor Changes

- 6b7b447: **Breaking:** `SemanticValueDomain` has three new kinds for nested values: `list` (with an `element` and an optional fixed `length`), `struct` (with ordered `fields`) and `map` (with a `key` and a `value`). The new `SemanticElement` and `SemanticStructField` types describe their elements. A `switch` on `domain.kind` that must cover every kind needs cases for them; dialects without nested types never produce them.
