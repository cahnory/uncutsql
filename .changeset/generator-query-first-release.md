---
"@uncutsql/generator-query": minor
---

First release. The generator of `uncutsql codegen` that writes the graph schema module `@uncutsql/query` types its definitions from: the schema, and the TypeScript type the project's mapper gives each column (`Brand`, its named types, `Columns`), so the results and params of `@uncutsql/query` take the types of the project's other generators. `graphSchemaFromSql` and `renderGraphSchemaModule` derive the same module without the CLI. Neither this package nor `@uncutsql/query` depends on the other.
