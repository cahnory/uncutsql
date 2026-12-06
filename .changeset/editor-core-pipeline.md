---
"@uncutsql/core": minor
---

`mapProfiles` runs the mapper profiles of a semantic schema, and `generate` runs the selected generators, both shared by the CLI and the editor. `SchemaAnalysis.ast` carries a dialect's parse result to the editor, and `SchemaDeclaration.subject` gives a table or column its semantic identity. `MapperPlugin.describe` lets a mapper describe the types it gives a subject, for hovers. All three are optional, so existing dialects and mappers keep working.
