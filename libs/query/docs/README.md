# @uncutsql/query documentation

[The README](../README.md) shows the library in a few examples. These pages describe it in full.
[DEVELOPMENT.md](../DEVELOPMENT.md) holds the grammar's rules, how it compiles, and what v1 leaves
out.

- [The schema](schema.md): the graph of your SQL, how it is generated, and its model (tables,
  columns, keys, relations).
- [The grammar](grammar.md): every key of a definition, object by object: values, paths, nodes,
  operators, aggregates, mutations, rows and their relations.
- [Reads](reads.md): nodes, paths, filters, order, pages, groups.
- [Writes](writes.md): create, update, delete, writes through relations, what a mutation gives.
- [Running definitions](running.md): `database`, `connect`, `connectEffect`, `run`, and the
  types of a definition.
- [Errors](errors.md): what a run fails with, constraint violations, contention.
- [Transactions](transactions.md): transactions, savepoints and their options.
- [Executors and dialects](executors.md): SQLite, PostgreSQL, other drivers, and definitions that
  target several dialects.
- [Locks](locks.md): row locks and advisory locks.
