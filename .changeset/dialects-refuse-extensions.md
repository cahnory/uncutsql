---
"@uncutsql/sqlite": patch
"@uncutsql/d1": patch
"@uncutsql/libsql": patch
"@uncutsql/mysql": patch
"@uncutsql/mariadb": patch
"@uncutsql/duckdb": patch
---

A schema model that holds extensions is refused with `UnsupportedExtension`, naming each extension, instead of being written without them. Extensions are not supported in this dialect yet.
