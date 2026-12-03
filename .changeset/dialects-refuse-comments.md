---
"@uncutsql/sqlite": patch
"@uncutsql/d1": patch
"@uncutsql/libsql": patch
"@uncutsql/mysql": patch
"@uncutsql/mariadb": patch
"@uncutsql/duckdb": patch
---

A schema model that holds comments is refused with `UnsupportedComment`, naming each commented object, instead of being written without them. Comments are not supported in this dialect yet.
