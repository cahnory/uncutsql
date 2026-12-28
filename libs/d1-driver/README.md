# @uncutsql/d1-driver

> [!CAUTION]
> **Experimental.** Cloudflare D1 support is a proof of concept, not actively developed.
> UncutSQL focuses on SQLite and PostgreSQL; this package exists to check that the
> architecture holds beyond them. Its coverage is partial, it can lag behind or break between
> releases, and gaps are not prioritized. Do not rely on it for production databases. See
> [Experimental dialects](../../README.md#experimental-dialects).
>
> The CLI loads it only once your configuration accepts it with `"experimentalDriver": "d1"`. See
> [Experimental plugins](../../README.md#experimental-plugins).

The [Cloudflare D1](https://developers.cloudflare.com/d1/) driver for
[UncutSQL](../../README.md), for migrations written by [@uncutsql/d1](../d1/README.md).

It applies migrations to local and remote D1 databases. `npx uncutsql init` offers it with
`@uncutsql/d1`.

Requires Node.js 24.11 or later, unlike the CLI and the dialect (22.19): the driver replays and
checks migrations with `node:sqlite`.

## Operations

| Operation    | Support                                                   |
| ------------ | --------------------------------------------------------- |
| `apply`      | Yes                                                       |
| `rollback`   | Yes, with the migration's down script                     |
| `checkpoint` | Yes                                                       |
| `extract`    | Yes: the schema SQL of the database, grouped by table     |
| `adopt`      | Yes: verifies the schema, then writes the history         |
| `compact`    | No: it would need to replay migrations on D1's own engine |

Each migration is sent as one batch, which D1 runs as one transaction: it is applied completely,
with its history row in `__uncutsql_migrations`, or not at all. Before sending it, the driver checks
the database against the recorded history and replays the migration on a local SQLite database to
know the expected schema. After the commit, it reads the schema back and compares it.

A migration is not applied, and the run stops with the migration number, when:

- another run applied or rolled back a migration since this one read the history: run the command
  again;
- it leaves rows violating a foreign key;
- a row exceeds 2 MB, a statement exceeds 100,000 bytes, or the batch exceeds D1's 30-second
  limit: split the migration;
- D1 refuses a function or operation: replace it.

"Migration N committed, but the live schema differs from the replayed model" means D1 stored a
schema different from the local replay; the next run reports the difference.
The tables SQLite creates for a virtual table (such as `docs_data` for an FTS5 table `docs`) are
not part of your schema: checks and `extract` leave them out.
The tables `__uncutsql_migrations` and `__uncutsql_apply_guard` are reserved, and a database with
tables but no migration history is refused: `uncutsql adopt <database> <migration-number>` checks
that its schema is the one after that migration, then records the history up to it in one batch.
It fails without writing if the schema or history changes meanwhile; run it again.

## Targets

| Target                                   | Database                                                       |
| ---------------------------------------- | -------------------------------------------------------------- |
| `d1-local://<database_id>`               | The local D1 of `wrangler dev`, in `.wrangler/state/v3/d1`     |
| `d1-local://<database_id>?persist=<dir>` | A local D1 whose files are in `<dir>`                          |
| `d1://<account_id>/<database_id>`        | A remote D1 database, with the token in `CLOUDFLARE_API_TOKEN` |

A target holds no secret, so it is printed as written.

### Remote databases

A `d1://` target reaches the database through the D1 REST API, with the API token in
`CLOUDFLARE_API_TOKEN`, the variable Wrangler reads. The token needs the `D1 Write` permission on
the account. It never appears in a target or a message. `wrangler whoami` shows the account
id and `wrangler d1 list` the database ids.

A run fails with a remedy when:

- `CLOUDFLARE_API_TOKEN` is not set;
- Cloudflare refuses the token, or the account or database does not exist;
- Cloudflare's API rate limit is reached: wait, then run the command again.

When D1 sends no answer within 90 seconds, or the API cannot be reached, the migration may have been
applied. Run the command again: it reads the history and continues from the last applied
migration.

### Local databases

Local targets need `miniflare` (version 4.20260730.0 or a later 4.x), which brings the same D1
engine as `wrangler dev`:

```sh
npm install --save-dev miniflare
```

Without it, a local target fails with "Install miniflare to use d1-local targets". Remote targets
do not need it.

To work on the database `wrangler dev` uses, run UncutSQL from the directory that holds your
Wrangler configuration, with the binding's id:

- its `preview_database_id` if it has one, otherwise its `database_id`;
- with `wrangler dev --persist-to <dir>`, add `?persist=<dir>/v3/d1`.

The relative `persist` directory and the default one are resolved in the working directory.

## Scripts

Each statement of a migration is sent alone, without the comments and blank lines around it.
Before anything is sent, a script is refused, with the statement and the reason, when it
contains:

- transaction control (`BEGIN`, `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `RELEASE`): D1 runs each
  migration as one transaction;
- `ATTACH` or `DETACH`;
- a `temp` table, index, view or trigger, or a write to one;
- a pragma other than `defer_foreign_keys` and `foreign_key_check`, including table-valued
  pragmas such as `pragma_table_info(…)`.
