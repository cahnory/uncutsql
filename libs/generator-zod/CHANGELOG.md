# @uncutsql/generator-zod

## 0.1.1

### Patch Changes

- Updated dependencies [738509c]
- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0
  - @uncutsql/typescript@0.7.0

## 0.1.0

### Minor Changes

- 65575dc: New package: generate Zod 4 schemas from your UncutSQL schema. Each table exports `select`, `insert` and `update` object schemas, and key columns parse to the canonical brand, so a parsed key is accepted by the Kysely and Effect IDs of the same mapper profile.

  - `insert` and `update` refuse unknown keys. Explicit `undefined` is refused too: omit the key instead.
  - Columns the database fills in are optional on insert, and generated columns cannot be written.
  - The generator adds no coercion, transform or default. Convert input before you parse it.
  - Generation refuses external types and a column or object property named `__proto__`, which Zod would drop silently.

  Tested with Zod 4.6.7. Zod 3 and `zod/mini` are not supported.

### Patch Changes

- Updated dependencies [65575dc]
  - @uncutsql/typescript@0.6.0
