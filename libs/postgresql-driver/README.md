# @uncutsql/postgresql-driver

Optional PostgreSQL 18 migration executor ([ADR 0004](../../docs/adr-0004-postgresql-migrations-and-driver.md)).
This package owns `pg` access. It depends on `@uncutsql/postgresql`; the dialect never imports
this driver.

Current scope (slice 5): target parsing and redaction, per-transaction session settings, the
server-version check, and the script protocol that splits and checks a generated migration before
anything runs. The executor, `applyMigrations` and `rollbackMigration` follow in later slices.

## Targets

The target is a `postgres://` or `postgresql://` URI, parsed by `pg`'s connection-string support:
`?host=/socket/dir` for Unix sockets, `sslmode` and libpq `options` are accepted. Any other target
is refused.

Leave the password out of the URI and supply it through `PGPASSWORD` or `~/.pgpass`, so that it
stays out of shell history:

```sh
PGPASSWORD=… uncutsql apply postgresql://app@db.example.com/app?sslmode=verify-full
```

Every driver error masks the password of the target.

## Sessions

Each migration transaction sets `search_path = public`, `standard_conforming_strings = on`,
`client_encoding = 'UTF8'` and, when the session has no lock timeout, `lock_timeout = '5s'` with
`SET LOCAL`. A `lock_timeout` set through the URI's `options` is kept. Servers other than
PostgreSQL 18 are refused.

## Script protocol

A migration is exactly `BEGIN;`, a body and `COMMIT;`. The envelope is recognized and never
executed: the driver owns the transaction. Body statements must start with an allowed form
(`CREATE SCHEMA|TABLE|VIEW|[UNIQUE] INDEX`, `DROP SCHEMA|TABLE|VIEW|INDEX`, `ALTER TABLE`,
`LOCK TABLE` and the drop-guard forms), never `CONCURRENTLY`, and must not name
`__uncutsql_migrations` or another `__uncutsql_` identifier. This protocol targets trusted,
generated migrations; it is not a sandbox.

Run `pnpm --filter @uncutsql/postgresql-driver check` to verify the driver.
