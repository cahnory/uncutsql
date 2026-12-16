# ADR 0059 — Database facts in the application contract

**Proposed (2026-12-15).** This ADR decides which database facts the TypeScript application contract
carries besides the representations its mapper decides: the keys and foreign keys of each table, the
declared domain of each column, and the dialect the schema was resolved by. It adds the two facts the
semantic model does not keep yet (a foreign key's constraint name, the dialect). Paths are relative
to the repository root.

## Context

- **The pipeline separates facts, decisions and rendering** ([ADR 0001](0001-schema-code-generation.md)).
  A dialect resolves the semantic model, the facts its SQL proves. A mapper decides what each column
  becomes in application code and writes a versioned application contract. A generator renders that
  contract and adds no data policy: "the mapper decides, generators render" ([ADR 0043](0043-mapper-types-in-the-editor.md),
  [type limits roadmap](../roadmaps/type-limits.md), invariant 4).
- **The contract already carries facts a generator needs to render**, passed through unchanged:
  column identity, comments, read nullability (a `null` member), write permission and omission
  (`libs/typescript/src/schema.ts`, version 3). It does not carry keys, foreign keys, the declared
  domain of a column, or the dialect.
- **Generators work around it.** The Effect generator's output needs an ID column that the user
  writes by hand (`SqlModel.makeRepository(Accounts, { idColumn: "id", tableName: "accounts" })`,
  `libs/generator-effect/README.md`). `@uncutsql/query` (a private prototype) derives its graph
  schema outside codegen, from the structural and semantic models and a copy of the mapper's
  profile options (`libs/query/src/from-sql.ts` on `feat/query`): it needs keys, foreign keys with
  their constraint names (they name its relations), the declared domain of each column (to type its
  operations and to carry an integer beyond 2^53 as text) and the dialect.
- **The semantic model has keys and resolved foreign keys** (`SemanticKey`, `SemanticForeignKey`,
  `libs/core/src/semantic.ts`) **but not a foreign key's constraint name**, which only the structural
  model keeps, **nor the dialect it was resolved by**: `SemanticDatabaseSchema` holds its relations
  only.

## Decision 1 — Two facts in the semantic model

- **`SemanticForeignKey.name?: string`**: the constraint's name, when the SQL declares one
  (`CONSTRAINT author FOREIGN KEY (user_id) REFERENCES users (id)`, or a column's
  `CONSTRAINT author REFERENCES users`). Absent when the SQL names none. The SQLite and PostgreSQL
  resolvers fill it; the experimental dialects fill it where their structural model has the name.
- **`SemanticDatabaseSchema.dialect: string`**: the name of the dialect whose semantics the facts
  describe, required, set by every resolver: `"sqlite"`, `"postgresql"`, `"mysql"`, `"duckdb"`,
  `"libsql"` (SQLite's facts with its vector columns). D1 resolves with SQLite's resolver unchanged,
  so its facts say `"sqlite"`: their semantics are SQLite's. It is a fact about the facts: a mapper
  or a generator can know which engine's semantics they describe.
- Neither changes a fact another consumer reads. Both are facts the SQL or the dialect states; no
  resolver decides anything to produce them.

## Decision 2 — The contract carries them, as facts beside the decisions

Contract `@uncutsql/typescript` version 4 replaces version 3 (no consumer keeps a path for it):

- `TypeScriptApplicationSchema.dialect: string`, from the semantic schema.
- `TypeScriptTable.keys`: the table's keys as the semantic model gives them, primary first:
  `{ kind: "primary" | "unique"; columns: readonly string[] }`, each column by its `propertyName`.
- `TypeScriptTable.foreignKeys`: its resolved foreign keys, in declaration order:
  `{ name?: string; columns: readonly string[]; target: { table: TableIdentity; columns: readonly string[] } }`,
  columns by `propertyName`, the target table by identity and its columns by their `propertyName`. An unresolved foreign key is
  left out, as the semantic model leaves its target unresolved.
- `TypeScriptColumn.database`: the column's database facts, `{ declared: SemanticFact<SemanticValueDomain | null> }`,
  the semantic model's declared domain unchanged (unknown stays unknown).

The mapper copies these facts. It decides nothing from them that it did not decide before, and its
decisions (`select`, `insert`, `update`, named types) do not change.

## Decision 3 — Invariants

1. **Facts are not decisions.** A generator never derives a representation from a fact: the type a
   column has in application code is the mapper's `select`, `insert` and `update`, never a reading of
   `database.declared`. A generator may read a fact for what it renders that is not a representation:
   a key to name an ID column, a domain to choose how a value travels in SQL (`@uncutsql/query` carries
   a wide integer as text and casts it back to the mapped representation).
2. **What is a generator's own stays in the generator.** The contract carries "this constraint is
   named `author`", never "this relation is named `author`". Naming, selection and any other policy
   specific to one output belongs to its generator and is documented there.
3. **One mapper, one profile.** A generator that needs the representations of an application takes
   them from the mapper the project configures for it, never from options of its own: two outputs of
   one application cannot disagree on what a column is.

## Decision 4 — Consumers

- **`@uncutsql/typescript`**: the contract types, the mapper, the decoder (`decode-schema.ts`), and
  `makeTypeScriptFileGenerator`'s accepted versions move to 4.
- **Kysely and Zod generators**: accept version 4; their outputs do not change.
- **Effect generator**: for each table whose primary key is one column, it exports what
  `SqlModel.makeRepository` takes besides the model, the ID column and the table name, so a
  repository no longer repeats them by hand. A table without such a key gets none.
- **`@uncutsql/query`** (on `feat/query`, outside this change): a generator on version 4 that writes
  the graph schema module from the contract alone, replacing its own replay of the SQL in codegen.

## Consequences

- One contract version bump across the TypeScript generators, in one change.
- Generators gain facts they render better with, without a second source of truth for types.
- The invariants are what keeps facts from becoming decisions in a generator; reviews of a
  generator check them.
