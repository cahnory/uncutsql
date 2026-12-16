---
"@uncutsql/query": patch
---

Definitions with deeply nested nodes no longer fail as "Type instantiation is excessively deep": the params of a query were typed through a recursion that TypeScript refused past about fifteen nested nodes, and now pass at about thirty. The types also cost the editor a little less.
