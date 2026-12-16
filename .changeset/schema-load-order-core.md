---
"@uncutsql/core": major
---

Schema directories can load in dependency order. `Dialect.schemaDependencies(document)` is an optional hook that says what a document declares and needs, and `orderSchemaDocuments(dialect, documents)` is the one sort: a stable topological sort with path order as the tie-break, so a dialect without the hook keeps path order. A cycle is `SchemaFileCycle`, which names each step (document, statement, label and the declaring document).

Breaking: `ExtractResult.parts` is in load order, the order `orderSchemaDocuments` gives the parts taken in path order, and joined in that order they read as one document. The "sorted by path, they give the same order" promise is removed.
