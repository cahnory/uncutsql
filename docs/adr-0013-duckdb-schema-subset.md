# ADR 0013 — DuckDB schema subset

**Accepted (DIA-14-1, 2026-11-30).** This ADR records the design decisions that the DuckDB schema subset needs before implementation starts. The [multi-dialect roadmap](roadmaps/dialects.md#dia-14--duckdb) tracks implementation status. The decisions are based on the source at `4a9a449` and on ADRs [0002](adr-0002-multi-dialect-grammar-composition.md), [0003](adr-0003-postgresql-schema-subset.md), [0005](adr-0005-postgresql-semantic-resolution.md), [0007](adr-0007-engine-version-capability-contracts.md), [0008](adr-0008-shared-components-and-conformance-suite.md) and [0009](adr-0009-mysql-schema-subset.md). Paths are relative to the repository root. DuckDB behavior refers to the [DuckDB 2.0 documentation](https://duckdb.org/docs/2.0/); pages are cited by their path under that URL (for example `sql/data_types/struct`).

This ADR covers parsing, formatting, the model and native verification of schema documents, including the nested types. Migration lowering, the driver, semantic resolution and the code generation of nested types are follow-up ADRs (Decision 9).

## Context

1. **Composition pattern.** ADR 0002 settled typed rule factories, one assembly per dialect, `lazy` at recursion knots, a per-assembly lexicon and member records. The PostgreSQL assembly copies its lexicon once per call (`libs/postgresql/src/grammar.ts:116`), ties the expression with `lazy` (`:119`), builds its member records inside the assembly (`:128-142`) and returns a frozen record (`:143`). The MySQL assembly does the same over a rules record (`libs/mysql/src/grammar.ts:105,121-125,185`). `lazy` and the precedence memo live in `@uncutsql/codec` (`libs/codec/src/model.ts:133`, `libs/codec/src/memo.ts:8`).
2. **Model.** `SchemaValue` is recursive: arrays and objects of `SchemaValue` (`libs/core/src/model.ts:2-8`). `DatabaseColumn.dataType` is a `SchemaValue` (`:24`), and core compares it only with `schemaValueEqual`, which ignores object key order but keeps array order (`:99-127`). `TableIdentity` has optional `catalog` and `schema` levels (`:11-15`), and namespaces sit at the schema level (`:64-75`, `:91-97`). Core has no object kind for user-defined types or sequences (`:77-83`).
3. **Dialect contract.** `emptyDatabaseSchema` is optional (`libs/core/src/dialect.ts:19-20`), and PostgreSQL sets it for its predefined `public` (ADR 0003 Decision 5, `docs/adr-0003-postgresql-schema-subset.md:320-322`). The CLI loads a dialect only if it has `lowerMigration` and `encodeMigration` (`libs/cli/src/plugins.ts:61`).
4. **Semantic vocabulary.** `SemanticValueDomain` has scalar kinds only: `decimal`, `integer`, `real`, `binary`, `boolean`, `date`, `json`, `opaque`, `text`, `time` and `timestamp` (`libs/core/src/semantic.ts:15-38`). The mapper decodes exactly these (`libs/typescript/src/mapper.ts:20-45`). The TypeScript application contract has atoms only: brand, binary, date, external, literal, named and primitive (`libs/typescript/src/schema.ts:20-31`). The Kysely generator treats `opaque` as needing an override (`libs/generator-kysely/src/column-types.ts:14-43`). PostgreSQL arrays resolve to `opaque` with a warning (`docs/adr-0005-postgresql-semantic-resolution.md:38`). ADR 0005 named "an array domain together with array support in the TypeScript application contract" as a follow-up candidate (`:247`) and rejected an `array` kind in DIA-06 because no generated type was gained there (`:235`).
5. **Conformance suite.** `grammarConformance`, `modelConformance`, `captureIsolation`, `assertIndependent` and the `./conformance` corpus export are adopted as in `libs/conformance/README.md:65-89` and `libs/mysql/tests/conformance.test.ts:13-16,81,443`. `modelConformance` calls only `parse`, `format` and `toDatabaseSchema` on the record, plus `fromDatabaseSchema` (`libs/conformance/src/model.ts:44-64`). ADR 0008 names DIA-14 as an adopter (`docs/adr-0008-shared-components-and-conformance-suite.md:294`).
6. **Native harness precedents.** PostgreSQL and MySQL resolve `UNCUTSQL_<ENGINE>=off`, an external URL and a default in `tests/native/server.ts`, with an `offReason` and a remedy on failure (`libs/postgresql/tests/native/server.ts:21-49,67-68`; `libs/mysql/tests/native/server.ts:26-39`). SQLite runs in-process through `node:sqlite` (`docs/adr-0008-shared-components-and-conformance-suite.md:37`). `embedded-postgres` pins its server through the lockfile, with `allowBuilds` entries for its install scripts (`pnpm-workspace.yaml:5-15`).
7. **Boundaries.** `scripts/check-codegen-boundaries.ts:8-22` lists each package's project dependencies. Conformance is a test-only edge (`:54-57`, `:99-101`). PostgreSQL and MySQL `src/` files may not import a client (`:102-112`).
8. **Reusable lexical code.** No lexer component is shared. PostgreSQL nests block comments (`libs/postgresql/src/lexer/trivia.ts:9-31`), folds bare names to lower case (`libs/postgresql/src/lexer/identifier.ts:54`) and keeps four keyword categories (`libs/postgresql/src/lexer/lexicon.ts:10-18`). PostgreSQL and MySQL each carry the same frozen-set mutation guard (`libs/postgresql/src/lexer/lexicon.ts:21-40`, `libs/mysql/src/lexer/lexicon.ts:11-29`). ADR 0009 said a shared helper would be reconsidered when DIA-14 adds a fourth copy (`docs/adr-0009-mysql-schema-subset.md:126`). ADR 0012 reconsiders a MySQL-family layer when DIA-14 adds a third target (`docs/adr-0012-mariadb-target.md:469`). DuckDB is not a MySQL-family target, so that trigger does not fire.
9. **DuckDB release line** ([release calendar](https://duckdb.org/release_calendar), read 2026-11-30). 2.0.0 LTS was released on 2026-10-21 and 2.0.1 LTS on 2026-11-20. Support for 1.4 LTS ended on 2026-11-17, and 1.5, which is not LTS, is supported until March 2027. 2.1 is planned for 2027 H1. The 2.0 support window ends on 2027-10-22.
10. **DuckDB's Node client** (`clients/node_neo/overview`, and `pnpm view` on 2026-11-30). `@duckdb/node-api` 2.0.1-r.1 (MIT, published 2026-11-20) depends on exactly `@duckdb/node-bindings` 2.0.1-r.1. That package lists eight platform packages as `optionalDependencies` (darwin arm64 and x64, linux x64 and arm64 with glibc and musl, win32 x64 and arm64). Each platform package bundles the engine as a prebuilt binary (66 MB unpacked for darwin-arm64) and declares no install script. The documented API is `DuckDBInstance.create(':memory:')`, `instance.connect()`, `connection.run`/`runAndReadAll` and `closeSync`.
11. **DuckDB 2.0 parses with a new PEG parser** (`sql/peg_parser`, `core_extensions/legacy_parser`). It "replaces the parser front end derived from PostgreSQL" that earlier versions used. The old parser remains only as the opt-in `legacy_parser` extension (`SET enable_legacy_parser = true`), which keeps several 1.5 behaviors, such as different `~` and `!` semantics.
12. **Identifiers** (`sql/dialect/keywords_and_identifiers`).
    - Bare names cannot be reserved keywords or start with a digit.
    - Quoted names use `"…"` with `""`. Since 2.0, `` `…` `` works the same way, and stored DDL still uses `"`.
    - Every name, quoted or not, compares case-insensitively under ASCII rules, and its spelling is preserved.
    - Since 2.0, `preserve_identifier_case` takes `'preserve_case'` (the default), `'lowercase'` or `'uppercase'`. It applies when a statement is parsed.
    - `duckdb_keywords()` returns each keyword with one category: `reserved`, `unreserved`, `column_name` or `type_function` (`sql/meta/duckdb_table_functions`).
    - Struct and union keys compare case-insensitively. Map keys are values and compare case-sensitively.
13. **Literals** (`sql/data_types/literal_types`).
    - `'…'` uses `''` to escape a quote.
    - `e'…'` enables backslash escapes, and `$$…$$` and `$tag$…$tag$` are dollar quotes.
    - Adjacent `'…'` literals separated by a newline are concatenated.
    - Since 2.0, `B'…'` is a bit string and `X'…'` a blob. Earlier versions read them as strings.
    - Hexadecimal and binary number literals do not exist.
14. **Namespaces** (`sql/statements/create_schema`, `sql/statements/attach`).
    - A name is fully qualified as catalog.schema.object. Unqualified objects go to the default schema `main` of the default database.
    - Since 2.0, schemas can nest (`CREATE SCHEMA finance.reports`), so a three-part name no longer identifies its catalog by position.
    - The internal names `system` and `temp` are to be avoided.
15. **Types** (`sql/data_types/overview`, `numeric`, `text`).
    - The scalar types have aliases. Examples: `INT`/`INT4`/`SIGNED` for `INTEGER`, and `TEXT`/`STRING`/`CHAR`/`BPCHAR` for `VARCHAR`.
    - The integer types include unsigned and 128-bit variants.
    - A bare `DECIMAL` is `DECIMAL(18,3)`, and `DECIMAL(p)` is `DECIMAL(p,0)`.
    - `VARCHAR(n)` is accepted, but "the maximum length n has no effect".
    - `JSON` and `GEOMETRY` come from extensions.
16. **Nested types.** DuckDB 2.0 has ARRAY, LIST, MAP, STRUCT, TUPLE (new in 2.0), UNION and VARIANT (`sql/data_types/overview`). They nest to any depth.
    - `T[]` is a variable-length LIST (`sql/data_types/list`), and `T[n]` a fixed-length ARRAY (`sql/data_types/array`).
    - `STRUCT(name type, …)` has named fields that are part of the schema. Since 2.0, a bare `STRUCT` is the empty struct, and `STRUCT()` is a syntax error (`sql/data_types/struct`).
    - `MAP(K, V)` (`sql/data_types/map`).
    - `UNION(tag type, …)` is a tagged union of 1 to 255 members (`sql/data_types/union`).
    - `ENUM ('a', …)` can be anonymous, or named with `CREATE TYPE` (`sql/data_types/enum`, `sql/statements/create_type`).
17. **Constraints that DuckDB enforces** (`sql/constraints`, `sql/statements/create_table`). It enforces `NOT NULL`, `CHECK`, `PRIMARY KEY`, `UNIQUE` and `FOREIGN KEY`.
    - Primary keys, unique constraints and foreign keys are backed by ART indexes.
    - `ON DELETE CASCADE` is not supported.
    - Since 2.0, `PRIMARY KEY` and `UNIQUE` can be `DEFERRED`.
    - Generated columns are `[type] [GENERATED ALWAYS] AS (expr) [VIRTUAL|STORED]`, and only `VIRTUAL` is supported.
    - Updates of nested values are a delete plus an insert. This can raise over-eager constraint errors (`sql/indexes`).
18. **Other objects.**
    - `CREATE [UNIQUE] INDEX name ON table (column | (expr), …)` builds an ART index. It accepts an index type and options, and no `OR REPLACE` (`sql/statements/create_index`). `duckdb_indexes()` lists only explicit indexes.
    - Sequences are separate catalog objects used through `DEFAULT nextval('seq')` (`sql/statements/create_sequence`).
    - `CREATE [OR REPLACE] [TEMP] [SECURE] VIEW name [(columns)] AS query` (`sql/statements/create_view`), where `SECURE` is new in 2.0.
19. **Development platform.** macOS (Darwin 25.6) on arm64, without a container runtime (ADR 0009 Context). The repository has no CI workflow, so `pnpm check` is the only gate.
20. **What this session could not verify.** No DuckDB engine ran in this session. Every fact above comes from the documentation or the npm registry. Facts a native probe must confirm are listed as probes P1–P16 in Decision 7. A probe that contradicts a decision revises this ADR before the dependent slice (Decision 10).

## Decision 1 — Pinned engine and native harness

**DuckDB 2.0.1 (2.0 LTS), embedded through `@duckdb/node-api` `2.0.1-r.1`.**

- 2.0 is the current LTS line (fact 9). Its patch releases fix bugs only, and it is supported until 2027-10-22. 1.4 LTS is out of support, and 1.5 is not LTS. 2.0 also brings the PEG parser, backtick quoting, nested schemas and the empty `STRUCT` (facts 11–16), so a 1.x pin would design a grammar that is about to be replaced.
- **One version, no version contract** (ADR 0007 Decision 3). 2.1 is a candidate for the next pin when it ships. Moving to it is a pin change with its probes re-run, not a second supported line.
- **Provisioning.** `libs/duckdb` takes `@duckdb/node-api` as an exact `devDependency` (`2.0.1-r.1`). `pnpm-lock.yaml` then pins `@duckdb/node-bindings` and the platform package with their integrity hashes. `pnpm install` installs the engine, so there is no download at test time, no container and no `allowBuilds` entry (fact 10). The release passes the workspace's `minimumReleaseAge` policy without an exclusion.
- **In-process engine.** DuckDB is a library, like SQLite (fact 6), so there is no server, no port and no external-URL mode. Each native check opens its own `DuckDBInstance.create(':memory:')` and closes it afterwards. No cleanup or database naming is needed. Two checks never share an instance.
- **Instance configuration.** `autoinstall_known_extensions = false` and `autoload_known_extensions = false`. A fixture therefore never loads or downloads an extension (P15). Extension types are out of the subset (Decision 4).
- **Environment rules,** in `tests/native/engine.ts` with the shape of `libs/postgresql/tests/native/server.ts:21-49`:
  - `UNCUTSQL_DUCKDB=off` registers every native test as skipped with `offReason`: "UNCUTSQL_DUCKDB=off: native DuckDB tests are disabled (unset it to run them)".
  - Any other value is a configuration error.
  - If the bindings cannot load, the run **fails**, for example on a platform without a prebuilt package or with a missing optional dependency. The error names the remedy: reinstall with the platform's optional dependency, or set `UNCUTSQL_DUCKDB=off`.
  - Native tests never skip on their own. The runner and release checks never set `off`.
- **Asserted settings** (P1, P2). Native item 1 asserts:
  - `SELECT version()` returns the pinned version string (expected `v2.0.1`);
  - `preserve_identifier_case` is `'preserve_case'`;
  - `enable_legacy_parser` is false or absent.

  The driver ADR decides how a live connection checks them.

## Decision 2 — Package layout and published entry points

New package `libs/duckdb`, published as `@uncutsql/duckdb`. The manifest mirrors `libs/mysql/package.json`:

- `dependencies`: `@uncutsql/codec` and `@uncutsql/core` (`workspace:*`), and `effect` at `4.1.4`.
- `devDependencies`: `@uncutsql/conformance` (`workspace:*`) and `tsdown`. The native slice adds `@duckdb/node-api` `2.0.1-r.1`.
- `scripts` are identical to MySQL's.
- `exports`: `"."` → `./src/index.ts`, `"./tokens"` → `./src/tokens.ts` and `"./package.json"`. There are two unpublished development exports: `"./native-testing"` → `./tests/native/engine.ts` and `"./conformance"` → `./tests/conformance/corpus.ts`.

| Entry      | Content                                                                                                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.`        | `duckdbGrammar` and the default `grammar`, the published codecs (`schema`, `createSchema`, `createTable`, `createIndex`, `createView`, `expression`, `query`, `typeName`), the AST types, `toDatabaseSchema` and `fromDatabaseSchema` |
| `./tokens` | `trivia`, `skipDuckdbTrivia`, `lexeme`, `keyword`, `punctuation`, `operator`, the name codecs, `stringValue`, `numberValue`, `duckdbLexicon`, `copyLexicon` and `freezeLexicon`                                                       |

**No `dialect` record and no `./language-service`.** Invariant 10 forbids a loadable dialect that cannot produce a migration (ADR 0009 Decision 2). The lowering ADR adds the record.

**Source layout**, as ADR 0009 Decision 2:

```text
libs/duckdb/
  src/
    index.ts  tokens.ts  grammar.ts       # duckdbGrammar(), the composition root
    lexer/    characters.ts trivia.ts keywords.ts lexicon.ts identifier.ts strings.ts numbers.ts operators.ts
    codecs/   lexical.ts type-name.ts expression/ query/ create-schema.ts create-table/ create-index.ts create-view.ts schema.ts
    database.ts                            # toDatabaseSchema / fromDatabaseSchema
    model/    identity.ts names.ts data-type.ts namespaces.ts tables.ts constraints.ts indexes.ts views.ts
  tests/      *.test.ts  fixtures/schema/{valid,rejected/invalid,rejected/out-of-scope}/  conformance/corpus.ts
              native/engine.ts native/catalog.ts native/probes.ts  types.typecheck.ts
```

**Boundary script.**

- `scripts/check-codegen-boundaries.ts` gains `duckdb: ["codec", "conformance", "core"]`. The existing checks then reject any import of `@uncutsql/postgresql`, `@uncutsql/mysql` or `@uncutsql/sqlite`.
- The driver ban extends to `owner === "duckdb"` for `src/`. Its pattern gains `@duckdb/[^/]+` and `duckdb`, which also keeps `conformance` free of the client. Tests may import the client (invariant 8).

**Reuse of PostgreSQL code: none.** DuckDB documents its dialect as "based on PostgreSQL" (`sql/dialect/overview`). That is a statement about the dialect, and since 2.0 it no longer holds for the parser (fact 11). Invariant 1 makes a sibling dialect an invalid dependency: `@uncutsql/postgresql` is not a foundation. A shared component would need extracting under ADR 0008's rule, which requires an identical algorithm and output in two real implementations. The comparison in Decision 3 finds no such candidate beyond the precedence memo, which is already in codec. DuckDB-specific behavior lives in `libs/duckdb` only:

- `"…"`/`` `…` `` quoting;
- case preservation;
- keyword data;
- operators such as `//`;
- the nested types;
- the type aliases.

## Decision 3 — Lexical layer

DuckDB has its own lexical layer in `libs/duckdb/src/lexer/`, with its own `lexeme`, `keyword` and `punctuation` over its own trivia, all with `R = never`. Every form below that DuckDB accepts and the subset does not is a **committed** `ParseError` that names it.

**Trivia.** `skipDuckdbTrivia(source, offset)` and `trivia: Codec<void>`.

- Whitespace is space, tab, newline, carriage return, vertical tab and form feed.
- `--` starts a comment to the end of the line.
- `/* … */` is a block comment. **A `/*` inside a block comment is a committed error** ("nested block comments are not supported"). The PEG tokenizer's nesting rule is unconfirmed (P3), and with this rule a document reads the same whether DuckDB nests or not. An unterminated comment is a committed error at its `/*`.
- Trivia encodes to the empty string, so comments are not preserved.

**Identifiers.**

- **Bare.** `[A-Za-z_][A-Za-z0-9_]*`, and not a reserved keyword. A non-ASCII character outside quotes is a committed error ("quote names with non-ASCII characters"), and so is `$`.
- **Quoted.** `"…"` with `""`, and `` `…` `` with ` `` `. Both decode to the same name. An empty quoted name and U+0000 are committed errors.
- **Case.** The AST and the model's `name` fields keep the source spelling. Nothing is folded in the AST, because DuckDB preserves case under the asserted `preserve_case` (fact 12). Model keys fold ASCII letters to lower case (Decision 6).
- **Encoding.** A name is written bare when it matches the bare pattern and is not a `reserved`, `column_name` or `type_function` keyword. Otherwise it is written as `"…"` with `""`. Since nothing folds, `decode(encode(name)) === name`, and backticks are never written. DuckDB's stored DDL uses `"` as well (fact 12).
- **Keywords after a dot** are read as names, as in ADR 0009 Decision 3.

**Keywords.**

- `lexer/keywords.ts` holds DuckDB 2.0.1's keywords as four frozen arrays, one per `duckdb_keywords()` category, in lower case.
- `DuckdbLexicon` has `reserved`, `unreserved`, `columnName` and `typeFunction` as `ReadonlySet`s, copied per assembly.
- Name classes follow the keyword categories (object and column names, labels, function names), with per-position exclusion sets, as in `libs/postgresql/src/codecs/lexical.ts:85-115`.
- Native item 2 compares the arrays with `duckdb_keywords()` (P4).

**Strings.**

- `'…'` with `''` is the only form. A backslash is an ordinary character (P5).
- Encoding writes `'…'` and doubles quotes. A NUL in a string is an encode error.
- Committed errors:
  - `e'…'`/`E'…'` ("escape strings are not supported");
  - dollar quotes;
  - adjacent literals, newline-separated or not ("implicit string concatenation is not supported");
  - `B'…'` and `X'…'`.

**Numbers.**

- Decimal integers, decimals (`1.`, `.5`) and exponents, kept as source text without a sign.
- Committed errors: `1_000` (digit separators) and `0x…`/`0b…`.
- A number directly followed by an identifier character is a committed error.

**Operators.** One token per operator of Decision 4's table, longest match first: `::`, `//`, `<=`, `>=`, `<>`, `!=`, `==`, `||`. An unsupported operator is a committed error that names it:

- `**`, `^`, `!`, `~`, `!~`, `~~`, `!~~`, `~~*`, `^@`;
- `@`, `&`, `|`, `#`, `<<`, `>>`, `&&`, `<@`, `@>`;
- `->`, `->>`, `:=`, `=>`, `?` and `$n`.

**Comparison with the existing lexers** (ADR 0008 Decision 1's "identical" test):

| Candidate                       | Closest existing code                                                                             | Exact match?                                                                                                                                                                                 | Decision                                                                                                                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trivia                          | `libs/postgresql/src/lexer/trivia.ts:9-31` (nests); `libs/mysql/src/lexer/trivia.ts` (`#`, `/*!`) | No. PostgreSQL nests, and MySQL reads `#` and rejects `/*!`. DuckDB rejects an inner `/*`.                                                                                                   | Own                                                                                                                                                                                                                               |
| Quoted identifier               | `libs/postgresql/src/lexer/identifier.ts:22-51` (`"` only); MySQL (`` ` `` only)                  | No: DuckDB reads two delimiters into one name                                                                                                                                                | Own                                                                                                                                                                                                                               |
| Bare identifier and name codecs | `libs/postgresql/src/lexer/identifier.ts:54-81` (folds to lower case)                             | No: DuckDB preserves case                                                                                                                                                                    | Own                                                                                                                                                                                                                               |
| Lexicon and frozen sets         | `libs/postgresql/src/lexer/lexicon.ts:10-68` (the same four categories, lower case)               | The category model matches, but the data, the public type names (`PostgresLexicon`) and the bare-name rule differ. The 6-line mutation guard is identical: this is its fourth copy (fact 8). | Own. The guard is reconsidered as ADR 0009 required and kept: it is not a combinator, so codec cannot hold it (ADR 0002 Decision 4), core is not a lexer home (invariant 7), and a package for 6 lines is speculative (ADR 0008). |
| Strings, numbers, operators     | `libs/postgresql/src/lexer/strings.ts`, `numbers.ts`, `operators.ts`                              | No. The forms, messages and operator tables differ (`//`, `==`, no `E'…'` in the subset).                                                                                                    | Own                                                                                                                                                                                                                               |
| Precedence memo                 | `libs/codec/src/memo.ts:8`                                                                        | Yes                                                                                                                                                                                          | **Reused** from codec                                                                                                                                                                                                             |

## Decision 4 — The bounded subset

A schema document is a sequence of statements separated by `;`, with an optional final `;` and empty statements. Every in-scope form is parsed, formatted, mapped to the model and verified natively. Every out-of-scope form that DuckDB accepts is a committed parse error that names it, or a `toDatabaseSchema` diagnostic when it needs the model. Forms that DuckDB itself rejects are ordinary parse errors. Where a probe finds that DuckDB rejects a form listed as out of scope, its fixture moves from `rejected/out-of-scope/` to `rejected/invalid/`. The parser behavior stays the same.

**Names.**

- An object name is `name` or `schema.name`.
- A three-part name is a committed error: "catalog-qualified and nested-schema names are not supported". It is ambiguous since 2.0 (fact 14), and attached catalogs are not described by a schema document.

**CREATE SCHEMA.** `CREATE SCHEMA [IF NOT EXISTS] name`.

- `main` gets a diagnostic ("main is predefined"). So do `temp`, `system`, `pg_catalog` and `information_schema`.
- Out: `OR REPLACE`, nested schema names (`a.b`) and `AUTHORIZATION`.

**CREATE TABLE.** `CREATE TABLE [IF NOT EXISTS] [schema.]name ( element [, …] )`. An element is a column definition or a table constraint. `IF NOT EXISTS` has no model meaning.

- Out: `OR REPLACE`, `TEMP`/`TEMPORARY`, `… AS query` (CTAS) and `WITH NO DATA`.

**Column definition.** `name type [attribute …]`. The type is required.

- `NOT NULL` and `NULL`. Primary-key columns are `NOT NULL` in the model, and an explicit `NULL` on one gets a diagnostic.
- `DEFAULT expr`.
- `CHECK (expr)`.
- `UNIQUE` and `PRIMARY KEY`.
- `REFERENCES [schema.]table [(column)]`. DuckDB enforces inline references (`sql/constraints`).
- `[GENERATED ALWAYS] AS (expr) [VIRTUAL]`. A missing kind decodes as `VIRTUAL`, and the formatter writes `GENERATED ALWAYS AS (…) VIRTUAL`.
- Out:
  - an untyped generated column ("declare the generated column's type");
  - `STORED`: DuckDB rejects it, so it is an ordinary error;
  - `USING COMPRESSION`;
  - `DEFERRED` keys (2.0);
  - `COLLATE`;
  - `CONSTRAINT name` prefixes (below).

**Table constraints.**

- `PRIMARY KEY (column, …)` and `UNIQUE (column, …)`.
- `CHECK (expr)`.
- `FOREIGN KEY (column, …) REFERENCES [schema.]table [(column, …)]`.
- Out:
  - `ON DELETE`/`ON UPDATE` actions, all of them ("DuckDB foreign keys take no referential action"). Accepting `CASCADE` would contradict fact 17, and P9 records which of the others the server accepts;
  - `DEFERRED`;
  - `CONSTRAINT name`: "DuckDB derives constraint names". P7 records whether the server keeps a declared name. If it does, a follow-up task may admit the prefix with the name in the model. Until then, accepting it could model a name the catalog does not hold (invariant 10).

**Types.** A closed list, written canonically in upper case. `dataType` in the model uses the canonical lower-case names of Decision 5.

| Canonical                                                                   | Accepted spellings                                                   | Parameters                                       |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------ |
| `BOOLEAN`                                                                   | `BOOL`, `LOGICAL`                                                    | none                                             |
| `TINYINT`, `SMALLINT`, `INTEGER`, `BIGINT`, `HUGEINT`                       | `INT1`; `INT2`, `SHORT`; `INT`, `INT4`, `SIGNED`; `INT8`, `LONG`     | none                                             |
| `UTINYINT`, `USMALLINT`, `UINTEGER`, `UBIGINT`, `UHUGEINT`                  |                                                                      | none                                             |
| `FLOAT`, `DOUBLE`                                                           | `FLOAT4`, `REAL`; `FLOAT8`                                           | none                                             |
| `DECIMAL`                                                                   | `NUMERIC`                                                            | `precision`, `scale`; bare → 18, 3; `(p)` → p, 0 |
| `VARCHAR`                                                                   | `CHAR`, `BPCHAR`, `TEXT`, `STRING`                                   | none                                             |
| `BLOB`                                                                      | `BYTEA`, `BINARY`, `VARBINARY`                                       | none                                             |
| `DATE`, `TIME`, `TIMESTAMP`, `TIMESTAMP WITH TIME ZONE`, `INTERVAL`, `UUID` | `DATETIME` → `TIMESTAMP`; `TIMESTAMPTZ` → `TIMESTAMP WITH TIME ZONE` | none                                             |
| `T[]` (LIST)                                                                |                                                                      | element type                                     |
| `T[n]` (ARRAY)                                                              |                                                                      | element type, `length` ≥ 1                       |
| `STRUCT(name T, …)`                                                         |                                                                      | ordered fields, at least one                     |
| `MAP(K, V)`                                                                 |                                                                      | key and value types                              |
| `UNION(tag T, …)`                                                           |                                                                      | ordered members, 1–255                           |
| `ENUM('a', …)`                                                              |                                                                      | ordered, distinct, non-empty values              |

- Nested types nest to any depth. Suffixes apply left to right: `INTEGER[3][]` is a LIST of `INTEGER[3]`. P8 confirms the order against `duckdb_columns().data_type`.
- Struct field and union tag names are identifiers, quoted when needed. Duplicates under ASCII case folding get a diagnostic (P16).
- An inline `ENUM` column is in scope if P8 confirms the server accepts it. If not, it moves to out-of-scope with `CREATE TYPE`.
- Out:
  - `VARCHAR(n)` and its aliases with a length: "DuckDB ignores VARCHAR lengths; use CHECK (length(column) <= n)". The length would be silently unenforced (fact 15);
  - `DECIMAL(p,)`;
  - `LIST(T)` and `ARRAY(T)` spellings ("write T[]");
  - the empty `STRUCT`;
  - `TUPLE`, `VARIANT`, `BIT`/`BITSTRING`, `BIGNUM`;
  - `TIME WITH TIME ZONE`/`TIMETZ` and `TIMESTAMP_S`/`_MS`/`_NS`;
  - extension types (`JSON`, `GEOMETRY`);
  - user-defined type names: `CREATE TYPE` is out, so any other name is an error ("unknown type").

**CREATE INDEX.** `CREATE [UNIQUE] INDEX name ON [schema.]table (term, …)`. A term is a column name or `(expr)`. The index lives in its table's schema.

- Out: `IF NOT EXISTS`, `USING` index types, `WITH (options)`, `ASC`/`DESC`, function-call terms without parentheses (the formatter always parenthesizes expressions), and `WHERE`.
- P10 records which terms the server refuses, for example nested-type columns. Those fixtures go to `rejected/invalid/`, and the model does not pre-empt them.

**Views: in scope, as the last grammar slice.** `CREATE VIEW [schema.]name [(column, …)] AS query`.

- Out: `OR REPLACE`, `TEMP`, `SECURE` and `IF NOT EXISTS`.
- If the slice does not fit one session, views move to a follow-up task. No earlier slice depends on them.

**Out of scope, explicitly.**

- `CREATE SEQUENCE`, `CREATE TYPE` and `CREATE MACRO`/`FUNCTION`.
- `ALTER`, `DROP`, `COMMENT ON`, `ATTACH`/`DETACH`/`USE`, `SET`/`PRAGMA`, `INSTALL`/`LOAD`, DML, `COPY`/`EXPORT`/`IMPORT` and secrets.

Sequences and named types need model object kinds that core does not have (fact 2). DuckDB has no identity columns (P13). A `nextval(…)` or `currval(…)` call in an expression therefore gets a diagnostic ("sequences are not in the subset"). The follow-up candidates are in Decision 9.

**"Analytical schema semantics" in this subset** means the following. They appear in the schema as types and as constraint behavior:

- the nested types;
- the unsigned and 128-bit integers;
- ART-backed keys, with the over-eager checks recorded in the package README (fact 17).

The schema has no further analytical schema objects to model. DuckDB has no partitioning or storage options in `CREATE TABLE`, and compression is out.

**Expressions** used by `DEFAULT`, `CHECK`, generated columns, index terms and views:

- **Literals.** Numbers, strings, `TRUE`, `FALSE` and `NULL`, and the typed literals `DATE '…'`, `TIME '…'`, `TIMESTAMP '…'` and `TIMESTAMPTZ '…'`.
- **Nested constructors.**
  - `[e, …]` builds a list, and `[]` is the empty list.
  - `{'key': e, …}` builds a struct. Keys are string literals, distinct after ASCII folding.
  - `MAP {k: v, …}` builds a map.
  - These are the forms a `DEFAULT` or `CHECK` needs for nested columns.
- **References.** `name`, `a.b` and `a.b.c` as a dotted path with no interpretation in the AST: DuckDB resolves table, column and struct field itself (`sql/data_types/struct`). Also subscripts `e[i]`.
- **Function calls** `name(args)`, including `count(*)` and `DISTINCT` arguments for views. The keyword functions `CURRENT_DATE`, `CURRENT_TIME`, `CURRENT_TIMESTAMP`, `LOCALTIME` and `LOCALTIMESTAMP` take no parentheses.
- **Casts.** `CAST(e AS type)` and `e::type`, over the type codec of the table above, nested types included.
- **Operators.** Unary `-` and `+`; `*`, `/`, `//`, `%`; binary `+` and `-`; `||`; `=`, `==`, `<>`, `!=`, `<`, `<=`, `>`, `>=`; `NOT`, `AND` and `OR`.
- **Predicates.** `IS [NOT] NULL`, `IS [NOT] DISTINCT FROM`, `[NOT] IN (list)`, `[NOT] LIKE | ILIKE … [ESCAPE …]` and `[NOT] BETWEEN … AND …`.
- Simple and searched `CASE`, and parentheses.
- **Out:**
  - subqueries and `EXISTS`;
  - `TRY_CAST`;
  - slices `e[a:b]`;
  - method-call chains (`x.len()`);
  - lambdas and list comprehensions;
  - named arguments (`:=`);
  - `struct_pack`'s named form, `row(…)` and tuples;
  - `ARRAY[…]`;
  - `COLLATE`;
  - `INTERVAL` arithmetic forms (`INTERVAL 1 DAY`);
  - `SIMILAR TO`, `GLOB` and regular-expression operators;
  - `COLUMNS(…)`, `*` modifiers, window functions, `FILTER`, parameters and the operators rejected by the lexer.

**Precedence.** The machinery is that of ADR 0003 Decision 4 and ADR 0009 Decision 4: a member record carrying precedence data, one codec per precedence through `memoizeByPrecedence`, and encoding that parenthesizes by comparing levels. The table starts from PostgreSQL's documented levels, which DuckDB claims as its base dialect. From highest to lowest:

1. `.`, subscript `[ ]`;
2. `::`;
3. unary `-` and `+`;
4. `*`, `/`, `//`, `%`;
5. binary `+` and `-`;
6. `||`;
7. `BETWEEN`, `IN`, `LIKE`, `ILIKE`;
8. `=`, `==`, `<>`, `!=`, `<`, `<=`, `>`, `>=`;
9. `IS`;
10. `NOT`;
11. `AND`;
12. `OR`.

DuckDB 2.0's PEG grammar does not document levels, so **P11 decides the table**. For each pair of adjacent levels, an expression whose value differs between the two groupings is evaluated natively. A differing pair changes the table data, never the machinery.

**Recursion.**

- **Expression.** The expression self-recursion goes through the per-precedence memo. Members that need the whole expression receive it through `lazy`, tied once in `duckdbGrammar()`.
- **Type name.** The type name is a second knot: STRUCT, MAP, UNION, LIST and ARRAY contain types. `typeName` is tied with `lazy` in the same assembly, never inside a callback (ADR 0002 Decision 3).
- **Between them.** Casts and typed literals receive `typeName` as a parameter. Types never contain expressions, so the two knots do not cross.
- **Queries** take the expression as a parameter. Subquery members come from a record, as in ADR 0009, so a later task can add subqueries without reshaping the factory.

**Queries, used only by views.**

- `SELECT [ALL | DISTINCT]` with result columns `expr [[AS] alias]`, `*` and `table.*`.
- `FROM [schema.]table [[AS] alias]`, with `[INNER] JOIN`, `CROSS JOIN` and `LEFT | RIGHT | FULL [OUTER] JOIN`, each with `ON` or `USING (…)`.
- `WHERE`, `GROUP BY` expressions and `HAVING`.
- `UNION | INTERSECT | EXCEPT [ALL]`, and `ORDER BY expr [ASC | DESC] [NULLS FIRST | LAST]`.
- `LIMIT n [OFFSET m]`.
- **Out:**
  - FROM-first queries, `SELECT` without `FROM` (the formatter could not make it canonical);
  - `GROUP BY ALL` and `ORDER BY ALL`, `UNION BY NAME`;
  - `* EXCLUDE | REPLACE | RENAME` and `COLUMNS`;
  - `QUALIFY`, `WINDOW` and `WITH`;
  - table functions and file paths in `FROM`, `PIVOT`/`UNPIVOT`;
  - `ASOF`, `POSITIONAL`, `SEMI`, `ANTI`, `LATERAL` and `NATURAL` joins;
  - `USING SAMPLE`, `VALUES`, derived tables and parenthesized compound operands.

## Decision 5 — Nested types in the model; no core change

**`dataType` is a structured `SchemaValue`**. The canonical names are lower case:

```ts
type DuckdbDataType =
  | {
      name:
        | "boolean"
        | "tinyint"
        | "smallint"
        | "integer"
        | "bigint"
        | "hugeint"
        | "utinyint"
        | "usmallint"
        | "uinteger"
        | "ubigint"
        | "uhugeint"
        | "float"
        | "double"
        | "varchar"
        | "blob"
        | "date"
        | "time"
        | "timestamp"
        | "timestamptz"
        | "interval"
        | "uuid";
    }
  | { name: "decimal"; precision: number; scale: number }
  | { name: "enum"; values: readonly string[] }
  | { name: "list"; element: DuckdbDataType }
  | { name: "array"; element: DuckdbDataType; length: number }
  | { name: "struct"; fields: readonly { key: string; name: string; type: DuckdbDataType }[] }
  | { name: "map"; key: DuckdbDataType; value: DuckdbDataType }
  | { name: "union"; members: readonly { key: string; name: string; type: DuckdbDataType }[] };
```

- **Order lives in arrays.** `schemaValueEqual` ignores object key order (fact 2), and field order is part of a STRUCT or UNION type. Fields and members are therefore arrays, and `fields: { a, b }` objects are rejected.
- **Field keys fold, names keep spelling.** Struct and union keys compare case-insensitively (fact 12). `key` is the ASCII-folded name, used to find duplicates, and `name` is the declared spelling. Changing only the case of a field name changes the model, and lowering decides what that means.
- **Filled-in defaults.** `decimal` always carries `precision` and `scale`, so `DECIMAL`, `DECIMAL(18,3)` and `NUMERIC(18, 3)` give equal models. An alias never reaches the model.
- **Nested elements carry no nullability.** DuckDB has no `NOT NULL` inside nested types, so every element, field, map value and member may be NULL. That is a fact for semantic resolution, not a model field.
- `fromDatabaseSchema` writes the canonical upper-case spelling, which is the spelling `duckdb_columns().data_type` reports. P8 confirms this, and native item 6 compares them.
- `fromDatabaseSchema` refuses a `dataType` outside this union with an `EncodeError`.

**No general extension of core.** Core never interprets `dataType` (invariant 7), and the recursive `SchemaValue` already holds the nested structure. Diffs compare it with `schemaValueEqual`, so a changed field type is a changed column for core. Lowering decides whether DuckDB can alter it in place. Adding a structured type to core's model would teach core what a struct is, which no core function needs. The general extension belongs to the semantic vocabulary (Decision 9), not to the structural model.

## Decision 6 — Namespaces and identity

- **A DuckDB schema is the `schema` level** of `TableIdentity` and a `DatabaseNamespace` with `identity: { name }`. `catalog` is always omitted. The catalog is the database file the migration targets, and three-part names are out (Decision 4).
- **`main` is predefined.** Unqualified objects resolve to `main`. `namespaces` always contains `main` with `options: { "duckdb:predefined": true }`, plus one entry per `CREATE SCHEMA`. This follows PostgreSQL's `public` (fact 3). `fromDatabaseSchema` writes no `CREATE SCHEMA` for it and qualifies every object. The lowering ADR sets `emptyDatabaseSchema` to the model with only `main`.
- **Keys fold, names keep spelling.** DuckDB compares every identifier case-insensitively under ASCII rules (fact 12), like SQLite (`libs/sqlite/src/schema-identity.ts:8-9`).
  - Identity fields (`schema`, `name`), namespace identities, column keys and index keys use the ASCII lower-case fold.
  - `name` fields keep the declared spelling.
  - `libs/duckdb/src/model/names.ts` holds DuckDB's own one-line fold, because a dialect cannot import SQLite.
- **Name spaces.** `toDatabaseSchema` reports:
  - duplicate folded names among schemas;
  - duplicates among tables and views of one schema;
  - duplicates among indexes of one schema (P14 confirms which object kinds share a name space);
  - duplicates among the columns of a table.
- **References.** A qualified reference must name a declared schema or `main`. A reference whose spelling differs from the declaration only by case is accepted, because DuckDB accepts it, and it resolves to the declaration's key.

**Constraints and indexes in the model.**

- `PRIMARY KEY`, `UNIQUE`, `FOREIGN KEY` and `CHECK` are table constraints with `kind` and semantic `properties`, as in PostgreSQL. **Column-level forms map to the same constraint as their table-level form**, because DuckDB's catalog does not record the placement (P7 confirms this from `duckdb_constraints()`). Equal declarations therefore give equal models.
- `NOT NULL` is a column constraint.
- Constraint names are absent from the model. DuckDB derives them, and the subset rejects `CONSTRAINT name`.
- A `FOREIGN KEY` without referenced columns resolves to the target's primary key, or gets a diagnostic when the target has none.
- A foreign key whose referenced columns are not exactly a primary or unique key of the target gets a diagnostic (P9).
- `CREATE INDEX` maps to `DatabaseIndex`: `key` is the folded name, `terms` are the semantic values of the terms, `where` is `null` and `unique` is set. `UNIQUE` constraints are not indexes in the model, because DuckDB lists only explicit indexes in `duckdb_indexes()` (fact 18).
- Defaults, `CHECK` and generated expressions are the semantic values of their AST, with name parts folded. A view's `query` is the semantic value of its query.

## Decision 7 — Native tests and probes

**What the native tests verify** (`tests/native.test.ts`, one instance per check):

1. **Version and settings** (P1, P2), as in Decision 1.
2. **Word lists.** `duckdb_keywords()` equals `lexer/keywords.ts`, category by category (P4).
3. **Acceptance oracle.** As in ADR 0009:
   - every `valid/` fixture executes;
   - every `rejected/invalid/` fixture fails on the engine;
   - every `rejected/out-of-scope/` fixture executes on the engine and is rejected by our parser.
4. **Formatting fidelity.** The fixture and `format(parse(fixture))` run on two fresh instances, and their catalog snapshots are equal. `tests/native/catalog.ts` reads:
   - `duckdb_schemas()`;
   - `duckdb_tables()`;
   - `duckdb_columns()`: `column_index`, `data_type`, `is_nullable`, `column_default`;
   - `duckdb_constraints()`: type, columns, expression, referenced table and columns;
   - `duckdb_indexes()`: name, uniqueness, expressions;
   - `duckdb_views()`: `sql`, with the stability of the rendered text checked by P12.

   Internal objects are excluded.

5. **Model fidelity** (model slice). `fromDatabaseSchema(JSON.parse(JSON.stringify(toDatabaseSchema(ast))))` is formatted and executed, and its snapshot equals the original's.
6. **Type text.** For every column of the valid fixtures, `duckdb_columns().data_type` equals the type as `fromDatabaseSchema` writes it. This covers every nested type in the corpus.

**Probes** (`tests/native/probes.ts`). Each probe is a native test, and its observed result is recorded in `docs/dialects-poc.md`. A probe that contradicts a decision returns the slice as `rescope`, and this ADR gains a dated revision note before the work continues.

| Probe | Question                                                                                                         | Decision it confirms                       |
| ----- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| P1    | Exact `version()` string of the pinned package                                                                   | 1                                          |
| P2    | Defaults of `preserve_identifier_case` and `enable_legacy_parser`                                                | 1, 3                                       |
| P3    | Whether `/* /* */ */` nests, an unterminated comment, `--` at end of input                                       | 3 (the inner-`/*` rule is safe either way) |
| P4    | `duckdb_keywords()` categories                                                                                   | 3                                          |
| P5    | A backslash in `'…'` is literal; adjacent literals without a newline fail                                        | 3                                          |
| P6    | Backticks and `"…"` give the same catalog name; backtick quoting is case-insensitive like `"…"`                  | 3, 6                                       |
| P7    | `duckdb_constraints()` keeps or drops a declared `CONSTRAINT name`; column and table forms are indistinguishable | 4, 6                                       |
| P8    | Inline `ENUM(…)` columns; `LIST(T)`; suffix order of `T[3][]`; canonical `data_type` text of each nested type    | 4, 5                                       |
| P9    | Accepted referential actions; foreign keys across schemas; referenced columns must be a key                      | 4, 6                                       |
| P10   | Primary keys, unique constraints and indexes on nested-type columns and on expressions                           | 4                                          |
| P11   | Each adjacent precedence pair of Decision 4                                                                      | 4                                          |
| P12   | `duckdb_views().sql` is the same for a fixture and its formatted form                                            | 7                                          |
| P13   | `GENERATED … AS IDENTITY` is rejected                                                                            | 4                                          |
| P14   | Which object kinds share a name space per schema (tables, views, indexes)                                        | 6                                          |
| P15   | Extension autoload settings can be disabled per instance, and `JSON` then fails                                  | 1, 4                                       |
| P16   | Struct field and union tag names that differ only by case are rejected                                           | 4                                          |

**Revision note (2026-12-01, DIA-14-3).** Two probe results differ from the text above. Neither changes a decision or a later slice. The results are in [docs/dialects-poc.md](dialects-poc.md#dia-14-3-native-harness-and-probes).

- **P15, `JSON`.** With autoloading disabled, `JSON` does not fail. The bindings link `json` statically (with `autocomplete`, `core_functions`, `icu` and `parquet`), and `GEOMETRY` is a core type in 2.0, so fact 15 does not hold for this build. A type from a separate extension does fail: `INET` gives "Type with name "INET" is not in the catalog, but it exists in the inet extension". P15 now asserts this. `JSON` and `GEOMETRY` stay out of the subset (Decision 4). Because the engine accepts them, their fixtures go to `rejected/out-of-scope/`, and their diagnostic must not say that they need an extension.
- **P3.** Block comments nest (`/* /* */ */` and three levels execute), and `/* /* */` is unterminated. Decision 3's inner-`/*` error stays, as Decision 3 allows.

**Revision note (2026-12-01, DIA-14-5).** P8 confirms the inline `ENUM`, the suffix order and the canonical `data_type` text of Decisions 4 and 5, with three precisions. None changes the model. The results are in [docs/dialects-poc.md](dialects-poc.md#dia-14-5-type-names-and-the-first-grammar-assembly).

- **`LIST(T)` and `ARRAY(T)`.** The server rejects both, so their fixtures go to `rejected/invalid/`. The parser keeps the committed "write T[]" error.
- **`ENUM` values.** "Non-empty" applies to the list: the server rejects `ENUM()` and accepts the value `''`, so the codec does too. Duplicate values compare case-sensitively (`ENUM('a', 'A')` is valid).
- **Field and tag names.** `data_type` quotes every keyword, unreserved ones included (`"key"`, `"name"`). Bare, it reads any keyword except reserved ones. The type-name codec writes field and tag names that way, rather than with the column-name rule.

**Revision note (2026-12-01, DIA-14-6).** P11 confirms the order of Decision 4's precedence table for every adjacent pair, so the table is unchanged. It also finds chaining rules that the order does not express; the codec records them as data in each infix step. The results are in [docs/dialects-poc.md](dialects-poc.md#dia-14-6-expressions).

- Comparisons and `IS DISTINCT FROM` never chain ("Chained comparisons are not supported").
- At level 7 only `IN` chains, and no tighter operator may follow an `IN`.
- `NOT` starts a comparison operand but no tighter one.
- DuckDB reads `a IS NULL = b` as `(a IS NULL) = b`. The codec refuses it and asks for parentheses.

**Revision note (2026-12-01, DIA-14-7).** P7 confirms Decisions 4 and 6: DuckDB accepts `CONSTRAINT name` and drops the name, and column and table forms give the same `duckdb_constraints()` rows, so `CONSTRAINT name` stays out. P9 refines Decision 6 for the model slice (DIA-14-8) without changing the grammar. The results are in [docs/dialects-poc.md](dialects-poc.md#dia-14-7-create-schema-create-table-and-the-schema-document).

- **Referential actions.** `RESTRICT` and `NO ACTION` are accepted, so their fixtures go to `rejected/out-of-scope/`. `CASCADE`, `SET NULL` and `SET DEFAULT` are refused, so theirs go to `rejected/invalid/`. The parser refuses all of them with the same message.
- **Schemas.** A foreign key never crosses schemas ("Creating foreign keys across different schemas or catalogs is not supported"), and an unqualified target is looked up in the referencing table's schema, not in `main`. `toDatabaseSchema` must therefore resolve foreign-key targets in the table's schema and give a diagnostic for a target in another schema.
- **Keys.** Referenced columns must be a primary or unique key, and a target without referenced columns must have a primary key, as Decision 6 assumes.
- **Deferral.** `DEFERRABLE`, `INITIALLY` and `DEFERRED` are syntax errors on every key, so their fixtures go to `rejected/invalid/`.

The snapshot is test code, not `src`, because live introspection belongs to the driver (ADR 0009 Decision 7).

## Decision 8 — Conformance and type cost

- `libs/duckdb/tests/conformance.test.ts` adopts the suite as MySQL does (fact 5).
  - `captureIsolation` at module load.
  - `grammarConformance("DuckDB", grammar, corpus, { data: ["lexicon"], trivia })` over a rule corpus in which every rule, the type-name rule included, has accepted and rejected inputs.
  - `modelConformance("DuckDB", { dialect, fromDatabaseSchema, schemas })`. The `dialect` is a test-local record until lowering exists, with `lowerMigration`/`encodeMigration` that fail with "DuckDB lowering is not implemented". The suite never calls them.
  - `assertIndependent` over `grammar` and a second `duckdbGrammar()`.
- `schemas` comes from `tests/conformance/corpus.ts` (the valid fixtures). It is exported in development as `@uncutsql/duckdb/conformance`.
- **Later:** `migrationConformance` runs from the driver package (lowering ADR), and DuckDB joins `apps/demo/tests/coexistence.test.ts` once `dialect` is exported.
- **Type cost.** Every slice records the `libs/duckdb` type-check instantiation count in a "DIA-14: DuckDB schema subset" section of `docs/dialects-poc.md`, measured as in the DIA-10 sections. The type-name slice also measures the recursive `DataType` AST alone. If that slice's count exceeds twice MySQL's comparable count (23,292 at DIA-10-4), it records the cause and states the AST type explicitly as an interface instead of inferring it, before the expression slice builds on it.

## Decision 9 — Follow-up ADRs and the direction for nested-type semantics

ADR 0009 left lowering, the driver and semantic resolution to ADRs 0010 and 0011. In the same way, DIA-14 needs two follow-up ADRs before its roadmap checkboxes can be ticked:

1. **DuckDB migration lowering and the driver package** (`@uncutsql/duckdb-driver`). It covers:
   - DuckDB's `ALTER TABLE` limits (which constraint and nested-type changes need a rebuild);
   - transactional DDL;
   - drop guards;
   - the exported `dialect` record with `emptyDatabaseSchema` holding `main`;
   - the history table;
   - opening a database file and DuckDB's single-writer locking;
   - introspection through the `duckdb_*` functions;
   - statement splitting with `skipDuckdbTrivia`;
   - `migrationConformance` with `NativeTargets`, and the CLI `init` entry.
2. **DuckDB semantic resolution and the nested-type vocabulary.** It extends `libs/core/src/semantic.ts`, the mapper and the TypeScript application contract in `libs/typescript`, and `libs/generator-kysely` and `libs/generator-effect`, and adds a DuckDB codegen demo.

**Chosen direction for nested types under invariant 9:**

- **New general semantic kinds, not DuckDB-specific ones.** LIST/ARRAY, STRUCT and MAP are genuinely new kinds of data: a sequence, a record with ordered named fields, and a keyed dictionary. None of them is a refinement of an existing scalar kind. They are added to `SemanticValueDomain` once, explicitly, as `list` (element, optional fixed `length`), `struct` (ordered fields) and `map` (key, value), each holding nested domains and element nullability. The exact shape is the follow-up ADR's to fix.
- **Dialect-neutral by construction.** PostgreSQL arrays, today `opaque` (fact 4), can resolve to `list` without a further vocabulary change, which ADR 0005 anticipated. Neither SQLite nor MySQL produces the new kinds, so their outputs are unchanged.
- **Mapper and generators change once, for the vocabulary,** not for DuckDB. That is invariant 9's exception: the TypeScript contract gains composite value types (array, object with ordered properties, map), and both generators render them. After that, a further dialect with nested types needs no change.
- **Not mapped to new kinds.** UNION resolves to `opaque` with a `duckdb.type.opaque` warning, as PostgreSQL does for its unmapped types. Tagged unions have no agreed portable representation, so the column needs an override, and that is the "explicit diagnostic" of DIA-14's acceptance. `ENUM` resolves to `text`, as MySQL's `enum` does (`docs/adr-0011-mysql-semantic-resolution.md:69`). `INTERVAL` resolves to `opaque` and `UUID` to `text`, as in ADR 0005. The 128-bit and unsigned integers resolve to `integer` with their bounds.
- **Why the model does not block it.** Decision 5's `dataType` keeps the element types, the ordered fields and their declared spellings, and the fixed lengths. Resolution can therefore derive every nested domain without reparsing.

**Further candidates, not required for DIA-14's acceptance:**

- `CREATE SEQUENCE` and `CREATE TYPE` need new model object kinds in core. They would serve PostgreSQL as well, so they need their own ADR.
- `DEFERRED` keys and `CONSTRAINT name` (after P7).
- A DuckDB language service (ADR 0006).

## Decision 10 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. Each updates:

- the DIA-14 progress in `docs/roadmaps/dialects.md`;
- the checklist in `libs/duckdb/DEVELOPMENT.md`;
- a subsection of "DIA-14: DuckDB schema subset" in `docs/dialects-poc.md`, with the instantiation count (Decision 8).

Paths are relative to `libs/duckdb` unless stated otherwise. No slice changes `libs/core`, `libs/codec`, `libs/sqlite`, `libs/postgresql` or `libs/mysql`. The native harness comes second because most probes gate later slices.

In the slices below, "README" and "driver README" mean the package's maintainer notes in `DEVELOPMENT.md` (checklist, Testing, records, changed messages, script formats). A package's `README.md` is user-facing: a slice updates it only when users see the change, as [CONTRIBUTING.md](../CONTRIBUTING.md) describes. A new package gets both files.

1. **DIA-14-2 — Package scaffold and trivia.**
   - Files: `package.json` (without `@duckdb/node-api`), `tsconfig.json`, `tsdown.config.ts`, `README.md`, `DEVELOPMENT.md`, `src/index.ts`, `src/tokens.ts`, `src/lexer/characters.ts`, `src/lexer/trivia.ts`; `scripts/check-codegen-boundaries.ts` (the entry and the driver ban); `pnpm-lock.yaml`.
   - Tests: `tests/trivia.test.ts` covers the whitespace class, `--`, block comments, the inner `/*` and unterminated errors, and `skipDuckdbTrivia` offsets. `tests/package.test.ts` checks the dependencies (codec, core and effect), both entry points and the absence of a `dialect` export.
   - Docs: README with scope, and `DEVELOPMENT.md` with the checklist.
2. **DIA-14-3 — Native harness and probes.**
   - Files: `package.json` (`@duckdb/node-api` `2.0.1-r.1`, the `./native-testing` export), `pnpm-lock.yaml`, `tests/native/engine.ts`, `tests/native/probes.ts`, `tests/native.test.ts`.
   - Tests: native item 1, and probes P1–P6, P13 and P15, which need no grammar. The configuration paths are covered: default, `off` with its reason, an invalid value, and a failing bindings load with its remedy.
   - Docs: README "Testing". `docs/dialects-poc.md` records the probe results, the package size and the instance start time.
3. **DIA-14-4 — Lexical layer.**
   - Files: `src/lexer/keywords.ts` (the 2.0.1 list), `lexicon.ts`, `identifier.ts`, `strings.ts`, `numbers.ts`, `operators.ts`; `src/codecs/lexical.ts`; `src/tokens.ts`.
   - Tests: `tests/lexical.test.ts` covers bare, `"…"` and backtick names, non-ASCII and `$`, case preservation, bare-or-quoted encoding, keywords after `.`, the rejected string, number and operator forms, and the isolation of lexicon copies. Native item 2 joins.
   - Docs: README.
4. **DIA-14-5 — Type names, nested types included.**
   - Files: `src/codecs/type-name.ts` (with the `lazy` knot), `src/model/data-type.ts`, `src/grammar.ts` (a first assembly holding the type knot).
   - Tests: `tests/type-name.test.ts` covers every alias with its canonical value, the decimal defaults, the rejected `VARCHAR(n)`, LIST/ARRAY suffix order, deep nesting of STRUCT/MAP/UNION/LIST, duplicate fields, the empty `STRUCT` and the out-of-scope types. Probes P8 and P16 join.
   - Docs: README. The record includes the recursive-type cost measurement of Decision 8.
5. **DIA-14-6 — Expressions.**
   - Files: `src/codecs/expression/` (members, precedence table, literals, nested constructors, references and subscripts, calls, keyword functions, casts, predicates, `CASE`), `src/grammar.ts`.
   - Tests: `tests/expression.test.ts` covers parenthesization against the table and the rejected forms. `tests/grammar.test.ts` checks that the assembly is frozen and that a round trip builds no codec. Probe P11 joins, and a differing pair changes the table in this slice.
   - Docs: README.
6. **DIA-14-7 — CREATE SCHEMA, CREATE TABLE and the document; grammar conformance.**
   - Files: `src/codecs/create-schema.ts`, `src/codecs/create-table/` (column attributes and table constraints as member records), `src/codecs/schema.ts`, `src/grammar.ts`, `src/index.ts`; `tests/fixtures/schema/{valid,rejected/invalid,rejected/out-of-scope}/` with nested-type tables.
   - Tests: `tests/create-schema.test.ts`, `tests/create-table.test.ts`, `tests/conformance.test.ts` (`grammarConformance`, isolation, independence), `tests/types.typecheck.ts`. Native items 3, 4 and 6 join, with probes P7 and P9.
   - Docs: README.
7. **DIA-14-8 — Model: namespaces, tables, constraints and nested data types.**
   - Files: `src/database.ts`, `src/model/identity.ts`, `names.ts`, `namespaces.ts`, `tables.ts`, `constraints.ts`, `data-type.ts`; `src/index.ts`; `tests/conformance/corpus.ts` and the `./conformance` export.
   - Tests: `tests/database.test.ts` covers:
     - `main` and declared schemas, reserved schema names;
     - folded keys with preserved names, and case-only references;
     - duplicates, primary-key `NOT NULL`, column-to-table constraint normalization, foreign-key targets;
     - `nextval` diagnostics, equal models for the decimal and alias spellings, and field order in the model;
     - refusal of unsupported values in `fromDatabaseSchema`.

     `modelConformance` joins with the test-local record. Native item 5 and probe P14 join.

   - Docs: README, including the over-eager constraint checks of nested updates.
8. **DIA-14-9 — Indexes.**
   - Files: `src/codecs/create-index.ts`, `src/model/indexes.ts`, `src/database.ts`, `src/grammar.ts`, `src/index.ts`.
   - Tests: `tests/create-index.test.ts`; fixtures with expression terms and unique indexes; probe P10. Conformance and the native items run over the new fixtures.
   - Docs: README.
9. **DIA-14-10 — Views.**
   - Files: `src/codecs/query/`, `src/codecs/create-view.ts`, `src/model/views.ts`, `src/database.ts`, `src/grammar.ts`, `src/index.ts`.
   - Tests: `tests/query.test.ts`, `tests/create-view.test.ts`, view fixtures across schemas, and probe P12.
   - If the slice does not fit, return `rescope`: views move to a follow-up task.
   - Docs: README.
10. **DIA-14-11 — Closure of the schema subset.**
    - Files: `docs/roadmaps/dialects.md` (progress only: no DIA-14 checkbox is ticked, since both need the follow-up ADRs), `libs/duckdb/README.md` and `libs/duckdb/DEVELOPMENT.md`, and `docs/architecture.md` (a paragraph under "Portable engine and dialect adapters" pointing to this ADR).
    - Checks: the full `pnpm check`, the native suite timing, and greps confirming that:
      - `libs/core/src` gained no `duckdb` token;
      - `libs/duckdb` imports no `@uncutsql/postgresql`, `@uncutsql/mysql` or `@uncutsql/sqlite`;
      - `libs/duckdb/src` imports no `@duckdb/` package.
11. **DIA-14-12 and DIA-14-13 — Follow-up ADRs** (Decision 9): lowering and the driver, then semantic resolution with the nested-type vocabulary. They are design tasks and may run in parallel with slices 2–10 once slice 8 has fixed the model.

## Rejected alternatives

- **Pinning 1.4 LTS or 1.5.** 1.4 is out of support, and 1.5 is not LTS. Both use the parser that 2.0 replaced (facts 9 and 11).
- **The legacy parser or a dual-parser harness.** It is a bridge that keeps 1.5 quirks (fact 11). Supporting both is two lines (ADR 0007 Decision 3).
- **The DuckDB CLI binary or a downloaded library** as the oracle. The Node package is pinned by the lockfile with integrity hashes and needs no download code. A downloader exists only to pin what npm cannot (ADR 0009 Decision 7).
- **A container** (no runtime on the development machine), or **an external-URL mode** (DuckDB has no server).
- **Reusing PostgreSQL lexer or grammar code,** by import or as a parameterized copy. No candidate is identical (Decision 3), a sibling dialect is not a foundation (invariant 1), and a flagged copy is a fork (invariant 2). DuckDB 2.0 no longer even shares PostgreSQL's parser.
- **Extracting the frozen-set guard at its fourth copy.** It is not a combinator, and it has no home (Decision 3).
- **Folding names in the AST.** DuckDB preserves spelling, and folding would rename objects in introspection and in generated code.
- **Accepting `VARCHAR(n)` and dropping the length.** It would silently keep a limit that DuckDB does not enforce (invariant 10). Keeping it in the model would make equal server states diff non-empty.
- **Accepting `ON DELETE`/`ON UPDATE` or `CONSTRAINT name` unconditionally.** DuckDB does not support cascades, and a dropped name would be silent. P7 and P9 decide any later admission.
- **Struct fields as an object keyed by name.** Core ignores object key order, so a reordered struct would diff as equal (fact 2).
- **A structured-type extension of core's model.** Core needs no knowledge of nested types to compare them (Decision 5).
- **Nested types as `opaque` only.** It would satisfy "explicit diagnostics", but it would leave nested columns without generated types in every dialect, and DIA-14 asks to extend the vocabulary.
- **DuckDB-prefixed semantic kinds** (`duckdb:struct`). The mapper would then learn a dialect, which invariant 9 forbids.
- **Sequences, identity and `CREATE TYPE` in this subset.** They need new core object kinds that no ADR has designed. Making them a side effect of DIA-14 would skip that design.
- **Three-part names.** They are ambiguous with nested schemas since 2.0, and attached catalogs are not schema.
- **Exporting a `dialect` record before lowering** (invariant 10).

## Consequences

- **No core change in the schema subset.** Nested types use the recursive `SchemaValue`, and namespaces use the existing fields with a `duckdb:` option key. Every existing model, snapshot and dialect is unaffected.
- **A fourth independent lexer**, with a comparison table recorded for later extraction decisions. Only the precedence memo is reused.
- **Formatting is canonical.** Comments, keyword case, backtick quoting, type aliases, `DECIMAL` defaults, column-level constraint placement and alias spellings are not preserved. Name spelling is preserved.
- **The native suite runs offline** after `pnpm install`. The engine binary (about 66 MB per platform) arrives as an optional dependency, and `UNCUTSQL_DUCKDB=off` is the escape.
- **Probes P1–P16 can revise this ADR** with a dated note before the dependent slice continues.
- **Follow-up ADRs** (Decision 9): DuckDB lowering and driver; DuckDB semantic resolution with the general `list`/`struct`/`map` kinds and the mapper and generator changes they need. Candidates outside DIA-14: sequences and named types as core object kinds, and a DuckDB language service.
- **DIA-14 roadmap items.** The first checkbox needs this subset and the lowering ADR's implementation. The second needs the semantic ADR's implementation.
