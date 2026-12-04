---
"@uncutsql/duckdb": major
---

Schema files accept `ALTER TABLE`, `DROP SCHEMA | TABLE | VIEW | INDEX`, `BEGIN`, `COMMIT` and the statements of a table rebuild and of a drop guard, applied in order. This covers what `uncutsql generate` writes. Other statements are not supported yet.

Breaking: the `Statement` and member types gain members, some error messages changed, and errors that only followed from a failed statement are no longer reported.
