---
"@uncutsql/query": patch
---

The params of a list of rows whose rows do not share their keys (one row with `tag_id`, another with `tag: { create }`) are all typed: the types kept only those of the keys every row has.
