---
"@uncutsql/core": minor
"@uncutsql/typescript": major
"@uncutsql/mysql": major
"@uncutsql/duckdb": major
"@uncutsql/mariadb": minor
---

The semantic `text` domain can list its allowed `values`. MySQL `enum` and DuckDB `ENUM` columns now generate string literal unions instead of `string`; set the TypeScript mapper's `types.allowedValues` to `"kind"` to keep the previous types. MySQL and MariaDB `enum` and `set` members lose their trailing spaces, as on the server.
