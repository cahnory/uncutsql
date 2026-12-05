# ADR 0003 — PostgreSQL schema subset

**Accepted (DIA-04-1, 2026-11-29).** This ADR records the design decisions that DIA-04 needs before implementation starts. The [multi-dialect roadmap](../roadmaps/dialects.md#dia-04--representative-postgresql-schema-subset) tracks implementation status. The decisions are based on the source at `cdc0407`, [ADR 0002](0002-multi-dialect-grammar-composition.md) and the [integration-boundary audit](../dialects-audit.md#integration-boundaries). Paths are relative to the repository root. PostgreSQL behavior refers to the PostgreSQL 18 documentation ("SQL Syntax — Lexical Structure", "Operator Precedence", the `CREATE SCHEMA`/`TABLE`/`INDEX`/`VIEW` reference pages and "Appendix C. SQL Key Words").

## Context

- **Composition pattern.** ADR 0002 settled typed rule factories, one assembly per dialect, `lazy` at recursion knots, a per-assembly lexicon and lexical record, and member records with override hooks (Decisions 1–3 and 7–9). The SQLite assembly is `assemble` (`libs/sqlite/src/grammar.ts:325`). It copies its lexicon on every call (`grammar.ts:338`, `libs/sqlite/src/lexer/lexicon.ts:33-46`) and builds the lexical record once (`grammar.ts:341`).
- **Package boundaries.** A dialect depends on `@uncutsql/codec`, `@uncutsql/core` and Effect only. No family package exists before DIA-08, and PostgreSQL implements its own lexical layer, including nested block comments (ADR 0002 Decision 4, `docs/adr/0002-multi-dialect-grammar-composition.md:91-98`, and Decision 7, `:228-237`). `scripts/check-codegen-boundaries.ts:8-15` enforces the project dependencies of each package, both in its manifest and in its `src/` and `tests/` imports (`:37-50`).
- **Dialect contract.** `Dialect` (`libs/core/src/dialect.ts:9-37`) is a record of capabilities with an opaque `Ast` and `PhysicalPlan`. The CLI requires `parse`, `format`, `toDatabaseSchema`, `lowerMigration` and `encodeMigration` when it loads a dialect (`libs/cli/src/plugins.ts:56-62`). Core never interprets SQL text, type names or dialect identifiers ([audit Integration §1](../dialects-audit.md#1-the-dialect-contract)).
- **Namespaces in the model.** `TableIdentity` already has optional `catalog` and `schema` levels, normalized by the dialect (`libs/core/src/model.ts:10-15`), and `tableKey` keys on all three (`model.ts:70-71`). The model has no namespace _object_, however. `DatabaseSchema` holds only tables, triggers and views (`model.ts:64-68`), so declaring or removing an empty schema cannot be represented, compared or restored from JSON. SQLite stores its database name (`main`, `temp`) in `catalog` (`libs/sqlite/src/database.ts:44`) and refuses models that use `schema` (`database.ts:193-205`, tested in `libs/sqlite/tests/database.test.ts:81`).
- **Tooling.** The workspace runs Node ≥ 24.11 with pnpm 12.4.2 (`package.json:38`). `pnpm check` runs format, lint (including the boundary script), tests and types (`package.json:15-19`). The repository has no CI workflow files (`git ls-files` lists none), so `pnpm check` and `pnpm test`, run by contributors and by the roadmap runner, are the only gates. No container runtime or PostgreSQL binary is installed on the development machine (`which docker podman postgres` finds none).

## Decision 1 — Package layout and published entry points

New package `libs/postgresql`, published as `@uncutsql/postgresql`. Its manifest mirrors `libs/sqlite/package.json`:

- `dependencies`: `@uncutsql/codec` and `@uncutsql/core` (`workspace:*`) and `effect` at the version SQLite pins (`libs/sqlite/package.json:46-50`). There is no `@uncutsql/sqlite` dependency.
- `devDependencies`: `tsdown`, as SQLite has. The native test harness adds `embedded-postgres` and `pg` (Decision 6).
- `scripts`: `build`, `check`, `check:test` and `check:types`, identical to SQLite's (`libs/sqlite/package.json:40-45`). `check:test` runs `tests/*.test.ts`.
- `exports`: `"."` → `./src/index.ts`, `"./tokens"` → `./src/tokens.ts` and `"./package.json"`, with `publishConfig.exports` mapping each to `dist/*.js`/`dist/*.cjs`, as SQLite does (`libs/sqlite/package.json:11-38`). `tsdown.config.ts` copies SQLite's (`libs/sqlite/tsdown.config.ts:3-11`) with the entries `src/index.ts` and `src/tokens.ts`.

Entry points:

| Entry      | Content                                                                                                                                                                                                                                              | SQLite counterpart                                                                                                                                                    |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.`        | `postgresqlGrammar` and the default `grammar`, the published codecs of the default grammar (`schema`, `createSchema`, `createTable`, `createIndex`, `createView`, `expression`, `query`), the AST types, `toDatabaseSchema` and `fromDatabaseSchema` | `libs/sqlite/src/index.ts` (`toDatabaseSchema`/`fromDatabaseSchema` at `:160`)                                                                                        |
| `./tokens` | The lexical layer: `trivia`, `skipPostgresTrivia`, `lexeme`, `keyword`, `punctuation`, `identifier` and `stringValue`                                                                                                                                | `libs/sqlite/src/tokens.ts:6-18`. The SQLite driver splits scripts with `skipSqliteTrivia` (ADR 0002, `:234`), and the DIA-05 PostgreSQL driver needs the same split. |

Not mirrored:

- `./create-table` is SQLite's entry point from the foundation era (`libs/sqlite/src/create-table.ts:1`). `.` already exports everything it would hold.
- `./language-service` belongs to DIA-09.
- A `dialect` record is not exported in DIA-04. The CLI loads a dialect only if it implements `lowerMigration` and `encodeMigration` (`libs/cli/src/plugins.ts:56-62`). A record whose lowering always fails would be a loadable dialect that cannot produce a migration, which invariant 10 forbids. DIA-05 adds `src/dialect.ts`, the `dialect` export and the `official-plugins.json` entry together with lowering.

Source layout, following ADR 0002's factory pattern:

```text
libs/postgresql/
  src/
    index.ts  tokens.ts  grammar.ts       # grammar.ts: postgresqlGrammar(), the composition root
    lexer/    characters.ts keywords.ts lexicon.ts trivia.ts identifier.ts strings.ts numbers.ts operators.ts
    codecs/   type-name.ts expression/ query/ create-schema.ts create-table/ create-index.ts create-view.ts schema.ts
    database.ts                            # toDatabaseSchema / fromDatabaseSchema
    model/    identity.ts data-type.ts constraints.ts indexes.ts views.ts
  tests/      *.test.ts  fixtures/  native/server.ts  types.typecheck.ts
```

`scripts/check-codegen-boundaries.ts` gains `postgresql: ["codec", "core"]` next to `sqlite` (`:13`), as ADR 0002 Decision 4 requires. That makes any `@uncutsql/sqlite` or `@uncutsql/sqlite-driver` import or manifest entry a lint error. The script also gains one rule for this package: files under `libs/postgresql/src` must not import `pg` or `embedded-postgres`. "Dialects do not import drivers" (invariant 8) thus holds in the dialect's own source, while its tests may use a client, as SQLite's tests import `node:sqlite` directly ([audit Integration §3](../dialects-audit.md#3-the-libssqlite-driver-boundary)).

**Assembly.** `postgresqlGrammar()` takes no arguments in DIA-04 and returns a frozen record of codecs, built once per call with `lazy` at its knots (Decision 4). PostgreSQL has no derived target yet. ADR 0002 introduces override points only where a real or test dialect needs one (`docs/adr/0002-multi-dialect-grammar-composition.md:66`), so DIA-04 adds no hook. The member records (column constraints, table constraints, expression members, statement kinds) are still built as plain records inside the assembly, so that adding hooks later changes no rule factory.

## Decision 2 — Lexical layer

PostgreSQL has its own lexical layer in `libs/postgresql/src/lexer/` and its own `lexeme`/`keyword`/`punctuation` operators over its own trivia. It reuses nothing from SQLite (Decision 4 explains why). Every codec has `R = never`, as in SQLite (ADR 0002 Decision 2).

**Trivia.** `skipPostgresTrivia(source, offset)` and `trivia: Codec<void>`:

- Whitespace is PostgreSQL's scanner class: space, tab, newline, carriage return, form feed and vertical tab.
- `--` line comments run to the end of the line.
- `/* … */` block comments **nest**: `/* a /* b */ c */` is one comment. An unterminated block comment is a committed `ParseError` at its opening `/*`. SQLite's trivia does not nest, and it treats an unterminated comment as running to the end of input (`libs/sqlite/src/operators/trivia.ts:19-21`). That difference alone rules out sharing the trivia.
- Trivia encodes to the empty string, as SQLite's does (`trivia.ts:29-33`). The formatter writes canonical text, and comments are not preserved.

**Identifiers and case folding.**

- An unquoted identifier is `[A-Za-z_\u0080-￿][A-Za-z0-9_$\u0080-￿]*` (PostgreSQL treats every non-ASCII byte as a letter). The decoder **folds it to lower case at decode time**, ASCII letters only. This matches PostgreSQL's `downcase_identifier` under UTF-8 and SQLite's ASCII-only `foldIdentifier` (`libs/sqlite/src/schema-identity.ts:7-8`).
- A quoted identifier is `"…"` with `""` as the escape. Its value is kept verbatim. An empty quoted identifier is a committed error, because PostgreSQL rejects zero-length delimited identifiers. SQLite accepts it, which is one more difference from `quoted` (`libs/sqlite/src/lexer/quoted.ts:6`).
- PostgreSQL has none of SQLite's other quote forms (`` ` ``, `[…]` and string names, `libs/sqlite/src/codecs/identifier.ts:44-61`).
- `U&"…"` Unicode identifiers are out of scope and rejected.
- The AST therefore holds **semantic names**: `CREATE TABLE Foo` and `CREATE TABLE "foo"` decode to the same name, `foo`. SQLite keeps the source spelling, because SQLite names are case-insensitive. PostgreSQL cannot do that: re-quoting a bare `Foo` as `"Foo"` would change which object it names.
- **Encoding** writes a name bare when it matches `^[a-z_][a-z0-9_$]*$` and is an unreserved keyword or no keyword at all. Otherwise it double-quotes the name, doubling `"`. A bare lowercase name folds to itself, so `decode(encode(name)) === name` for every name. Encoding never relies on the context-specific keyword classes.
- Names longer than 63 bytes (`NAMEDATALEN - 1`) are rejected by `toDatabaseSchema` with a diagnostic. PostgreSQL truncates them with only a notice, and silent truncation would make model keys differ from server names.

**Lexicon.** `lexer/keywords.ts` holds PostgreSQL 18's key words (Appendix C, `kwlist.h`) as frozen word arrays, one per category: reserved, type/function-name, column-name and unreserved. `lexer/lexicon.ts` defines `PostgresLexicon` with one `ReadonlySet` per category. The assembly copies it into private sets, following the pattern of `copyLexicon`/`freezeLexicon` (`libs/sqlite/src/lexer/lexicon.ts:33-46`) but with its own type. Bare names follow PostgreSQL's grammar classes:

- object and column names accept `ColId` (unreserved or column-name keywords);
- function names accept `type_function_name` (unreserved or type/function-name keywords);
- labels after `AS` accept every keyword (`ColLabel`).

**String constants.**

- Standard strings are `'…'` with `''` as the escape.
- Escape strings are `E'…'`, with `\b \f \n \r \t \\ \' \ooo \xhh \uXXXX \UXXXXXXXX`.
- Both decode to their value, and encoding always writes a standard string. This assumes `standard_conforming_strings = on`, PostgreSQL's default since 9.1 and the setting of the pinned server (Decision 6).
- Out of scope and rejected: adjacent-literal concatenation across a newline, `U&'…'`, and bit strings `B'…'`/`X'…'`.

**Dollar-quoted strings are out of scope.** No statement in the subset needs them: they matter for function and procedure bodies, and `CREATE FUNCTION` is out of scope (Decision 3). A `$` at the start of a token is a committed error ("dollar-quoted strings are not supported"). Inside an identifier, `$` remains an ordinary identifier character. When `CREATE FUNCTION` is scoped, dollar quoting joins the lexer and `skipPostgresTrivia` in the same task. The DIA-05 driver must still split statements correctly around dollar quotes that the server accepts outside our grammar.

**Numbers and operators.**

- Numeric constants are decimal integers, decimals and exponents. Out of scope and rejected: PostgreSQL 16's `0x`/`0o`/`0b` integers and `_` digit separators.
- Operator tokens follow PostgreSQL's lexing rule. The scanner reads the longest run of `+ - * / < > = ~ ! @ # % ^ & | \` ?`, stops before `--`or`/*`, and drops a trailing `+`or`-`unless the run contains one of`~ ! @ # % ^ & | \` ?`. The grammar then matches the token against the subset's operator table (Decision 4). So `a<-1`reads as`a < -1`, and an unknown operator such as `@>` is rejected with a precise error instead of being split.
- `::` is a punctuation token (the cast). `$n` parameters do not occur in DDL and are rejected.

## Decision 3 — The bounded subset

A schema document is a sequence of statements separated by `;`, with an optional final `;` and empty statements, as in SQLite's `schema`. Every in-scope form is parsed, formatted, mapped to the model (Decision 5) and verified natively (Decision 6). Every out-of-scope form below is rejected with a parse error or a `toDatabaseSchema` diagnostic, never accepted and dropped.

**CREATE SCHEMA.** `CREATE SCHEMA [IF NOT EXISTS] name`.

- `public` is predefined (Decision 5). `CREATE SCHEMA public` gets a diagnostic, because it fails on a fresh database. `CREATE SCHEMA IF NOT EXISTS public` is accepted and adds nothing to the model.
- Names starting with `pg_`, and `information_schema`, get a diagnostic.
- Out: `AUTHORIZATION` (roles are server state), schema elements (`CREATE SCHEMA s CREATE TABLE …`).

**CREATE TABLE.** `CREATE TABLE [IF NOT EXISTS] [schema.]name ( element [, …] )`, where an element is a column definition or a table constraint. An empty list `()` is allowed.

- An unqualified name resolves to `public`. The subset fixes `search_path` to PostgreSQL's default (`"$user", public`, and no `$user` schema exists), because `SET` statements are out of scope.
- `IF NOT EXISTS` is parsed and formatted but has no model meaning, as in SQLite (`libs/sqlite/src/database.ts:222`).
- Out: `TEMPORARY`/`UNLOGGED`, `LIKE`, `INHERITS`, `PARTITION BY`/`PARTITION OF`, `OF type`, `USING method`, `WITH (…)` storage parameters, `ON COMMIT`, `TABLESPACE`, and three-part names.

**Column definition.** `name type [COLLATE collation] [column_constraint …]`. Column constraints, each with an optional `CONSTRAINT name`:

- `NOT NULL` and `NULL`.
- `CHECK (expr)`.
- `DEFAULT b_expr`. Decision 4 explains the restricted expression.
- `GENERATED ALWAYS AS (expr) STORED | VIRTUAL`. A missing keyword decodes as `VIRTUAL`, PostgreSQL 18's default, and the formatter always writes the keyword.
- `GENERATED ALWAYS | BY DEFAULT AS IDENTITY [( sequence_option … )]`, with the options `START [WITH] n`, `INCREMENT [BY] n`, `MINVALUE n | NO MINVALUE`, `MAXVALUE n | NO MAXVALUE`, `CACHE n` and `[NO] CYCLE`.
- `UNIQUE [NULLS [NOT] DISTINCT]` and `PRIMARY KEY`.
- `REFERENCES [schema.]table [(column)] [MATCH FULL | MATCH SIMPLE] [ON DELETE action] [ON UPDATE action]`, where the action is `NO ACTION`, `RESTRICT`, `CASCADE`, `SET NULL` or `SET DEFAULT`.
- `[NOT] DEFERRABLE` and `INITIALLY DEFERRED | IMMEDIATE` after `UNIQUE`, `PRIMARY KEY` and `REFERENCES`.

Out: `NO INHERIT`, `NOT VALID`, `[NOT] ENFORCED`, `SEQUENCE NAME`/`AS type`/`OWNED BY` identity options, index parameters (`INCLUDE`, `WITH`, `USING INDEX TABLESPACE`), column lists in `SET NULL (…)`/`SET DEFAULT (…)`, `MATCH PARTIAL`, `STORAGE` and `COMPRESSION`.

**Table constraints**, each with an optional `CONSTRAINT name`: `CHECK (expr)`, `UNIQUE [NULLS [NOT] DISTINCT] (columns)`, `PRIMARY KEY (columns)` and `FOREIGN KEY (columns) REFERENCES [schema.]table [(columns)]` with the same match, action and deferrability clauses. Out: `EXCLUDE`, table-level `NOT NULL column` (PostgreSQL 18), `WITHOUT OVERLAPS`/`PERIOD`, `NO INHERIT`, `NOT VALID` and `[NOT] ENFORCED`.

**Types.** A closed list of built-in spellings. Unlike SQLite's open type grammar (`libs/sqlite/src/codecs/type-name.ts:26`, "not a whitelist"), PostgreSQL resolves type names against its catalog, and canonical model types need the alias table.

| Canonical model name (`format_type`)                      | Accepted spellings                                                                                                      | Parameters               |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `smallint`, `integer`, `bigint`                           | `int2`; `int`, `int4`; `int8`                                                                                           | none                     |
| `real`, `double precision`                                | `float4`; `float8`; `float(p)` → `real` for p ≤ 24, `double precision` for 25–53, and bare `float` → `double precision` | none after normalization |
| `numeric`                                                 | `decimal`                                                                                                               | `(p)` or `(p, s)`        |
| `boolean`                                                 | `bool`                                                                                                                  | none                     |
| `text`, `bytea`, `uuid`, `json`, `jsonb`, `date`          |                                                                                                                         | none                     |
| `character varying`, `character`                          | `varchar`; `char`, `bpchar`                                                                                             | `(n)`                    |
| `time without time zone`, `time with time zone`           | `time`; `timetz`                                                                                                        | `(p)`                    |
| `timestamp without time zone`, `timestamp with time zone` | `timestamp`; `timestamptz`                                                                                              | `(p)`                    |
| `interval`                                                |                                                                                                                         | `(p)`; fields are out    |

- **Arrays are in scope**: `T[]`, `T[n]` (repeated for more dimensions), `T ARRAY` and `T ARRAY[n]`. The AST keeps each dimension with its optional size. The model keeps the dimension count and drops the sizes, which PostgreSQL ignores.
- Out: `serial`/`smallserial`/`bigserial` (implicit sequences, see below), user-defined types, domains, enums, ranges, `money`, network, geometric, bit-string, text-search, `xml` and `oid`-family types, `interval` fields, and schema-qualified or quoted type names.

**CREATE INDEX.** `CREATE [UNIQUE] INDEX [IF NOT EXISTS] name ON [schema.]table ( term [, …] ) [WHERE predicate]`, where a term is `column | (expr) | function_call`, followed by `[COLLATE collation] [ASC | DESC] [NULLS FIRST | LAST]`.

- The name is required: PostgreSQL-generated names are server-derived, and the model needs a stable key (`libs/core/src/model.ts:29`).
- The index lives in its table's schema, and PostgreSQL forbids qualifying its name.
- Out: `CONCURRENTLY`, `ONLY`, `USING method`, operator classes, `INCLUDE`, `NULLS [NOT] DISTINCT`, `WITH (…)` and `TABLESPACE`. `USING` and `NULLS NOT DISTINCT` are left out because `DatabaseIndex` has no field for index-level options (`libs/core/src/model.ts:30-36`), and `decodeDatabaseSchema` rejects unknown fields (`libs/core/src/decode.ts:91-101`). They become a candidate for a general `options` field on indexes once a second dialect needs one.

**Identity columns, not sequences.** The roadmap allows "sequences or identity columns". DIA-04 takes identity columns:

- They are SQL-standard, belong to their column, and are visible in `pg_attribute.attidentity`. A standalone `CREATE SEQUENCE` would add an object kind that core does not model, which means a second core extension.
- `serial` creates a sequence with a derived name and a hidden dependency, which is hostile to declarative migrations.

`CREATE SEQUENCE`, `serial` and `nextval` defaults that refer to undeclared sequences are out of scope.

**Views: in scope, as the last grammar slice.** `CREATE VIEW [schema.]name [(columns)] AS query`.

- Core already models views (`libs/core/src/model.ts:48-53`), and SQLite supports them, so views exercise the namespace extension on a second object kind.
- Out: `OR REPLACE`, `TEMPORARY`, `RECURSIVE`, `WITH (…)`, `WITH [CASCADED | LOCAL] CHECK OPTION` and materialized views.
- The query subset is listed in Decision 4.
- If the views slice (slice 10) does not fit in one session, views move to a follow-up task. No earlier slice depends on views.

**Out of scope for DIA-04, explicitly.**

- All `ALTER`, `DROP`, `COMMENT ON`, `GRANT`/`REVOKE`, `SET` and DML statements.
- `CREATE SEQUENCE`, `TYPE`, `DOMAIN`, `EXTENSION`, `FUNCTION`, `PROCEDURE`, `TRIGGER`, `RULE`, `POLICY`, `MATERIALIZED VIEW` and `TABLESPACE`.
- Partitioning, inheritance, row-level security, ownership, storage parameters, collations as objects, `search_path` changes and three-part names.
- Cross-namespace moves (`ALTER TABLE … SET SCHEMA`). These are migration concerns for DIA-05 and later.

## Decision 4 — Expression and query scope; precedence and recursion

**Expressions needed by DEFAULT, CHECK, generated columns, index terms, index predicates and views.**

- Literals: numeric, string (`'…'`, `E'…'`), `TRUE`/`FALSE`/`NULL`, and typed literals `type 'text'` for the types of Decision 3 (`DATE '2026-01-01'`, `INTERVAL '1 day'`).
- Column references: `column`, `table.column`, `schema.table.column`.
- Function calls `[schema.]name(args)`, including `count(*)` and `DISTINCT` arguments for views, plus `COALESCE`, `NULLIF`, `GREATEST` and `LEAST`.
- SQL value functions without parentheses: `CURRENT_DATE`, `CURRENT_TIME`, `CURRENT_TIMESTAMP`, `LOCALTIME`, `LOCALTIMESTAMP`, `CURRENT_USER`, `SESSION_USER` and `CURRENT_SCHEMA`.
- Casts: `expr::type` and `CAST(expr AS type)`.
- Operators: unary `+`, `-` and `NOT`; binary `^`, `*`, `/`, `%`, `+`, `-`, `||`, `=`, `<>`, `!=`, `<`, `>`, `<=`, `>=`, `AND` and `OR`.
- Predicates: `IS [NOT] NULL`, `IS [NOT] TRUE`/`FALSE`, `IS [NOT] DISTINCT FROM`, `[NOT] BETWEEN`, `[NOT] IN (list)` and `[NOT] LIKE | ILIKE … [ESCAPE …]`.
- Simple and searched `CASE`, `expr COLLATE collation`, `ARRAY[…]` constructors and parenthesized expressions.
- Out: subqueries (`EXISTS`, `IN (SELECT …)`, scalar subqueries), row constructors, array subscripts, `ANY`/`ALL`/`SOME`, `BETWEEN SYMMETRIC`, `SIMILAR TO`, regex and JSON/JSONB operators, `ISNULL`/`NOTNULL`, `AT TIME ZONE`, `EXTRACT`/`POSITION`/`SUBSTRING … FROM`/`TRIM` syntax, aggregate `ORDER BY`/`FILTER`, window functions and parameters.

PostgreSQL rejects subqueries in CHECK constraints, defaults, generated columns and index expressions and predicates. A subquery-free expression is therefore complete for the DDL positions, and only views could use one. DIA-04 leaves subqueries out of views too, which keeps expression → query recursion out of this task (see Recursion below).

**DEFAULT reads `b_expr`.** PostgreSQL's column `DEFAULT` takes the restricted `b_expr`, so that `DEFAULT 1 NOT NULL` ends the default before `NOT NULL`. The DEFAULT member therefore reads the expression at the precedence just above the boolean and predicate levels. `AND`, `OR`, `NOT`, `IS`, `IN`, `BETWEEN` and `LIKE` need parentheses, and the encoder parenthesizes any DEFAULT expression whose top node is outside `b_expr`. CHECK, generated columns and index predicates read the full expression inside their mandatory parentheses.

**Queries, used only by views.**

- One `SELECT [ALL | DISTINCT]` core with result columns (`expr [[AS] label]`, `*`, `table.*`).
- `FROM` over `[schema.]table [[AS] alias]`, with `[INNER] | LEFT | RIGHT | FULL [OUTER] JOIN … ON expr | USING (columns)` and `CROSS JOIN`.
- `WHERE`, `GROUP BY` expressions and `HAVING`.
- Compound `UNION | INTERSECT | EXCEPT [ALL]` over cores, followed by `ORDER BY expr [ASC | DESC] [NULLS FIRST | LAST]`, `LIMIT n` and `OFFSET n`.
- Out: `WITH`, `VALUES`, derived tables, `LATERAL`, `DISTINCT ON`, `WINDOW`, `FETCH FIRST`, locking clauses, `TABLESAMPLE`, `GROUPING SETS` and parenthesized compound operands.

**Precedence: reimplemented, not copied.** PostgreSQL's operator precedence, from highest to lowest:

1. `.`
2. `::`
3. `[ ]`
4. unary `+` and `-`
5. `COLLATE`
6. `AT`
7. `^`
8. `*`, `/` and `%`
9. binary `+` and `-`
10. any other operator, including `||`
11. `BETWEEN`, `IN`, `LIKE`, `ILIKE` and `SIMILAR`
12. `<`, `>`, `=`, `<=`, `>=` and `<>`
13. `IS`, `ISNULL` and `NOTNULL`
14. `NOT`
15. `AND`
16. `OR`

SQLite's table differs at several points. `||` binds tightest of all binary operators (90), `IS` shares the level of `=` (40), and comparisons sit above equality (`libs/sqlite/src/codecs/expression/operators.ts:19-45`). The tables are not "genuinely identical" (roadmap), so nothing is reused.

The PostgreSQL package also cannot import SQLite's machinery (Decision 1). `expressionFamily` (`libs/sqlite/src/codecs/expression/expression-rule.ts:80`) reads SQLite's `trivia` constant (`:6`, `:103`) and has a built-in COLLATE step (`:215`), so it is not dialect-neutral either. Copying it would create the synchronized fork that invariant 2 forbids.

PostgreSQL therefore **reimplements the same pattern** in `codecs/expression/`:

- an expression factory over a member record in which each member carries its precedence and binding as data (the shape of `ExpressionMember`/`InfixMember`, `libs/sqlite/src/codecs/expression/members.ts:51,75`, which ADR 0002 Decision 2 requires so that tag dispatch stays total);
- one codec per precedence, memoized inside the assembly, like `memoizeByPrecedence` (`operators.ts:53`);
- encoding that parenthesizes by comparing precedences from the same table.

**Recursion.**

- Expression self-recursion (parentheses, function arguments, `CASE`, `CAST`, `ARRAY[…]`) goes through the per-precedence memo. Members that need the whole expression receive it through `lazy` (`libs/codec/src/model.ts:133`), tied once in `postgresqlGrammar()` and never inside a `decode`/`encode` callback (ADR 0002 Decision 3).
- Queries take the expression as a parameter. Since the subset has no subquery, the expression never refers to the query, and there is no expression ↔ query knot in DIA-04.
- The expression factory still takes its subquery-dependent members from a record, so the task that adds subqueries ties the knot with `lazy` exactly as SQLite does (ADR 0002 Decision 3, `docs/adr/0002-multi-dialect-grammar-composition.md:84`) without reshaping the factory.

**What is reused, exactly.**

- From `@uncutsql/codec`: `make`, `read`, `parseError`, `mergeErrors`, `EncodeError`, `lazy`, `document`, `observe` and the combinators (`taggedUnion`, `located`, `alternatives` and the rest) (`libs/codec/src/index.ts:1-6`).
- From `@uncutsql/core`: the model types, `validateDatabase`, `SchemaDiffError` and, in tests, `decodeDatabaseSchema`, `diffDatabases` and `planDatabaseMigration`.
- From SQLite: **no code**. The reused design is ADR 0002's pattern: factories, one assembly, member records with precedence data, a per-assembly frozen lexicon, `lazy` at knots, and the conformance harness layout of Decision 7.
- Helpers written again in the PostgreSQL package are extraction candidates for DIA-08: delimited-token scanning (`libs/sqlite/src/lexer/quoted.ts:6`), the precedence memo (`operators.ts:53`), frozen-set construction (`libs/sqlite/src/lexer/lexicon.ts:13-23`) and the conformance helpers. DIA-08 compares the two implementations and extracts only what is identical. Until then the PostgreSQL copies are independent and carry no obligation to stay in sync.

## Decision 5 — Core extension: namespaces

**Model** (`libs/core/src/model.ts`):

```ts
/** A container of named objects one level below an optional catalog. Keys are already normalized by the dialect. */
export interface NamespaceIdentity {
  readonly catalog?: string;
  readonly name: string;
}

export interface DatabaseNamespace {
  readonly identity: NamespaceIdentity;
  readonly name: string;
  /** Namespaced keys retain vendor-specific features without teaching core their meaning. */
  readonly options: { readonly [key: string]: SchemaValue };
}

export interface DatabaseSchema {
  readonly namespaces?: readonly DatabaseNamespace[];
  readonly tables: readonly DatabaseTable[];
  readonly triggers?: readonly DatabaseTrigger[];
  readonly views?: readonly DatabaseView[];
}

export const namespaceKey = (namespace: NamespaceIdentity): string =>
  JSON.stringify([namespace.catalog ?? null, namespace.name]);

/** The namespace that contains an object, or undefined when its identity has no schema level. */
export const namespaceOf = (identity: TableIdentity): NamespaceIdentity | undefined => …;
```

- The shape follows `DatabaseTable`: an identity normalized by the dialect, a declared `name` and an `options` map with namespaced keys (`model.ts:38-46`). It relies on the existing `schema` level of `TableIdentity` (`model.ts:10-15`). An object belongs to `{ catalog: identity.catalog, name: identity.schema }` when `identity.schema` is set.
- Core learns no PostgreSQL concept: no `public`, no `search_path`, no `pg_` prefix and no case folding. The SQL standard, PostgreSQL, MySQL (where schema means database), DuckDB and SQL Server all have a container level at this position. Which objects need one, and what is predefined, is dialect knowledge carried in names and `options`.

**Validation** (`validateDatabase`, `libs/core/src/diff.ts:105-186`):

- `DuplicateNamespace` when two namespaces share a `namespaceKey`.
- `UndeclaredNamespace`, only when `database.namespaces` is present, for every table, view and trigger whose `namespaceOf(identity)` is not declared, and for every trigger whose target's namespace is not declared. A model that declares namespaces must declare all of them. A model that omits the field opts out, which keeps every existing model valid.
- Both diagnostics reuse `DiffDiagnostic` unchanged (`diff.ts:16-23`). `table` holds the offending object's identity, as the view and trigger diagnostics already do (`diff.ts:162-167,176-181`). For `DuplicateNamespace` it holds `{ catalog?, name }` of the namespace.
- PostgreSQL relations share one name space per schema (tables, views and indexes in `pg_class`). That rule is not general, so the PostgreSQL `toDatabaseSchema` checks it and core does not.

**JSON snapshot format** (`decodeDatabaseSchema`, `libs/core/src/decode.ts:144-164`):

- The `$database` field list (`:154`) adds an optional `namespaces` array.
- Each entry allows exactly `identity`, `name` and `options`. `identity` allows `catalog` and `name`, both strings. `options` goes through the existing `properties` validation (`decode.ts:73-76`).
- The CLI lock embeds the model and decodes it with `decodeDatabaseSchema`, then `validateDatabase` (`libs/cli/src/lock.ts:89-98`). The lock format version therefore stays 2.

**Compatibility with SQLite snapshots.**

- Existing SQLite snapshots have no `namespaces` field, so they decode, validate and diff exactly as before. Absent means "not declared", and no namespace check runs.
- SQLite's `toDatabaseSchema` is unchanged and never emits `namespaces`. Its output, snapshots and diffs stay byte-identical.
- SQLite's `fromDatabaseSchema` and `lowerMigration` reject a model with a non-empty `namespaces` array, or a namespace procedure, with `EncodeError`/`MigrationPlanError`. This matches how SQLite already refuses `schema`-qualified identities and unknown options (`libs/sqlite/src/database.ts:193-205`, `libs/sqlite/tests/database.test.ts:78-93`). The rejection is required: SQLite lowering treats every procedure that is neither a view nor a trigger procedure as a table procedure (`libs/sqlite/src/migration.ts:328`) and would otherwise fail with a defect. It affects only models that SQLite could never produce, so behavior for every SQLite-produced model is unchanged (invariant 10).
- Older uncutsql versions reject a snapshot that contains `namespaces` with "expected a recognized field" (`decode.ts:25-31`). That is the intended failure for a model they cannot represent.

**Diff** (`libs/core/src/diff.ts`):

```ts
export type NamespaceChange =
  | { readonly _tag: "NamespaceAdded" | "NamespaceRemoved"; readonly namespace: DatabaseNamespace }
  | {
      readonly _tag: "NamespaceChanged";
      readonly after: DatabaseNamespace;
      readonly before: DatabaseNamespace;
    };
// DatabaseDiff.changes: readonly (NamespaceChange | TableChange | ViewChange | TriggerChange)[]
```

- `diffDatabases` (`diff.ts:266-344`) compares namespaces by `namespaceKey` first, with an absent field treated as empty, and compares `options` with `schemaValueEqual`. A namespace change lists the namespace only, never the objects inside it, which keep their own changes.
- Namespace renames are not detected in DIA-04. A renamed namespace appears as removed plus added, and its tables as removed plus added, which go through the existing table decisions. Rename candidates are already limited to the same catalog and schema (`libs/core/src/decisions.ts:44-50`).

**Decisions** (`libs/core/src/decisions.ts`): no change in behavior. Questions are asked only for `TableRemoved` and `ColumnRemoved` (`:44-78`). Other changes pass through (`:189-196`, and the `!("changes" in change)` branch at `:312-320`). Removing a namespace destroys no data by itself, and the objects inside it are removed through their own decisions.

**Plan** (`libs/core/src/migration.ts`):

- `MigrationProcedure` (`:10-22`) gains `{ _tag: "CreateNamespace" | "DropNamespace"; namespace }` and `{ _tag: "AlterNamespace"; after; before }`.
- `planDatabaseMigration` (`:29-60`) maps the three changes to them. `planDownMigration` (`:63-119`) swaps `Create` and `Drop` and swaps `Alter`.
- Procedures remain logical and unordered (`migration.ts:9`). Creating namespaces before their objects and dropping them afterward is the PostgreSQL lowering's job in DIA-05.

**CLI** (`libs/cli/src/apply.ts:114-124`): the drift description picks an identity by probing `table`, `view` and `trigger`, then falls back to `change.after.identity`. It gains a `"namespace" in change` case, so `NamespaceAdded`/`NamespaceRemoved` drift is described instead of failing.

**How PostgreSQL fills it (DIA-04 `toDatabaseSchema`).**

- `catalog` is always omitted, because a PostgreSQL connection sees one database. `schema` is the namespace and `name` the folded or quoted semantic name. Unqualified objects resolve to `public`.
- `namespaces` always contains `public` with `options: { "postgresql:predefined": true }`, plus one entry per `CREATE SCHEMA`.
- `fromDatabaseSchema` writes no `CREATE SCHEMA` for a predefined namespace and qualifies every object name. DIA-05 lowering skips predefined namespaces in the same way.
- Column `dataType` is `{ name, modifiers?, dimensions? }`, with the canonical names of Decision 3.
- Constraints use `kind` from the AST tag with semantic `properties`, as SQLite's `constraint` helper does (`libs/sqlite/src/database.ts:18-26`). Identity columns are the column constraint `Identity`, with `generation` and the sequence options.
- Indexes use `key` = the folded index name and semantic `terms`/`where`. A view's `query` is the semantic value of its query AST.

**Files touched by the core slice:** `libs/core/src/model.ts`, `decode.ts`, `diff.ts` and `migration.ts`, with `libs/core/tests` (model, decode, diff, migration); `libs/sqlite/src/database.ts`, `migration.ts` and `tests/database.test.ts` (rejection only); `libs/cli/src/apply.ts` and its test. `libs/core/src/index.ts` already re-exports everything in `model.ts`, `diff.ts` and `migration.ts` (`:1-3`). `dialect.ts`, `decisions.ts` and `semantic.ts` do not change. The semantic and codegen relation identity already allows `schema` (`libs/core/src/codegen-validation.ts:19-23`). Whether generators qualify names by namespace is DIA-06's concern.

## Decision 6 — Native PostgreSQL tests

**Pinned version: PostgreSQL 18.7**, provisioned by **embedded binaries**: the npm package `embedded-postgres` at the exact version `18.7.0-beta.19` and `pg` (the client used by tests only) at `8.23.1`, both exact `devDependencies` of `libs/postgresql`.

- `embedded-postgres` installs the official PostgreSQL server build for the current platform as an optional dependency (`@embedded-postgres/<os>-<cpu>@18.7.0-beta.19`, available for macOS arm64/x64, Linux x64/arm64 and Windows x64). Its version encodes the server version, and `pnpm-lock.yaml` pins the resolved platform packages. `-beta` is the wrapper's release label, not the server's.
- A container was rejected because the repository has no CI configuration to declare a service in, and the development machine has no container runtime (Context). An embedded binary installs through `pnpm install`, the only provisioning step the gates run.
- A WASM build (PGlite) was rejected because it is not a native server, and it runs single-user without the client protocol that the DIA-05 driver will use.
- The platform packages run a `postinstall` script (`hydrate-symlinks.js`). pnpm 12 runs dependency build scripts only when they are allowlisted, and `pnpm-workspace.yaml` has no allowlist today (`pnpm-workspace.yaml:1-4`). The native-harness slice adds the platform packages to pnpm 12's build allowlist in `pnpm-workspace.yaml`.

**Server lifecycle** (`libs/postgresql/tests/native/server.ts`, test-only):

- One cluster per test process. `initdb` runs in a fresh directory under `os.tmpdir()`, with UTF-8 encoding, the `C` locale and `trust` authentication. The cluster listens only on a Unix socket in that directory (`listen_addresses = ''`), so tests open no TCP port and never touch a developer's server. It stops and its directory is deleted in `after`.
- Each test runs in a fresh database created from `template0`, so tests are isolated and the cluster is started once.
- `node --test` runs each file in its own process, so all native checks live in **one file, `tests/native.test.ts`**, to start one cluster per run. Startup is expected to take a few seconds. The slice records the measured time.
- The first test asserts `current_setting('server_version_num') = '180007'`. Upgrading means changing the pin and this constant together.

**Amended (2026-12-05).** A package whose native checks span several test files (`libs/postgresql-driver`, `apps/demo`) starts one cluster for the whole run in `node --test --test-global-setup=tests/global-setup.ts`, which hands it to every test process as `UNCUTSQL_POSTGRES_URL`. Each check still runs in its own database, named after its process, so the files still run in parallel, and the number of servers no longer grows with them. A server that cannot start fails the run in the global setup, before any test. Every cluster start first stops the servers of test processes that were killed, removes their directories, and on macOS removes their unattached System V shared memory segments, of which macOS allows 32.

**When the server is unavailable, tests fail; they never skip silently.** The server is a pinned dev dependency, so a missing binary or a failed `initdb` is a broken install, and the native test fails with the underlying error and the remedy (`pnpm install`, build allowlist). Two explicit environment switches exist:

- `UNCUTSQL_POSTGRES_URL=postgres://…` uses an external server instead of the embedded one, for example a future CI service container running `postgres:18.7`. The version assertion still applies, so a mismatched server fails.
- `UNCUTSQL_POSTGRES=off` marks the native tests as skipped, with that reason shown by the test reporter. It exists for contributors on a platform without a binary. The runner and the release checks never set it.

If the native-harness slice finds that the embedded server cannot run in the project's environment, it returns `rescope`, and this ADR is revised to use `UNCUTSQL_POSTGRES_URL` with a container as the default. The fallback is not WASM.

**What DIA-04 verifies natively** (`tests/native.test.ts`):

1. **Version.** The pinned server version, as above.
2. **Acceptance oracle.** Every accepted schema fixture (`tests/fixtures/schema/valid/*.sql`) executes without error on a fresh database. Rejected fixtures are split in two directories. Those under `rejected/invalid/` must also be rejected by PostgreSQL. Those under `rejected/out-of-scope/` must be **accepted by PostgreSQL** and rejected by our parser, so the out-of-scope list of Decision 3 is executable and cannot drift.
3. **Formatting fidelity.** The original fixture and `format(parse(fixture))` run in two fresh databases, and their catalog snapshots are equal. This is the PostgreSQL counterpart of comparing two native SQLite databases (`libs/sqlite/tests/sqlite.test.ts:36-55`). The catalog snapshot query lives in `tests/native/catalog.ts`, not in `src`, because live introspection belongs to the DIA-05 driver. It reads:
   - schemas from `pg_namespace`, excluding `pg_*` and `information_schema`;
   - columns, in order, with `format_type(atttypid, atttypmod)`, `attnotnull`, `attidentity`, `attgenerated`, the collation and `pg_get_expr` of the default;
   - identity sequence parameters from `pg_sequence`;
   - constraints with their names and `pg_get_constraintdef`;
   - indexes with `pg_get_indexdef`;
   - views with their columns and `pg_get_viewdef`.
4. **Model fidelity.** `fromDatabaseSchema(JSON.parse(JSON.stringify(toDatabaseSchema(ast))))` is formatted and executed, and its catalog snapshot equals the original's.

**Left to DIA-05:** lowering and executing migrations (granular `ALTER`, transactional DDL, dependency ordering), introspecting a live database into a `DatabaseSchema`, drift detection and the driver package. DIA-05 reuses `tests/native/server.ts` until its driver package has its own harness, and DIA-08 decides whether to share it.

## Decision 7 — Conformance harness

`libs/postgresql/tests/conformance.test.ts` applies ADR 0002 Decision 5 (`docs/adr/0002-multi-dialect-grammar-composition.md:100-108`), with the structure of `libs/sqlite/tests/conformance.test.ts`, written for this package without importing anything from SQLite or its tests. The boundary script forbids that import (Decision 1).

1. **Every rule has fixtures.** `rulesOf(postgresqlGrammar())` enumerates the frozen record and its nested member records, as `rulesOf`/`coverage` do (`libs/sqlite/tests/conformance.test.ts:181,228`). It fails when a rule has no fixture, or when a fixture names no rule. A self-test of the harness mirrors `:665`. Each rule needs at least one accepted and one rejected input.
2. **Round-trip symmetry.** For each accepted fixture: `decode → encode → decode` equality, and `format(parse(format(x))) === format(x)`.
3. **JSON restoration of the AST.** `JSON.parse(JSON.stringify(ast))` encodes to the same text.
4. **Model chain.** For every schema fixture: `toDatabaseSchema → JSON → decodeDatabaseSchema → fromDatabaseSchema → toDatabaseSchema` returns an equal model. `diffDatabases(model, restored)` is empty, and `planDatabaseMigration` of that diff has no procedures. This is the chain of ADR 0002 Decision 5 point 2 and `libs/sqlite/tests/database.test.ts:48-54`, extended with the namespace field.
5. **Independence.** Two `postgresqlGrammar()` instances are built after a snapshot of the corpus output. Interleaved parses and formats give byte-identical output, the records are frozen, and the exported word lists are unchanged before and after, mirroring the snapshot pattern of `:114,124-125` and the coexistence test at `:937`. Coexistence with SQLite in one process cannot be tested from this package without a forbidden dependency. It is DIA-08's shared-suite item.
6. **Compile-only checks** in `tests/types.typecheck.ts`: the published codecs have the documented AST types, and tag dispatch is total (a member without precedence data fails to compile).

The native checks of Decision 6 read the same fixture directories, so one corpus drives syntax, model and server verification. DIA-08 compares this file with SQLite's and extracts a shared suite only where they are identical.

## Decision 8 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. It updates the DIA-04 roadmap status and the package README checklist, which follows the format of `libs/sqlite/README.md:6-25`. Paths are relative to `libs/postgresql` unless stated otherwise.

1. **Package scaffold and trivia.** Files: `package.json` (Decision 1, without the native dev dependencies), `tsconfig.json` (as `libs/sqlite/tsconfig.json`), `tsdown.config.ts`, `README.md`, `src/index.ts`, `src/tokens.ts`, `src/lexer/trivia.ts`, `src/lexer/characters.ts`; `scripts/check-codegen-boundaries.ts` (`postgresql: ["codec", "core"]` and the `src` import ban); `pnpm-lock.yaml`. Tests: `tests/trivia.test.ts` covers whitespace classes, line comments, nested and unterminated block comments, and `skipPostgresTrivia` offsets. `tests/package.test.ts` checks that the manifest dependencies are exactly codec, core and effect, and that both entry points import.
2. **Core namespace extension.** Files are listed in Decision 5. Tests in `libs/core/tests`: decoding with and without `namespaces` and malformed entries; `DuplicateNamespace`, and `UndeclaredNamespace` only when the field is present; added, removed and changed namespaces in the diff; procedures and their down inversion. A JSON-restored existing SQLite snapshot (a model from `libs/sqlite/tests/database.test.ts`) decodes, validates and diffs unchanged. SQLite rejects namespace models and procedures, and the CLI drift description handles namespace changes. This slice does not depend on slice 1 and may run first.
3. **Lexical layer.** Files: `src/lexer/keywords.ts`, `lexicon.ts`, `identifier.ts`, `strings.ts`, `numbers.ts`, `operators.ts`; `src/codecs/lexical.ts` (the lexeme, keyword and punctuation operators and the name codecs per keyword class); `src/tokens.ts`. Tests: `tests/lexical.test.ts` covers folding, quoting, `""` escapes, empty quoted identifiers, the keyword classes per position, bare-or-quoted encoding, `E''` escapes, dollar-quote rejection, the operator-token rule (`a<-1`, `@>`), and that the lexicon copy ignores later mutation.
4. **Type names.** Files: `src/codecs/type-name.ts` and `src/model/data-type.ts` (canonical names, modifiers, dimensions). Tests: `tests/type-name.test.ts` covers every spelling of Decision 3 with its canonical model value, `float(p)` normalization, arrays, and rejection of out-of-scope and user-defined names.
5. **Expressions.** Files: `src/codecs/expression/` (members, precedence table, expression factory, literals, column references, function calls, value functions, casts, predicates, `CASE`, `COLLATE`, `ARRAY[…]`) and `src/grammar.ts` (first assembly, with `lazy`). Tests: `tests/expression.test.ts` covers precedence and parenthesization against Decision 4's table, the `b_expr` DEFAULT variant, and rejection of subqueries and out-of-scope operators. `tests/grammar.test.ts` checks that the assembly is frozen and that a round trip builds no codec (an instrumented factory, as in SQLite's `tests/grammar.test.ts`).
6. **CREATE SCHEMA, CREATE TABLE and the schema document; conformance harness.** Files: `src/codecs/create-schema.ts`, `src/codecs/create-table/` (column definition, column and table constraint member records, identity options), `src/codecs/schema.ts`, `src/grammar.ts`, `src/index.ts`; `tests/fixtures/schema/{valid,rejected/invalid,rejected/out-of-scope}/`. Tests: `tests/create-table.test.ts` and `tests/conformance.test.ts` (items 1–3, 5 and 6 of Decision 7).
7. **Native harness.** Files: `package.json` (`embedded-postgres`, `pg`), `pnpm-workspace.yaml` (build allowlist), `pnpm-lock.yaml`, `tests/native/server.ts`, `tests/native/catalog.ts`, `tests/native.test.ts`. Tests: items 1–3 of Decision 6 for the slice 6 corpus, plus the `UNCUTSQL_POSTGRES_URL` and `UNCUTSQL_POSTGRES=off` paths. The slice records the cluster startup time. If the server cannot run, it returns `rescope` (Decision 6).
8. **Model: namespaces, tables and constraints.** Files: `src/database.ts` (`toDatabaseSchema` with diagnostics for undeclared schemas, `public`/`pg_` names, name length and relation-name collisions; `fromDatabaseSchema`), `src/model/identity.ts`, `src/model/constraints.ts`, `src/index.ts`. Tests: `tests/database.test.ts` covers identities, the predefined `public`, the diagnostics, and refusal of unsupported model values (as in `libs/sqlite/tests/database.test.ts:78-93`). Decision 7 item 4 joins `tests/conformance.test.ts`, and Decision 6 item 4 joins `tests/native.test.ts`.
9. **CREATE INDEX.** Files: `src/codecs/create-index.ts`, `src/model/indexes.ts`, `src/database.ts`, `src/grammar.ts`, `src/index.ts`. Tests: `tests/create-index.test.ts`, fixtures (expression and partial indexes, collation and ordering), index resolution to its table's schema, and the conformance and native items for the new fixtures.
10. **Views.** Files: `src/codecs/query/` (select core, result columns, from and joins, compound, order and limit), `src/codecs/create-view.ts`, `src/model/views.ts`, `src/database.ts`, `src/grammar.ts`, `src/index.ts`. Tests: `tests/query.test.ts`, `tests/create-view.test.ts`, fixtures, the model chain for views in namespaces, and `pg_get_viewdef` equality natively. If this slice does not fit, it returns `rescope` and views move to a follow-up task (Decision 3).
11. **Closure.** Files: `docs/roadmaps/dialects.md` (the DIA-04 items), `libs/postgresql/README.md` (final checklist), `docs/architecture.md` (one paragraph under "Portable engine and dialect adapters" that points to this ADR). Checks: the full `pnpm check`, the native suite timing, and a grep that `libs/core/src` contains no `postgres`, `pg_` or `public` token (the audit's method for SQLite, [Integration §1](../dialects-audit.md#1-the-dialect-contract)).

## Consequences

- Core gains one general concept, the namespace object. Its absence keeps every existing model and snapshot valid, and SQLite output does not change. DIA-07 lists namespaces among the capability differences, and this extension gives that comparison a concrete model.
- PostgreSQL reimplements lexing, precedence and the harness. That duplication is deliberate until DIA-08, which has two real implementations to compare. The candidates are named in Decision 4.
- Formatting is canonical: comments, keyword case, quoting and alias spellings are not preserved, as in SQLite. Bare identifiers are folded in the AST, which keeps PostgreSQL's name semantics exact.
- The native suite adds a few seconds and a platform binary of about 340 MB unpacked (`@embedded-postgres/darwin-arm64`) to `libs/postgresql` development installs. Published consumers do not install it, because it is a dev dependency.
- `USING` index methods, `NULLS NOT DISTINCT` on indexes, sequences, `serial`, dollar quoting and subqueries are the first candidates for follow-up tasks. The first two need a general index-options field in core, justified when a second dialect needs it.
