---
"@uncutsql/cli": major
"@uncutsql/mysql": major
"@uncutsql/mysql-driver": major
"@uncutsql/mariadb": major
"@uncutsql/mariadb-driver": major
"@uncutsql/duckdb": major
"@uncutsql/duckdb-driver": major
"@uncutsql/d1": major
"@uncutsql/d1-driver": major
"@uncutsql/libsql": major
"@uncutsql/libsql-driver": major
---

The CLI now loads an experimental dialect or driver only once your configuration accepts it by name. The MySQL, MariaDB, DuckDB, Cloudflare D1 and libSQL dialects and drivers are experimental: a project using one of them fails with a message until you add, for example:

```json
"experimentalDialect": "mysql",
"experimentalDriver": "mysql"
```

The names are `mysql`, `mariadb`, `duckdb`, `d1` and `libsql`. A project that only generates code needs `experimentalDialect` alone. On the command line, `--experimental-dialect <name>` and `--experimental-driver <name>` do the same for one command. `uncutsql init` labels these packages and writes the keys after you confirm. SQLite and PostgreSQL projects are unaffected.
