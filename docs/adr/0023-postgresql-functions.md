# ADR 0023 — PostgreSQL functions in the model, syntax, migrations, introspection and slices

**Accepted (PGA-06-1, 2026-12-02).** This ADR decides how PGA-06 adds functions: the core object kind, dollar-quoted strings, `CREATE [OR REPLACE] FUNCTION` in `sql` and `plpgsql`, body normalization, references from schema expressions, migrations, introspection, code generation and the implementation slices. Statements marked P*n* come from the native probes on PostgreSQL 18.7 recorded in [Native probes](#native-probes). Others are hypotheses that the slice implementing them confirms natively.

## Context

- **Core.** `DatabaseSchema` has `namespaces`, `sequences`, `tables`, `triggers` and `views` (`libs/core/src/model.ts:105-113`). There is no function object kind. `DatabaseTrigger.definition` (`model.ts:65-72`) and `DatabaseSequence.definition` (`model.ts:80-90`, [ADR 0022](0022-postgresql-sequences-and-serial.md) Decision 1) set the precedent: a dialect-normalized `SchemaValue` that core compares with `schemaValueEqual` and never interprets. The other dialects refuse sequences by name in `fromDatabaseSchema` (`libs/sqlite/src/database.ts:311-320`, `libs/mysql/src/database.ts:450-458`, `libs/duckdb/src/database.ts:355-363`) and in lowering (`libs/sqlite/src/migration.ts:387-402`, `UnsupportedSequence`).
- **PostgreSQL today.**
  - The lexer rejects every `$` that does not start a positional parameter with "dollar-quoted strings are not supported" (`libs/postgresql/src/lexer/strings.ts:9`, `:20-23`). The check runs at every lexeme start.
  - `CREATE FUNCTION` fails in the statement dispatch: "Expected INDEX, SCHEMA, SEQUENCE, TABLE or VIEW (other statements are not supported)" (`libs/postgresql/src/codecs/schema.ts:143-145`, `:176-180`).
  - The model encoder never writes function bodies or dollar quotes (`libs/postgresql/src/migration/encode.ts:17-21`).
- **Calls to undeclared functions** (checked for this ADR with the dialect's parser). The `FunctionCall` member accepts any name, qualified or not (`libs/postgresql/src/codecs/expression/postgresql-members.ts:701-770`). `DEFAULT f()`, `DEFAULT app.f(1)`, `CHECK (g(a) > 0)`, `GENERATED ALWAYS AS (h(a)) STORED`, `CREATE INDEX … (k(a))` and `CREATE VIEW v AS SELECT m(a) …` all parse and map, with no `f`, `g`, `h`, `k` or `m` declared anywhere. This silent acceptance is against invariant 2. The semantic resolver only treats a closed list of zero-argument built-ins as usable defaults (`libs/postgresql/src/semantic/columns.ts:21-30`, `:203-210`), so code generation already ignores user functions.
- **Migrations and driver.**
  - [ADR 0004](0004-postgresql-migrations-and-driver.md) Decision 2 orders a migration in phases 1 to 13. [ADR 0022](0022-postgresql-sequences-and-serial.md) Decision 5 adds 6a (release defaults, owners and identities), 7b (drop sequences), 8b (create and alter sequences) and 11b (sequence owners).
  - The script format accepts `CREATE`/`DROP` of schemas, sequences, tables, views, materialized views and indexes, and `ALTER TABLE`/`ALTER SEQUENCE` (`libs/postgresql-driver/src/script.ts:175-204`). The splitter already skips dollar-quoted strings (`script.ts:45`, `:119-126`; tag regex `\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$`), so a body's `;` never splits a statement.
  - Each migration transaction sets `search_path = public`, `standard_conforming_strings` and `client_encoding` (`libs/postgresql-driver/src/connection.ts:193-198`).
  - Introspection refuses every row of `pg_proc` in a user namespace: aggregates, procedures and window functions by kind, and anything else as `function` (`libs/postgresql-driver/src/inspect.ts:102-106`, `:631-635`, `:685-692`). The catalog fingerprint has no function entry (`libs/postgresql-driver/src/catalog.ts:18-115`). It reads with `search_path = pg_catalog` (`catalog.ts:132-141`).
- **Corpus** ([ADR 0019](0019-postgresql-adoption-priorities.md) Decision 1, [report](../postgresql-corpus-report.md)). Report figures:
  - `CREATE FUNCTION` is the first overall blocker: 9 schemas and 129 occurrences (ddl 5 and 66, pg_dump 4 and 63).
  - `DROP FUNCTION` blocks 1 ddl schema (1 occurrence).
  - `ALTER FUNCTION … OWNER TO` is an environment form (1 schema, 9).

  Figures from inspecting the corpus (`rg` over `apps/postgresql-corpus/corpus`, top-level statements):
  - **Languages:** only `plpgsql` (108 `LANGUAGE plpgsql` clauses in 8 schemas, a few of them on `DO` blocks; `temporal-visibility` writes `LANGUAGE 'plpgsql'`) and `sql` (25 clauses in `danbooru`, `graphile-starter`, `hatchet`, `pagila` and `supabase-postgres`). No other language.
  - **`OR REPLACE`:** `hatchet` (59), `atuin-server` (3) and `hoppscotch` (2). `hatchet` declares `get_v1_partitions_before_date` and `convert_duration_to_interval` twice with identical text, and `atuin-server` replaces `user_history_count` across its migrations.
  - **Dollar tags:** mostly `$$`. pg_dump writes `$_$` when the body contains `$$` (`danbooru`, `graphile-starter`, `pagila`, `supabase-postgres`). `$func$` appears in `atuin-server` and `hatchet`.
  - **Arguments:** `OUT` in 3 functions (`pagila` `film_in_stock` and `film_not_in_stock`, `hatchet` `unnest_nd_1d`). No `INOUT` or `VARIADIC`. Argument defaults in 5 functions (`graphile-starter` 4, `supabase-postgres` 1), all `DEFAULT NULL::type`.
  - **Return types:** `RETURNS trigger` 44 (`hatchet` 27, `graphile-starter` 10, `atuin-server` 3, `hoppscotch` 2, `harbor` and `pagila` 1 each). `SETOF` 10 and `TABLE (…)` 9. `event_trigger` 6, all in `supabase-postgres`. Table row types appear in `graphile-starter` (for example `RETURNS app_public.organizations`) and `pagila` (`SETOF public.customer`). Polymorphic `anyarray` appears in `hatchet`.
  - **Volatility and options:** `STABLE` 16, `IMMUTABLE` 13, `VOLATILE` 3. `STRICT` 14 and `RETURNS NULL ON NULL INPUT` 1. `PARALLEL SAFE` 8. `COST 100` 3. `SECURITY DEFINER` 32 (`graphile-starter` 28). No `LEAKPROOF`, `WINDOW`, `SUPPORT` or `TRANSFORM`.
  - **`SET search_path`** on functions: `graphile-starter` 31 and `supabase-postgres` 7, including `SET search_path TO ''`. The `danbooru` and `feedbin` occurrences are session `SET`s.
  - **SQL-standard bodies** (`BEGIN ATOMIC`, `RETURN expr`): none.
  - **Overloading:** no user function is overloaded. `danbooru` declares `public.lower(text[])`, which shadows the built-in name `lower`, and always calls it qualified.
  - **Calls from schema expressions:**
    - defaults: `graphile-starter` `DEFAULT app_public.current_user_id()`, and `feedbin` `DEFAULT public.uuid_generate_v4()`, an extension function;
    - generated columns: `temporal-visibility` `GENERATED ALWAYS AS (convert_ts(…)) STORED`, 6 columns;
    - indexes: `danbooru` `public.lower(…)` (2) and `public.array_initials(…)` (1);
    - views: only the user aggregate `public.group_concat` (`pagila`);
    - `CHECK`: none.

    Policies and trigger `WHEN` clauses in `graphile-starter` also call user functions. They belong to PGA-07 and PGA-15.

## Decision 1 — Core model: `DatabaseSchema.functions`

```ts
export interface DatabaseFunction {
  /**
   * Dialect-normalized language, arguments, result, attributes and body. Core compares it with
   * `schemaValueEqual` and never interprets its keys.
   */
  readonly definition: { readonly [key: string]: SchemaValue };
  readonly identity: TableIdentity;
  readonly name: string;
  /**
   * Dialect-normalized types of the arguments that identify the function among overloads, in
   * order. Together with `identity` it is the function's key.
   */
  readonly signature: readonly SchemaValue[];
}

export interface DatabaseSchema {
  // …
  /** Absent and `[]` are the same value; writers omit the field when it would be empty. */
  readonly functions?: readonly DatabaseFunction[];
}

export const functionKey = (fn: Pick<DatabaseFunction, "identity" | "signature">): string =>
  JSON.stringify([
    fn.identity.catalog ?? null,
    fn.identity.schema ?? null,
    fn.identity.name,
    fn.signature,
  ]);
```

- **Identity and overloading.** A function is identified by its schema, its name and its signature. In PostgreSQL the signature is the list of `IN`, `INOUT` and `VARIADIC` argument types. `OUT` and `TABLE` columns are not part of it (P2: `f(integer)` and `f(text)` coexist, `f(a integer, OUT x integer)` collides with `f(integer)`, `f(INOUT a bigint)` is a third overload). Functions do not share the relation namespace (P2, P11: a table `f` and a function `f()` coexist), so `RelationNameCollision` does not apply. `TableIdentity` is reused for the schema and name, as for sequences.
- **Signature as a typed field, definition as a value.** Core needs the signature to build keys, to detect duplicates and to pair before and after in the diff. Everything else depends on the dialect, so core only compares it.
- **PostgreSQL `definition` keys.** Values equal to PostgreSQL's defaults are omitted, as for sequences (P3, P14):
  - `language`: `sql` or `plpgsql`;
  - `arguments`: in declared order, each `{ type, mode?, name?, default? }`. `mode` is `out` or `inout`, and absent for `in`. `default` is the argument default as a model expression;
  - `returns`: `{ type, setOf? }` or `{ table: [{ name, type }] }`, always present. With `OUT` arguments it is derived as PostgreSQL derives it: one `OUT` gives its type, several give `record` (P2);
  - `volatility`: `immutable` or `stable`, omitted when `volatile`;
  - `strict: true`, omitted when false;
  - `security: "definer"`, omitted for `invoker`;
  - `parallel`: `safe` or `restricted`, omitted when `unsafe`;
  - `cost`: a canonical decimal string, omitted when 100;
  - `rows`: only for set-returning functions, omitted when 1000;
  - `configuration`: `{ search_path: [names] }`, omitted when absent;
  - `body`: the normalized body (Decision 4).

  Types use the column `dataType` shape without modifiers. Hypothesis: PostgreSQL discards argument and result type modifiers (`varchar(10)` → `character varying`). The model slice confirms it natively.

- **Optional.** Absent and `[]` are the same value. Existing models, snapshots and locks do not change. `decodeDatabaseSchema` adds `functions` with strict fields. The CLI lock keeps `formatVersion: 2`, as in ADR 0022 Decision 1.
- **Validation** (`validateDatabase`):
  - `DuplicateFunction` for two functions with the same key;
  - `UndeclaredNamespace` for the function's schema.

  Calls from expressions are a dialect concern (Decision 5): core does not interpret expressions.

- **Diff changes:**
  - `FunctionAdded` and `FunctionRemoved` (`function`);
  - `FunctionChanged` (`before`, `after`) when `definition` differs.

  There are **no renames**. A function holds no data. Its only loss on drop and create is state outside the model (grants, ownership, comments), which `FunctionRecreated` reports (Decision 6). A changed signature is a different key, so it is a removal and an addition. Functions never enter the decision file.

- **Procedures:** `CreateFunction`, `DropFunction` and `ReplaceFunction` (`before`, `after`), mapped one to one from the changes. Whether `ReplaceFunction` lowers to `CREATE OR REPLACE` or to a drop and a create is the dialect's choice (Decision 6), as `ReplaceView` is today.
- **Refusal in other dialects (invariant 2).** SQLite (also used by D1 and libSQL), MySQL, MariaDB and DuckDB refuse a model with functions in both `fromDatabaseSchema` and `planMigration`, and name each one: `Function main.f(integer) cannot be written: SQLite has no stored functions`. MySQL and DuckDB say `the MySQL subset has no functions yet` or `the DuckDB subset has no functions yet`. The lowering code is `UnsupportedFunction`. They never drop a function silently.
- **Second consumers.** MySQL and MariaDB stored functions (`CREATE FUNCTION … RETURNS … DETERMINISTIC`) and DuckDB macros (`CREATE MACRO`) fit the same shape: a key with a signature, plus an opaque definition. This ADR plans neither. The core object kind is justified by PostgreSQL alone, as sequences were.
- **Rejected alternatives:**
  - Typed core fields for language, volatility and body: their values and defaults are dialect-specific (MySQL has `DETERMINISTIC`, DuckDB macros have no language).
  - A key without signature: it cannot represent overloads, and PostgreSQL requires the argument types to drop or replace a function (P11: `DROP FUNCTION ov` with two overloads fails as "not unique").

## Decision 2 — Lexer: dollar-quoted strings

- **Token.** `$tag$…$tag$`. The tag is empty or an identifier without `$`: a letter, `_` or a non-ASCII character, followed by letters, digits, `_` or non-ASCII characters. This is the driver splitter's `dollarTag` (`script.ts:45`).
  - Tags are case-sensitive (P3: `$Tag$x$tag$Tag$` is `x$tag`).
  - The content is raw. It has no escapes, and the first occurrence of the opening tag closes it.
  - There is no real nesting: another tag inside is plain text (P3: `$f$ … $$a$x$$ … $f$` stores the inner `$$a$x$$` unchanged).
  - `$` followed by a digit stays a positional parameter, rejected as today.
  - A `$` that continues an identifier (`a$b`) is part of that identifier (hypothesis, from PostgreSQL's lexical rules).
  - An unterminated dollar quote is a committed parse error at its opening.
- **Where.** In PGA-06 a dollar-quoted string is accepted only as a function body (`AS $$…$$`, Decision 3). Everywhere else it stays rejected by name, with the reworded scope limit "dollar-quoted strings outside function bodies are not supported yet". Accepting them as general string constants would change the string literal AST of every expression codec. The corpus uses them only in function bodies and `DO` blocks, which stay rejected.
- **Fixed point.** The body's AST keeps the written quoting: `{ quoting: "dollar", tag, text }`, `{ quoting: "standard", text }` (`'…'` with doubled quotes) or `{ quoting: "escape", text }` (`E'…'`). `text` is the raw source between the delimiters. Formatting writes it back unchanged. The model only keeps the decoded value (Decision 4).

## Decision 3 — Syntax: `CREATE [OR REPLACE] FUNCTION`

**Accepted subset.**

```
CREATE [OR REPLACE] FUNCTION [schema.]name ( [argument [, …]] )
  [RETURNS type | RETURNS SETOF type | RETURNS TABLE ( column type [, …] )]
  option …
argument: [IN | OUT | INOUT] [name] type [{DEFAULT | =} expression]
option:   LANGUAGE {sql | plpgsql | 'sql' | 'plpgsql'}
        | IMMUTABLE | STABLE | VOLATILE
        | STRICT | RETURNS NULL ON NULL INPUT | CALLED ON NULL INPUT
        | [EXTERNAL] SECURITY {DEFINER | INVOKER}
        | PARALLEL {SAFE | RESTRICTED | UNSAFE}
        | COST n | ROWS n
        | SET search_path {TO | =} value [, …]
        | AS body
```

- **Options.** They may come in any order, and each group at most once. PostgreSQL rejects a repeat as "conflicting or redundant options" (P3: `IMMUTABLE VOLATILE`, two `AS`), and the dialect gives `ConflictingFunctionOptions`. `SET search_path` is the exception: PostgreSQL keeps the last one (P4 `s9`), so a repeat gives `ConflictingFunctionOptions` instead of being silently overridden.
- **Required parts.** `LANGUAGE` and `AS` are required. `RETURNS` is required unless there are `OUT` arguments. `ROWS` is allowed only on a set-returning function. A `RETURNS trigger` function must be `plpgsql`: PostgreSQL rejects `sql` (P2), and the dialect gives `InvalidFunctionResult`.
- **Types.** Argument and result types are the closed column type list of [ADR 0003](0003-postgresql-schema-subset.md) Decision 3 and its arrays. Result types may also be `void` and `trigger`, and `record` when there are `OUT` arguments.
- **`search_path` values.** Each value is an identifier or a string constant. It is normalized as PostgreSQL stores it: unquoted names folded to lower case, quoted and string forms kept, `''` an empty name (P4: `'app', 'public'` and `app, public` both store `search_path=app, public`; `"App"` and `'x y'` stay quoted; `''` stores `""`). A schema that does not exist is accepted, as PostgreSQL does (P4 `s10`).
- **The AST keeps the written form:** option order and spelling (`STRICT` versus `RETURNS NULL ON NULL INPUT`, `TO` versus `=`, quoted `LANGUAGE`), `OR REPLACE`, the argument mode words and the body quoting. Formatting is therefore a fixed point.
- **Names.** Identifiers fold as elsewhere (P11: `Mixed()` and `"Mixed"()` are two functions). `NameTooLong` applies as for relations.
- **Rejected by name, as scope limits ("… is not supported yet"):**
  - other languages (`c`, `internal`, `plpython3u`, …);
  - `VARIADIC` arguments; polymorphic and pseudo types (`anyelement`, `anyarray`, `record` without `OUT` arguments, `event_trigger`);
  - table row types and other user types as argument or result types;
  - `WINDOW`, `LEAKPROOF`, `SUPPORT`, `TRANSFORM`;
  - `SET` of any other parameter, `SET … FROM CURRENT` (it captures session state, P4 `s5`) and `SET search_path = DEFAULT` (it stores nothing, P4 `s7`);
  - SQL-standard bodies (`BEGIN ATOMIC … END`, `RETURN expr`). PostgreSQL stores them parsed (`prosqlbody`), with dependencies on the objects they read (P5), so they are not opaque text;
  - the two-string `AS 'obj_file', 'link_symbol'` form;
  - `CREATE PROCEDURE`, `CREATE AGGREGATE`, `CREATE EVENT TRIGGER` and `CREATE FUNCTION … RETURNS event_trigger`.

  Row types follow PGA-04 (user types) and a later decision on function-to-table dependencies. Polymorphic types and `VARIADIC` need call resolution by type.

- **`OR REPLACE` and duplicates in schema files.** A schema file declares each function's end state once. `OR REPLACE` has no model value. A second declaration with the same key gives `DuplicateFunction`, with one exception: an `OR REPLACE` declaration whose model equals the first one is accepted, because PostgreSQL would also leave the function unchanged. This covers `hatchet`'s identical copies. A different `OR REPLACE` declaration is a replacement history (`atuin-server`), which belongs to migrations, not to a schema file.
- **Replacement in the migration replay (decided 2026-12-07, DMG-02-4).** In a document that has a `BEGIN … COMMIT` envelope, a `CREATE OR REPLACE FUNCTION` whose model differs from the function already declared with the same key replaces that function in the replayed structure, as PostgreSQL does. The envelope is the signal the replay already uses for migration documents ([ADR 0045](0045-migration-drafts-and-finalize.md) Decision 4.3). The replacement applies only when PostgreSQL can make it in place: the same result, the same input argument names, and no input argument that loses its default (P7, P14; `replaceableInPlace`, used by Decision 6's lowering). Otherwise the replay reports `InvalidFunctionReplacement` at the statement. The message names what PostgreSQL would refuse and says to drop the function first. A plain `CREATE FUNCTION` of an existing key stays `DuplicateFunction` in every document. An identical `OR REPLACE` still leaves the function unchanged. A document without an envelope (a schema file) keeps the rule of the bullet above. Triggers keep `DuplicateTrigger` everywhere: the driver refuses `CREATE OR REPLACE TRIGGER` in migrations and `generate` never writes it ([ADR 0027](0027-postgresql-triggers.md) Decision 4), so a migration chain has no trigger replacement history. Why: the static replay used by `verify`, by `generate`'s validation and by `finalize` replays the chain as one combined document, and it must accept the `CREATE OR REPLACE FUNCTION` that `generate` writes for an in-place function change (Decision 6). Without the envelope signal, the dialect could tell a migration document from a schema file only through a change to the shape of `Dialect.toDatabaseSchema`.
- **`DROP FUNCTION`** stays rejected by name as a schema-file statement. It is a migration operation, like `DROP TABLE`.
- **`ALTER FUNCTION … OWNER TO`** keeps its rejection as an environment form, as `ALTER TABLE … OWNER TO` does. Ownership is outside the model.
- **Model.** `toDatabaseSchema` maps a declaration to a `DatabaseFunction` with the Decision 1 keys. Argument defaults go through the column-default expression rules and Decision 5's resolution. `fromDatabaseSchema` writes one canonical spelling, in pg_dump's clause order (P3 `pg_get_functiondef`):
  - `CREATE FUNCTION s.f(args) RETURNS … LANGUAGE …`, then `[IMMUTABLE|STABLE] [PARALLEL …] [STRICT] [SECURITY DEFINER] [COST n] [ROWS n] [SET search_path TO …]`, then `AS $tag$body$tag$`;
  - functions come after namespaces and sequences and before tables, ordered by the dependencies between argument defaults.

## Decision 4 — Body normalization (invariant 5)

- **Normalization.** The model's `body` is the value of the string constant after `AS`, and nothing else:
  - dollar-quoted content verbatim;
  - `'…'` with doubled quotes undoubled;
  - `E'…'` with its escapes decoded.

  Whitespace, line endings (including CR), leading and trailing blank lines and comments in the body are kept. The quoting and the tag are not part of the model.

- **Introspection** returns exactly this value. PostgreSQL stores it unchanged in `pg_proc.prosrc` (P3: a CRLF body, surrounding spaces, `''it''''s''` stored as `'it''s'`, `E'…\n'` stored with a newline). `pg_get_functiondef` wraps the same text in `$function$` (P3). The driver reads `prosrc`, never the `pg_get_functiondef` text.
- **Why no whitespace folding.** Folding cannot be applied safely to opaque text. A multi-line string constant inside a body changes value when trailing spaces or line endings change. Lowering would then write a body that differs from the declared one, which is the rewriting that invariant 5 forbids. The cost: a whitespace-only edit is a `FunctionChanged`, lowered to a cheap `CREATE OR REPLACE`, possibly with rebuilt dependents (Decision 6).
- **Bodies are never analyzed or rewritten.** Nothing is extracted from them: no references, types or validation. A body that reads a table, or calls another function, creates no dependency in the model, as in PostgreSQL for `sql` and `plpgsql` bodies (P5: `reads_t()` and `reads_t2()` depend only on their namespace and language). Renaming a table that a body reads is therefore not detected. This is a documented limit.

## Decision 5 — References from schema expressions

**Positions.** Calls are resolved in:

- column defaults, inline and out-of-line;
- `CHECK` constraints, column and table level, inline and out-of-line;
- generated columns;
- index expressions and predicates;
- view and materialized view queries;
- argument defaults.

PostgreSQL records a `deptype 'n'` dependency from each of these on the function (P5: `pg_attrdef`, `pg_constraint`, the index's `pg_class` row, the view's `pg_rewrite` row and the dependent `pg_proc` row).

**Resolution.**

- **Built-in names.** The dialect gets a closed list of the names in PostgreSQL 18.7's `pg_catalog`: 2,788 distinct names, of which 2,727 are plain functions, 54 aggregates and 11 window functions (P1). A native test asserts that the list equals `pg_proc`, as `casts.ts` equals `pg_cast`.
- **Qualified call `s.f(…)`.** For `pg_catalog`, the name must be built-in. Otherwise the candidates are the functions named `f` declared in `s` whose arity accepts the call. An overload with _n_ input arguments, _d_ of them with defaults, accepts _n − d_ to _n_ arguments.
- **Unqualified call `f(…)`** (the subset's fixed `search_path` is `public`):
  - If `f` is only a built-in name, the call is a built-in. The model and the behavior are unchanged, and no dependency is recorded.
  - If `f` is only declared in `public`, the candidates are those overloads.
  - If `f` is both a built-in and a declared name, the call gives `AmbiguousFunctionCall` ("qualify it as `public.f(…)` or `pg_catalog.f(…)`"). PostgreSQL then picks by argument type, and the built-in wins on an exact match (P11: `lower('A')` is the built-in, `lower(ARRAY['A'])` is `public.lower(text[])`, `now()` stays the built-in). The model does not infer argument types (ADR 0005 Decision 4).
  - The ambiguity check considers every declaration in the document, so the result does not depend on statement order.
- **Declared earlier.** A call resolves only to functions declared earlier in document order, as PostgreSQL resolves calls when it creates the dependent object (P5). This is the order pg_dump writes, and it matches ADR 0022's `UndeclaredSequence`.
- **Several candidates.** For example, `g(1)` with `g(integer)` and `g(integer, integer DEFAULT 1)`. The model does not choose between them. The dependency records every candidate, which only makes migration ordering more conservative. Immutability (below) is required of every candidate. PostgreSQL itself may reject such a call at run time as "not unique" (P2).
- **Model value.** `toDatabaseSchema` qualifies a resolved call with its schema (`{ _tag: "FunctionCall", schema: "public", name: "f", … }`), so `f(a)` and `public.f(a)` give one model, as the `nextval` spellings do in ADR 0022. This is also the form `pg_get_expr` writes under the driver's `search_path = pg_catalog` (P5: `CHECK (public.pos(a))`, `public.seed()`, `USING btree (public.dbl(a))`). `fromDatabaseSchema` writes calls qualified. It writes a built-in call whose name is also declared as `pg_catalog.f(…)`.
- **`nextval`** keeps ADR 0022 Decision 4's special form.

**Diagnostics:**

- `UndeclaredFunction`: no candidate. The message names the call and, if any, the declared overloads of that name and a later declaration.
- `AmbiguousFunctionCall`: as above.
- `FunctionNotImmutable`: a call in an index expression, an index predicate or a generated column resolves to a candidate that is not `IMMUTABLE`. PostgreSQL rejects these (P15: "functions in index expression must be marked IMMUTABLE", "… index predicate …", "generation expression is not immutable"). PostgreSQL also accepts a non-immutable `sql` function that it can inline into an immutable expression (P6: `STABLE` `SELECT $1` in an index and a stored generated column). The model does not inline bodies (Decision 4), so it is deliberately stricter there. `CHECK` constraints and defaults accept any volatility (P6).
- `UserFunctionInVirtualColumn`: a virtual generated column calls a user function. PostgreSQL 18 rejects it (P6).
- `TriggerFunctionCall`: a `RETURNS trigger` function is called in an expression. PostgreSQL accepts it in a `CHECK` at creation and fails at the first call (P16).
- `SetReturningFunctionCall`: a set-returning function is called in a default, a `CHECK`, a generated column or an index. Hypothesis: PostgreSQL rejects these positions at creation.

**Breaking change.** Two forms that are accepted today become `UndeclaredFunction`:

- an unqualified call to a name that is neither built-in nor declared, for example `DEFAULT uuid_generate_v4()` without the extension (PGA-05 will declare extension functions);
- a qualified call to an undeclared function, for example `DEFAULT app.f()`.

The resolution slice records this under breaking changes in `libs/postgresql/DEVELOPMENT.md` and in the README.

**Dependency tracking for migrations.** `functionDependents(model)` maps each function key to the objects that call it:

- views and materialized views;
- indexes, by expression or predicate;
- `CHECK` constraints;
- column defaults;
- generated columns;
- functions, through argument defaults.

Each entry records its kind, so lowering can treat it as Decision 6 requires. Triggers join this map in PGA-07.

## Decision 6 — Migrations

**Choosing the statement for `ReplaceFunction`.** `CREATE OR REPLACE FUNCTION` is used when PostgreSQL accepts it in place:

- the same `returns`, including `setOf` and, when there are two or more, the `OUT` or `TABLE` column names and types (P7, P14);
- the same input argument names (P7: "cannot change name of input parameter");
- no input argument loses its default (P7: "cannot remove parameter defaults"). Adding or changing a default is allowed (P7).

Language, volatility, strictness, security, parallel mode, cost, configuration and body may all change in place (P14: `sql` to `plpgsql` with every attribute reset). A single `OUT` or `TABLE` column may be renamed in place (P7). Hypothesis: renaming one of several `TABLE` columns changes the row type and fails, as it does for `OUT` (P14). Any other change is a drop and a create. `CREATE OR REPLACE` resets every attribute it does not state (P14), so lowering always writes the full definition.

**Rebuilding dependents after an in-place change.** PostgreSQL neither rebuilds indexes nor rechecks constraints when a body changes:

- an index scan returned the row computed with the old body (P16: `[30]` instead of `[20]`);
- a stored generated value kept its old value (P16);
- rows that violate the `CHECK` under the new body stay in the table (P8).

An in-place change that can change results (anything except `cost`, `rows` and `parallel` alone) therefore also:

- drops and recreates every index that calls the function (phases 4 and 12, the existing `IndexChanged` path);
- drops and re-adds every `CHECK` that calls it (phases 6 and 11). Re-adding validates the existing rows, and a violation fails and rolls back the migration (P8);
- writes `ALTER COLUMN … SET EXPRESSION AS (expr)` for every stored generated column that calls it, in phase 9. This recomputes the stored values (P16).

Defaults and views read the function at run time and need nothing (P14: a view over `r()` survives the replacement).

**Drop and create**, ordered around the dependents (P5, P9: `DROP FUNCTION` fails while any dependent remains, including a stored generated column after its view, index, `CHECK` and default are gone).

ADR 0004 Decision 2, as amended by ADR 0022 Decision 5, gains phases 7c, 8c and 9b. Phases 3, 4, 6, 6a, 9, 11 and 12 gain function rules:

1. **Phase 3** (drop affected views). A view that calls a recreated or removed function joins the closure. A view's column types can change with the function's result (P9: `x` became `bigint`).
2. **Phase 4** (drop indexes). Indexes that call a recreated, removed or rebuilt function.
3. **Phase 6** (drop other constraints). `CHECK` constraints that call such functions.
4. **Phase 6a** (release), for every surviving table:
   - `ALTER COLUMN … DROP DEFAULT` for a column whose default calls a recreated function;
   - `ALTER COLUMN … SET EXPRESSION AS (NULL::type)` for a stored generated column that calls a recreated function. P9 released the dependency with `SET EXPRESSION AS (a)`. That `NULL::type` is accepted is a hypothesis that the migrations slice checks natively;
   - a column that the migration removes and whose default or generation expression calls a recreated function is dropped here rather than in phase 9.
5. **Phase 7c (new).** `DROP FUNCTION s.f(types), …` for recreated functions, dependents through argument defaults first, `RESTRICT`. It comes after phase 7, because a table dropped in phase 7 may still hold a dependent.
6. **Phase 8c (new).** `CREATE FUNCTION` for added and recreated functions, and `CREATE OR REPLACE FUNCTION` for in-place changes, ordered by argument-default dependencies. It runs before phase 9's defaults and generated columns and phase 10's tables, which may call these functions.
7. **Phase 9** (column work). `SET DEFAULT` restores the defaults released in 6a. `SET EXPRESSION AS (expr)` restores released generated columns and recomputes those of rebuilt functions.
8. **Phase 9b (new).** `DROP FUNCTION` for removed functions, dependents first, `RESTRICT`. By then, phases 3 to 9 have removed every dependent the `after` model no longer has.
9. **Phases 11 and 12** re-add the `CHECK` constraints and recreate the indexes and views dropped above, from the `after` model.

**Bodies are not checked when functions are created.** Phase 8c creates `sql` functions before phase 10 creates the tables their bodies may read. PostgreSQL validates `sql` bodies at creation when `check_function_bodies` is on, and fails on a table that does not exist yet (P10). The driver therefore adds `SET LOCAL check_function_bodies = off` to its migration transaction settings (`connection.ts:193-198`), as pg_dump does. P10 shows that it is transaction-scoped and that the function rolls back with the transaction. The cost is that a body error, such as a `plpgsql` syntax error, surfaces at the first call instead of at apply (P10 `m3`).

**Transactions (invariant 4).** Every statement above is transactional: `CREATE`, `CREATE OR REPLACE` and `DROP FUNCTION` roll back (P12). P8 replaced a body and rebuilt its index and `CHECK` in one transaction: one attempt rolled back on the violated `CHECK`, and another committed. No opt-in is needed.

**Warnings:**

- `FunctionDependentsRebuilt`, for each in-place change or recreation that rebuilds indexes, revalidates constraints or recomputes stored generated columns. It names them. A recomputation rewrites the table.
- `FunctionRecreated`, for each drop and create: "Function s.f(integer) is dropped and created: privileges, ownership and comments set outside uncutsql are lost". Grants on functions are common in pg_dump output (`graphile-starter`).

**Diagnostics.** `UnsupportedFunction` for JSON-restored models that use a form outside Decision 3: another language, a type outside the list, or a configuration other than `search_path`.

**Script format.**

- **Leading keywords.** The driver accepts `CREATE FUNCTION`, `CREATE OR REPLACE FUNCTION` and `DROP FUNCTION`. This is a contract change, recorded under the migration script format and the breaking changes of `libs/postgresql/DEVELOPMENT.md`.
- **Statement splitting.** No change is needed (`script.ts:119-126`). The migrations slice adds tests: a body with `;`, an inner `$$` inside `$function$`, and a tag that differs only in case.
- **Writing bodies.** Lowering and `fromDatabaseSchema` pick the first tag among `$$`, `$function$`, `$function1$`, `$function2$`, … whose first occurrence in `body + tag` is at the end. The body can then neither contain the tag nor end in a way that closes it early.

## Decision 7 — Driver: introspection and drift

- **Rows read.** `pg_proc` in user namespaces (`userNamespace`, `inspect.ts:28-29`), with `prokind`, `lanname`, `provolatile`, `proisstrict`, `prosecdef`, `proleakproof`, `proparallel`, `procost`, `prorows`, `proretset`, `format_type` of the result and of each `proallargtypes`/`proargtypes` entry, `proargmodes`, `proargnames`, `pronargdefaults`, `pg_get_expr(proargdefaults, 0)`, `proconfig`, `prosrc` and `prosqlbody IS NOT NULL`. Every column is shown in P2 to P4. `TABLE` columns have mode `t` (P2).
- **Refused by name**, as today's `functionKinds` does (`inspect.ts:631-635`), extended:
  - `aggregate`, `procedure` and `window function` by `prokind` (P11);
  - `function s.f in language c` for any language other than `sql` and `plpgsql`;
  - `function s.f with SQL-standard body`;
  - `leakproof function`, a `VARIADIC` or polymorphic argument, a type outside the closed list (row types, user and extension types), `event_trigger`;
  - a `proconfig` entry other than `search_path`.
- **Extension-owned functions** (`pg_depend` `deptype 'e'` on `pg_extension`). P13: `CREATE EXTENSION pgcrypto` and `citext` put 37 and 47 functions in `public`, and `plpgsql`'s own functions are in `pg_catalog`. Until PGA-02 makes introspection ignore extension-owned objects, the driver refuses them by name, once per extension: `function public.digest owned by extension pgcrypto`. They are never read as user functions. `CREATE EXTENSION` is rejected in schema files until PGA-05, so no model can declare them yet.
- **Canonical form.** `canonicalDatabaseSchema` includes functions sorted by key, with `definition` as in the model except argument defaults, which are reduced to their presence. This follows column defaults ([ADR 0004](0004-postgresql-migrations-and-driver.md), "Live introspection", item 1). `body` is kept exactly (Decision 4).
- **Catalog fingerprint.** A new `functions` entry, one row per function: schema, name, `pg_get_function_identity_arguments`, `pg_get_function_arguments`, `pg_get_function_result`, language, the attribute columns, `proconfig` and `prosrc`. Rows hold no OIDs, and the fingerprint reads with `search_path = pg_catalog` (P5: argument defaults deparse as `public.seed()`). The fingerprint thus covers the argument default expressions that the canonical model drops. Older history rows report drift in `functions` once, as for sequences in PGA-03-8.
- **Invariant 7.** The definition keys map one to one onto catalog columns (P2 to P4, P14), and the body is `prosrc` verbatim. `canonicalDatabaseSchema(toDatabaseSchema(file))` therefore equals the live canonical model. `fromDatabaseSchema` writes one spelling (Decision 3), and formatting it changes nothing, because the AST keeps what was written.
- **Drift** detects added, removed and changed functions, including a body-only change. Index and generated-value staleness (P16) is not visible in the catalog. Migrations prevent it (Decision 6).

## Decision 8 — Semantic resolution and code generation

- Column types stay the declared types. A generated column that calls a user function keeps its declared type, so function result types change nothing in column resolution.
- Views stay `unsupported` ([ADR 0005](0005-postgresql-semantic-resolution.md) Decision 4). Result types are recorded in the model for a future view resolver, but this ADR does not use them.
- A default that calls a user function is not a usable default. Its result may be NULL, and the closed list `nonNullDefaultFunctions` (`semantic/columns.ts:21-30`) stays closed. A `NOT NULL` column with such a default (`graphile-starter`'s `user_id … DEFAULT app_public.current_user_id()`) keeps `conditional` insert omission, as every non-listed call has today. `STRICT` does not make the result non-null.
- Invariant 6 does not apply: no new kind of data enters the semantic contract, and the mapper and generators do not change.
- Typed function-call helpers in Kysely or Effect SQL would be a general code generation feature, and they are not planned.

## Decision 9 — Implementation slices

Each slice is one session with green validation.

| Slice    | Scope                                                                                                                                                                                                                                                                                                                                                                                                 | Files                                                                                                                                                                                                                                                                                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PGA-06-2 | Core (Decision 1): `DatabaseFunction`, `functionKey`, decoding, `DuplicateFunction`, `UndeclaredNamespace`, the three diff changes and procedures. Named refusal in SQLite, MySQL, MariaDB and DuckDB `fromDatabaseSchema` and `planMigration`. PostgreSQL `fromDatabaseSchema` and lowering refuse functions by name until PGA-06-4 and PGA-06-6                                                     | `libs/core/src/model.ts`, `decode.ts`, `diff.ts` (`validateDatabase` and changes), `migration.ts` and their tests, `libs/core/DEVELOPMENT.md`; the model and migration entry points of `libs/sqlite`, `libs/mysql` (shared by `libs/mariadb`), `libs/duckdb` and `libs/postgresql`, with tests                                                                 |
| PGA-06-3 | Lexer and syntax (Decisions 2 and 3, without the model): the dollar-quoted token, accepted only as a body, and the reworded rejection elsewhere; the `CREATE [OR REPLACE] FUNCTION` statement member, its AST and fixed-point formatting, and every rejection by name. `toDatabaseSchema` refuses functions by name until PGA-06-4                                                                    | `libs/postgresql/src/lexer/strings.ts`, `src/tokens.ts`, `src/codecs/` (new `create-function.ts`, `schema.ts`, `type-name.ts`); codec and formatting tests; out-of-scope fixtures                                                                                                                                                                              |
| PGA-06-4 | Model (Decisions 1, 3 and 4): `toDatabaseSchema` mapping, defaults omitted, the derived `returns`, `search_path` normalization, body decoding, `DuplicateFunction` with the identical `OR REPLACE` exception, `ConflictingFunctionOptions`, `InvalidFunctionResult`, `fromDatabaseSchema` and its tag choice; the native type-modifier hypothesis; language-service outline; corpus record            | `libs/postgresql/src/model/` (new `functions.ts`), `src/database.ts`, `src/language-service.ts` (outline); `tests/native/catalog.ts` (functions in the snapshot), conformance fixtures, unit tests; `README.md`, `DEVELOPMENT.md`; [adoption record](../postgresql-adoption.md)                                                                                |
| PGA-06-5 | References (Decision 5): the built-in name list and its native equality test, resolution and qualification in every position, the six diagnostics, `functionDependents`, references in the language service; the breaking change; corpus record                                                                                                                                                       | `libs/postgresql/src/model/` (new `builtin-functions.ts`, `function-calls.ts`, `constraints.ts`, `indexes.ts`, `views.ts`), `src/database.ts`, `src/language-service.ts`; native list test, fixtures and unit tests; `README.md`, `DEVELOPMENT.md` (breaking changes); adoption record                                                                         |
| PGA-06-6 | Migrations (Decision 6): the `OR REPLACE` choice, the rebuilt dependents, phases 3, 4, 6, 6a, 7c, 8c, 9, 9b, 11 and 12, warnings, `UnsupportedFunction`; `canonicalDatabaseSchema` functions; the script keywords, splitting tests and `check_function_bodies`                                                                                                                                        | `libs/postgresql/src/migration/plan.ts`, `lower.ts`, `encode.ts`, `canonical.ts`; `libs/postgresql/DEVELOPMENT.md` (phases, script format, breaking changes), `README.md`; `libs/postgresql-driver/src/script.ts`, `connection.ts` and their tests; migration pair cases and native tests (P7, P9, P14 and P16 cases, and the `NULL::type` release hypothesis) |
| PGA-06-7 | Driver and drift (Decision 7): `pg_proc` introspection, refusals by name, extension-owned functions, canonical functions, fingerprint `functions` entry                                                                                                                                                                                                                                               | `libs/postgresql-driver/src/inspect.ts`, `catalog.ts`; driver native tests (round trip of every accepted option and quoting, drift on a body-only change and a changed attribute, extension refusal with `pgcrypto`); `libs/postgresql-driver/DEVELOPMENT.md`                                                                                                  |
| PGA-06-8 | Closure: corpus acceptance per [ADR 0019](0019-postgresql-adoption-priorities.md) Decision 4 and the roadmap acceptance. A native pair case changes a function body that a `CHECK` constraint and an index use, on seeded rows. The migration applies in one transaction, the index answers with the new body, the `CHECK` is revalidated, and a violating variant rolls back with the body unchanged | `libs/postgresql/tests/fixtures/migrations/` (new `function-body-change` cases), native migration tests; `docs/postgresql-adoption.md` milestone record; roadmap ticks                                                                                                                                                                                         |

Dependencies:

- PGA-06-3 can run alongside PGA-06-2.
- PGA-06-4 depends on PGA-06-2 and PGA-06-3.
- PGA-06-5 depends on PGA-06-4.
- PGA-06-6 depends on PGA-06-5, for `functionDependents`.
- PGA-06-7 depends on PGA-06-6, for the script keywords its native round trips apply.
- PGA-06-8 depends on PGA-06-6 and PGA-06-7.

Triggers stay in PGA-07. PGA-06 only accepts `RETURNS trigger` functions, and PGA-07 adds triggers to `functionDependents` and to the phases.

## Native probes

PostgreSQL 18.7 (`aarch64-apple-darwin`) through the repository's `embedded-postgres` harness (`libs/postgresql/tests/native/server.ts`), one fresh database per probe, as superuser. The probe scripts are not part of the repository. Their catalog queries read `pg_proc` (with `regprocedure`, `format_type`, `pg_get_expr(proargdefaults, 0)`, `pg_get_function_identity_arguments`), `pg_depend`, `pg_get_constraintdef`, `pg_get_indexdef`, `pg_get_viewdef` and `pg_get_functiondef`.

| #   | Probe                                    | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1  | Version and built-ins                    | `PostgreSQL 18.7`. `pg_catalog` has 3,403 functions with 2,788 distinct names: 2,727 functions, 54 aggregates and 11 window functions. `now`, `gen_random_uuid`, `uuidv7`, `clock_timestamp`, `date_part`, `lower` and `array_to_tsvector` are built-in. `uuid_generate_v4` is not. `check_function_bodies` is `on`.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| P2  | Overloading, identity and results        | `f(integer)`, `f(text)` and `f(INOUT a bigint)` coexist with a table `f`. `f(a integer, OUT x integer)`: "already exists with same argument types". With `g(integer)` and `g(integer, integer DEFAULT 1)`, `g(1)` is "not unique". `RETURNS TABLE (a integer, b text)` stores `record`, set-returning, modes `{t,t}`. `OUT a, OUT b … SETOF record` stores modes `{i,o,o}` and `record`. One `OUT` with `SETOF integer` stores `integer`. `RETURNS void` with an empty body is accepted. `RETURNS trigger LANGUAGE sql`: "SQL functions cannot return type trigger"; `plpgsql` is accepted. Row type `f`, `VARIADIC` and `anyelement` are accepted. A row type adds a `pg_type` dependency.                                           |
| P3  | Storage, options and quoting             | `prosrc` is the constant's value verbatim: `$body$\n  SELECT 1;\r\n$body$` keeps the newline, the CR and the spaces; `'SELECT ''it''''s'''` stores `SELECT 'it''s'`; `E'…\n'` stores a newline; `$f$ BEGIN RETURN $$a$x$$; END $f$` keeps the inner `$$…$$` and surrounding spaces. Defaults: volatile, not strict, invoker, parallel unsafe, cost 100, rows 0 (1000 when set-returning). `IMMUTABLE VOLATILE` and two `AS`: "conflicting or redundant options". Argument defaults deparse as `NULL::text, 1, 'x'::text, 1`. `pg_get_functiondef` writes `LANGUAGE sql`, then `STABLE PARALLEL SAFE STRICT SECURITY DEFINER COST 5`, then `AS $function$…$function$`. `$Tag$x$tag$Tag$` is `x$tag`. `LANGUAGE 'plpgsql'` is accepted. |
| P4  | `SET search_path` spellings              | `= app, public` and `TO 'app', 'public'` store `search_path=app, public`. `= ''` stores `search_path=""`. `"$user", public, pg_temp` stays quoted as written. `"App", 'x y'` store `"App", "x y"`. `APP` stores `app`. A missing schema is accepted. `FROM CURRENT` stores the session value. `= DEFAULT` stores nothing. Two `SET search_path`: the last wins. `SET work_mem` is stored as another `proconfig` entry.                                                                                                                                                                                                                                                                                                                |
| P5  | Dependencies and deparsing               | `deptype 'n'` on the function from the `CHECK` (`pg_constraint`), the default and the stored generated column (`pg_attrdef`), the expression and partial indexes (`pg_class`), the view (`pg_rewrite`) and an argument default (`pg_proc`). `sql` and `plpgsql` bodies that read a table record no dependency. `BEGIN ATOMIC` and `RETURN` bodies store an empty `prosrc`, a `prosqlbody`, and dependencies on the table or function they use. With `search_path = pg_catalog`, calls deparse as `public.pos(a)`, `public.seed()`, `USING btree (public.dbl(a))` and `SELECT public.dbl(a) AS x`. `DROP FUNCTION` of each: "other objects depend on it".                                                                              |
| P6  | Volatility in expressions                | A `STABLE` `sql` function `SELECT $1` (inlinable) is accepted in an index expression, an index predicate and a stored generated column. A `VIRTUAL` generated column calling an `IMMUTABLE` user function: "generation expression uses user-defined function". `CHECK` with a `VOLATILE` function and a `VOLATILE` default are accepted.                                                                                                                                                                                                                                                                                                                                                                                              |
| P7  | `CREATE OR REPLACE` limits               | Errors: a changed return type ("cannot change return type"), a renamed input argument ("cannot change name of input parameter"), a removed argument default ("cannot remove parameter defaults"), a function replaced by a procedure ("cannot change routine kind"). Accepted: a changed default value, an added default, a renamed single `TABLE` column, a renamed single `OUT` argument, `o(x integer, OUT y integer)` replaced by `o(x integer) RETURNS integer`.                                                                                                                                                                                                                                                                 |
| P8  | Body change under a `CHECK` and an index | Rows 1 to 40 with `CHECK (k(a) < 100)` and an index on `k(a)`. After `CREATE OR REPLACE` from `$1 * 2` to `$1 * 3`, the existing row 40 (now 120) stays, while a new insert of 40 violates the `CHECK`. Dropping and re-adding the `CHECK` in the same transaction fails ("violated by some row") and rolls back with the old body. Dropping the index and the `CHECK`, replacing the body with `$1 + 1`, recreating the index and re-adding the `CHECK` commits in one transaction, and the index then answers with the new body. `REINDEX` and `VALIDATE CONSTRAINT` are also transactional.                                                                                                                                        |
| P9  | Drop and create around dependents        | With a view, an index, a `CHECK`, a default and a stored generated column on `k(integer)`, `DROP FUNCTION` fails until all five are released. `ALTER COLUMN g SET EXPRESSION AS (a)` releases the generated column. Then, in one transaction: `DROP FUNCTION`, `CREATE FUNCTION k(integer) RETURNS bigint`, `SET EXPRESSION AS (k(a))`, `SET DEFAULT`, `ADD CONSTRAINT`, `CREATE INDEX` and `CREATE VIEW` commit, and the view column becomes `bigint`. `DROP EXPRESSION` makes the column ordinary: a later `SET EXPRESSION` fails ("is not a generated column"). `ALTER FUNCTION … RENAME` is followed by deparsed dependents.                                                                                                      |
| P10 | `check_function_bodies`                  | On: an `sql` body reading a missing table fails ("relation does not exist") and a `plpgsql` syntax error fails, while a `plpgsql` body reading a missing table is accepted. Off: all are created, and the `plpgsql` syntax error surfaces at the first call. `SET LOCAL check_function_bodies = off` inside a transaction works, and the function rolls back with it.                                                                                                                                                                                                                                                                                                                                                                 |
| P11 | Kinds, names and shadowing               | `prokind` is `f`, `p` (procedure) and `a` (aggregate). With `public.lower(text[])` and `public.lower(text)`, `lower('A')` is the built-in, `lower(ARRAY['A'])` is the user function, and `public.lower('A')` is the user function. A user `public.now()` does not shadow `now()`. `Mixed()` and `"Mixed"()` are two functions. `DROP FUNCTION ov` with two overloads: "not unique". `DROP FUNCTION ov(integer), ov(text)` and `ALTER FUNCTION u() OWNER TO CURRENT_USER` are accepted. `LANGUAGE c` needs a file, and `plpython3u` is not installed.                                                                                                                                                                                  |
| P12 | Transactions                             | `CREATE FUNCTION` rolled back leaves nothing. `CREATE OR REPLACE` then `DROP FUNCTION` rolled back leaves the original body.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| P13 | Extension functions                      | `CREATE EXTENSION pgcrypto` and `citext` add 37 and 47 functions in `public` with `deptype 'e'` on their extension. `plpgsql`'s 3 functions are in `pg_catalog`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| P14 | `OR REPLACE` resets and row types        | Replacing a `STABLE STRICT SECURITY DEFINER PARALLEL SAFE COST 7 SET search_path` `sql` function with a bare `plpgsql` one succeeds and resets every attribute to its default. Renaming or retyping one of two `OUT` arguments, and `RETURNS integer` to `SETOF integer`: "cannot change return type". A view over `r()` survives the replacement of `r`.                                                                                                                                                                                                                                                                                                                                                                             |
| P15 | Volatility without inlining              | A `STABLE` `plpgsql` function, or a `STABLE` `sql` function that cannot be inlined: "functions in index expression must be marked IMMUTABLE", "functions in index predicate must be marked IMMUTABLE" and "generation expression is not immutable". The `IMMUTABLE` `plpgsql` equivalents are accepted. A `CHECK` with the `STABLE` one is accepted.                                                                                                                                                                                                                                                                                                                                                                                  |
| P16 | Staleness after a body change            | 200 rows, a stored generated column and an index on `k(a)`, then `k` changed from `$1 * 2` to `$1 * 3`. For `k(a) = 60`, an index scan returns `[30]` and a sequential scan `[20]`. The stored value for `a = 10` stays 20. `REINDEX` and `SET EXPRESSION AS (k(a))` in one transaction give `[20]` and 30. `SELECT trg()` on a trigger function: "trigger functions can only be called as triggers". `CHECK (trg() IS NULL)` is accepted at creation.                                                                                                                                                                                                                                                                                |

## Consequences

- Core gains `DatabaseSchema.functions`, keyed by schema, name and signature. Existing models, snapshots and locks stay valid. Every non-PostgreSQL dialect refuses functions by name. MySQL, MariaDB and DuckDB are named as possible second consumers, not planned.
- `CREATE [OR REPLACE] FUNCTION` in `sql` and `plpgsql` stops blocking the corpus where the functions stay within Decision 3. Row types, user and extension types (`graphile-starter`, `pagila`, `hatchet`'s enums), `anyarray` and `event_trigger` remain named blockers, and the closure records what still blocks.
- Dollar-quoted strings are accepted as function bodies only.
- Calls to undeclared functions become diagnostics in every schema expression: a breaking change recorded by the resolution slice. Calls that share a built-in name with a declared function must be qualified.
- The model is stricter than PostgreSQL on non-immutable but inlinable `sql` functions in indexes and generated columns (P6).
- Migrations replace functions in place when PostgreSQL allows it, and otherwise drop and create them around their dependents, in one transaction. Indexes, `CHECK` constraints and stored generated columns that depend on a changed function are rebuilt, revalidated or recomputed, with a warning. Whitespace-only body edits also trigger this.
- The driver turns `check_function_bodies` off in migration transactions, so body errors appear at the first call.
- The PostgreSQL migration script format gains three leading keywords, and the fingerprint gains a `functions` entry. Both are recorded breaking changes for script readers and for older history rows.
- Limits:
  - bodies are opaque, so tables and functions they use are not dependencies, and renaming a table a body reads is not detected;
  - functions have no renames;
  - argument-type-based overload resolution is not modeled: ambiguous calls depend on every candidate;
  - procedures, aggregates, window functions, `VARIADIC`, polymorphic types and SQL-standard bodies stay rejected.
