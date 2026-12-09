# @uncutsql/libsql-driver

> [!CAUTION]
> **Experimental.** libSQL support is a proof of concept, not actively developed.
> UncutSQL focuses on SQLite and PostgreSQL; this package exists to check that the
> architecture holds beyond them. Its coverage is partial, it can lag behind or break between
> releases, and gaps are not prioritized. Do not rely on it for production databases. See
> [Experimental dialects](../../README.md#experimental-dialects).
>
> The CLI loads it only once your configuration accepts it with `"experimentalDriver": "libsql"`. See
> [Experimental plugins](../../README.md#experimental-plugins).

The [libSQL](https://github.com/tursodatabase/libsql) driver for [UncutSQL](../../README.md), for
migrations written by [@uncutsql/libsql](../libsql/README.md). It applies and rolls back
migrations on a local libSQL database file, and can bring an existing database under UncutSQL.

Requires Node.js 24.11 or later, unlike the CLI and the dialect (22.19), as
[@uncutsql/sqlite-driver](../sqlite-driver/README.md) does, on which it is built.

## Target

The database target is the path of a libSQL database file, as for
[@uncutsql/sqlite-driver](../sqlite-driver/README.md):

```sh
npx uncutsql apply app.db      # apply pending migrations (the file is created if needed)
npx uncutsql down app.db       # roll back the last applied migration
npx uncutsql extract app.db schema/
npx uncutsql adopt app.db 1
npx uncutsql compact 800
```

Only a persistent database file is supported: not `:memory:`, and not an attached database.
Remote servers (`libsql://`, `http(s)://`, `ws(s)://`, such as Turso) are not supported yet and
are refused with "remote libSQL servers belong to a provider target, which uncutsql does not
support yet".

## Engine

The driver runs libSQL 0.9.30 (SQLite 3.45.1) through the `libsql` npm package, pinned at
0.5.29. Its prebuilt binary comes from an optional dependency for your platform: do not omit
optional dependencies when installing. On every open, the driver checks that
`sqlite_source_id()` is the pinned engine's, and otherwise fails with both ids.

## What it guarantees

The same as [@uncutsql/sqlite-driver](../sqlite-driver/README.md#what-it-guarantees): one
transaction per migration with its history record, checks of the history and live schema before
running, foreign keys checked before each commit, and concurrent runs waiting for each other (up
to five seconds). The history in `__uncutsql_migrations` records the dialect `libsql`: a database
migrated by `@uncutsql/sqlite-driver` is refused, and the reverse.

The tables libSQL keeps for each vector index (`<index>_shadow`, `<index>_shadow_idx` and
`libsql_vector_meta_shadow`) are not part of your schema: drift checks, `extract` and `compact`
ignore them.

Migrations must come from `uncutsql generate`. Each one must keep its
`PRAGMA foreign_keys=OFF; BEGIN; … COMMIT; PRAGMA foreign_keys=ON;` envelope; a second
transaction, another pragma outside it, savepoints, `ATTACH` and access to
`__uncutsql_migrations` are refused before they run.
