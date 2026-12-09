---
"@uncutsql/typescript": major
"@uncutsql/generator-kysely": major
---

Rendering returns a `Result<…, CodegenError>` instead of throwing a `CodegenError`: `renderValueTypes`, `walkMappedModule` with its `renderValue` and `renderTable` callbacks, the `render` option of `makeTypeScriptFileGenerator`, and Kysely's `renderDatabaseModule` and `renderColumnTypes`. Diagnostic codes and messages are unchanged.
