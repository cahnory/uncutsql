---
"@uncutsql/sqlite": minor
"@uncutsql/postgresql": minor
"@uncutsql/d1": minor
---

The language service's `analyze` returns the parse result as `ast`, so the editor parses each document once, and declared tables and columns carry a `subject`. Mapper hovers in the VS Code extension use both. Without them, the editor keeps its existing features and shows no mapper hovers.
