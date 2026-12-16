---
"@uncutsql/postgresql": major
---

A schema directory loads in dependency order (`schemaDependencies`): a file comes after the files that declare its parent tables (`INHERITS`, `PARTITION OF`), `LIKE` sources, `OF` types, the table an `ALTER TABLE` changes, the tables of `ALTER TABLE … INHERIT` and `ATTACH PARTITION`, the indexes of `ALTER INDEX … ATTACH PARTITION`, user types and schemas. Foreign keys, functions, sequences and extensions do not order files yet.

`extract` writes one part per table: an inheritance child and a partition have their own file, and the `late` and `only` indexes of a partitioned table, their comments and their `ALTER INDEX … ATTACH PARTITION` statements are in one part per partition tree, after every partition. The single file and stdout hold the parts in load order.

Breaking: the `extract` layout changes. Each table, child and partition is in `6-tables/<schema>/<table>`; partitioned-table indexes are in `7-partition-indexes/<schema>/<root>`, which loads after the tables; a table no longer shares a part with its parent.

Breaking: the categories are renamed: `7-views` is `8-views`, and `8-late-functions` is `9-late-functions`.
