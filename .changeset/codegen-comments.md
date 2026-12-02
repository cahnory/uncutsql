---
"@uncutsql/typescript": minor
"@uncutsql/generator-kysely": minor
"@uncutsql/generator-effect": minor
---

Table and column comments of the schema are generated as documentation comments in the Kysely and Effect SQL outputs. Set the TypeScript mapper's `comments` option to `false` to leave them out. `@uncutsql/typescript` exports `addJsDocComment` for generator authors and now depends on `typescript` at runtime.
