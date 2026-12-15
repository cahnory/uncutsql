---
"@uncutsql/core": minor
---

`DatabaseSchema` gains the lists `types`, `domains` and `collations` (`DatabaseType`, `DatabaseDomain`, `DatabaseCollation`), with `diffTypeObjects`, `diffDomains` and `diffCollations`, the matching changes and procedures (`Create`, `Drop`, `Alter` and `Rename` of `Type`, `Domain` and `Collation`), decisions for removed types and attributes, and `ColumnDomain.checks` for domain constraints in fit checks.
