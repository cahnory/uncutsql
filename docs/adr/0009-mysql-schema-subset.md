# ADR 0009 — MySQL schema subset

**Accepted (DIA-10-1, 2026-11-30).** This ADR records the design decisions that the MySQL schema subset needs before implementation starts. The [multi-dialect roadmap](../roadmaps/dialects.md#dia-10--mysql) tracks implementation status. The decisions are based on the source at `d7b2d49` and on ADRs [0002](0002-multi-dialect-grammar-composition.md), [0003](0003-postgresql-schema-subset.md), [0007](0007-engine-version-capability-contracts.md) and [0008](0008-shared-components-and-conformance-suite.md). Paths are relative to the repository root. MySQL behavior refers to the [MySQL 8.4 Reference Manual](https://dev.mysql.com/doc/refman/8.4/en/); pages are cited by their file name under that URL (for example `comments.html`).

**Revised (DIA-10-14-a, 2026-11-30).** In Decision 4, "Keys in the model" previously derived unnamed `UNIQUE` names without regard to foreign keys. The server also gives names to the generated keys of foreign keys, so `FOREIGN KEY (a, b) …, UNIQUE (a)` names the `UNIQUE` `a_2`, not `a` (ADR 0010 fact 5). Derived names now follow the server's order, generated keys included. The generated keys stay unmodeled. `toDatabaseSchema` reports the colliding names that the server refuses.

This ADR covers parsing, formatting, the model and native verification of schema documents. Migration lowering, implicit-commit handling, the driver and semantic resolution are follow-up ADRs (Consequences).

## Context

- **Composition pattern.** ADR 0002 settled typed rule factories, one assembly per dialect, `lazy` at recursion knots, a per-assembly lexicon and member records (Decisions 1–3 and 7–9). The PostgreSQL assembly copies its lexicon once per call (`libs/postgresql/src/grammar.ts:116`), ties the expression with `lazy` (`:119`), builds its member records inside the assembly (`:128-142`) and returns a frozen record (`:143`). `postgresqlGrammar()` takes no argument (`:169-170`).
- **Shared foundations.** DIA-08 moved the precedence memo to `@uncutsql/codec` (`libs/codec/src/memo.ts:8`), next to `lazy` (`libs/codec/src/model.ts:133`). Every other lexical candidate stayed per dialect, and ADR 0008 names MySQL as the first chance to extract the lexer or the guard pattern (`docs/adr/0008-shared-components-and-conformance-suite.md:296`).
- **Model.** `TableIdentity` has optional `catalog` and `schema` levels (`libs/core/src/model.ts:11-15`). `DatabaseColumn.dataType` (`:24`), `DatabaseTable.options` (`:45`) and `DatabaseNamespace.options` (`:74`) are `SchemaValue`s whose keys and content are dialect-normalized. Option keys are namespaced by dialect: `sqlite:STRICT` (`libs/sqlite/src/semantic-schema.ts:26`), PostgreSQL's `predefinedOption` (`libs/postgresql/src/model/namespaces.ts:28`). `DatabaseIndex` has no options field (`model.ts:30-36`). Core validates namespaces only when `namespaces` is present (`libs/core/src/diff.ts:208`) and diffs an absent field as empty (`:326-329`).
- **Dialect contract.** `emptyDatabaseSchema` is optional and defaults to `{ tables: [] }` (`libs/core/src/dialect.ts:19-20`). PostgreSQL sets it because `public` is predefined (`libs/postgresql/src/dialect.ts:30`). The CLI loads a dialect only if it has `lowerMigration` and `encodeMigration` (`libs/cli/src/plugins.ts:61`).
- **Conformance suite.** `grammarConformance`, `modelConformance` and the `./conformance` corpus export are adopted as in `libs/conformance/README.md:65-89`. `modelConformance` calls only `parse`, `format` and `toDatabaseSchema` on the record, plus `fromDatabaseSchema` (`libs/conformance/src/model.ts:44-64`).
- **Native harness precedent.** PostgreSQL resolves `UNCUTSQL_POSTGRES=off`, `UNCUTSQL_POSTGRES_URL` and the embedded default in `resolveServerConfig` (`libs/postgresql/tests/native/server.ts:29-49`), fails with a remedy when the server cannot start (`:59-71`) and registers native tests with `{ skip: server.skip }` (`libs/postgresql/tests/native.test.ts:36`).
- **Boundaries.** `scripts/check-codegen-boundaries.ts:8-20` lists each package's project dependencies. Conformance is a test-only edge (`:52-55`, `:97-99`), and dialect `src/` files may not import a driver (`:100-107`).
- **Development platform.** macOS (Darwin 25.6) on arm64. `which mysqld mysql docker podman colima` finds none of them. The repository has no CI workflow, so `pnpm check` is the only gate (ADR 0003 Context).
- **What this session could verify.** Only the npm registry was reachable: `mysql-memory-server` 1.18.0 (2026-10-23, MIT, dependencies `semver`, `unzipper` and `signal-exit`, no install script) and `mysql2` 3.26.0 were confirmed with `pnpm view`. The MySQL release notes and manual pages were not reachable, so the patch release of Decision 1 is confirmed by DIA-10-7 before its first native run. DIA-10-7 later confirmed the patch and measured the wrapper (see Decision 7).

## Decision 1 — Pinned engine

**MySQL 8.4.13.1, of the 8.4 LTS line.**

- 8.4 is the first LTS release line. Its patch releases only fix bugs, and it stays supported for years, so the pin moves within the line without changing this design. Innovation releases (9.x) are supported only until the next one, which makes them a poor pin for a test oracle.
- **Assumed server settings**, all 8.4 defaults (`server-system-variables.html`, `sql-mode.html`). The harness asserts them (Decision 7), and the driver ADR decides how they are checked at run time:
  - `sql_mode` is `ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`. In particular it excludes `ANSI_QUOTES`, `NO_BACKSLASH_ESCAPES`, `PIPES_AS_CONCAT`, `REAL_AS_FLOAT`, `HIGH_NOT_PRECEDENCE` and `IGNORE_SPACE`.
  - `character_set_server = utf8mb4`, `collation_server = utf8mb4_0900_ai_ci`, `default_collation_for_utf8mb4 = utf8mb4_0900_ai_ci`.
  - `default_storage_engine = InnoDB`.
  - `lower_case_table_names` is not assumed. It is 0 on Linux and 2 on macOS by default (Decision 3).
- **One version, no version contract.** ADR 0007 Decision 3 holds: the dialect supports exactly one line. A second line would change at least parsing. MySQL 8.4 parses and ignores inline column `REFERENCES` (`create-table-foreign-keys.html`), which this subset therefore rejects (Decision 4). A line that enforces it would need a different rule. Supporting two lines is a separate task that designs the version contract with both as consumers.
- **Patch confirmation.** DIA-10-7 reads the 8.4 release notes. If a later 8.4 patch is current, it moves the pin and `pinnedVersion` together before the first native run. No decision here depends on the patch number. DIA-10-7 confirmed 8.4.13.1 as current on 2026-11-30, The pinned build is the 8.4.13.1 archive, identified by its file name and SHA-256 in `tests/native/download.ts`. That build reports `VERSION() = '8.4.13'` (constant `serverVersion`), so the harness asserts '8.4.13'. The checksum, not the version string, tells 8.4.13.1 apart from 8.4.13.

## Decision 2 — Package layout and published entry points

New package `libs/mysql`, published as `@uncutsql/mysql`. Its manifest mirrors `libs/postgresql/package.json`:

- `dependencies`: `@uncutsql/codec` and `@uncutsql/core` (`workspace:*`) and `effect` at `4.1.4` (`libs/postgresql/package.json:43-47`).
- `devDependencies`: `@uncutsql/conformance` (`workspace:*`) and `tsdown`. The native slice adds `mysql2` `3.24.6`, pinned exactly (Decision 7).
- `scripts`: `build`, `check`, `check:test` and `check:types`, identical to PostgreSQL's (`:37-42`).
- `exports`: `"."` → `./src/index.ts` and `"./tokens"` → `./src/tokens.ts`, mapped to `dist` in `publishConfig.exports` (`:19-36`), plus `"./package.json"`. There are also two unpublished development exports: `"./native-testing"` → `./tests/native/server.ts`, for the future driver, and `"./conformance"` → `./tests/conformance/corpus.ts` (`:16-17`).
- `tsdown.config.ts` has the entries `src/index.ts` and `src/tokens.ts`.

| Entry      | Content                                                                                                                                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.`        | `mysqlGrammar` and the default `grammar`, the published codecs (`schema`, `createDatabase`, `createTable`, `createIndex`, `createView`, `expression`, `query`, `typeName`), the AST types, `toDatabaseSchema` and `fromDatabaseSchema`  |
| `./tokens` | `trivia`, `skipMysqlTrivia`, `lexeme`, `keyword`, `punctuation`, `operator`, the name codecs, `stringValue`, `numberValue`, `mysqlLexicon`, `copyLexicon` and `freezeLexicon`. The future driver splits scripts with `skipMysqlTrivia`. |

**No `dialect` record and no `./language-service`.** The CLI would load a record without real lowering (`libs/cli/src/plugins.ts:61`), and invariant 10 forbids a loadable dialect that cannot produce a migration (ADR 0003 Decision 1). The lowering ADR adds `src/dialect.ts`, the export and the `official-plugins.json` entry. A language service follows ADR 0006 in its own task.

**Source layout.**

```text
libs/mysql/
  src/
    index.ts  tokens.ts  grammar.ts       # grammar.ts: mysqlGrammar(), the composition root
    lexer/    characters.ts trivia.ts keywords.ts lexicon.ts identifier.ts strings.ts numbers.ts operators.ts
    codecs/   lexical.ts type-name.ts expression/ query/ create-database.ts create-table/ create-index.ts create-view.ts schema.ts
    database.ts                            # toDatabaseSchema / fromDatabaseSchema
    model/    identity.ts names.ts charsets.ts data-type.ts namespaces.ts tables.ts constraints.ts indexes.ts views.ts
  tests/      *.test.ts  fixtures/schema/{valid,rejected/invalid,rejected/out-of-scope}/  conformance/corpus.ts
              native/server.ts native/catalog.ts  types.typecheck.ts
```

**Boundary script.**

- `scripts/check-codegen-boundaries.ts` gains `mysql: ["codec", "conformance", "core"]`. The existing checks then make conformance a test-only edge (`:52-55`, `:97-99`) and reject any `@uncutsql/sqlite` or `@uncutsql/postgresql` import.
- The driver ban (`:100-107`) extends to `owner === "mysql"` for `src/`. Its pattern gains `mysql`, `mysql2` and `mysql-memory-server`. The pattern is shared, so `conformance` also stays free of MySQL clients. Tests may import the client (invariant 8).

## Decision 3 — Lexical layer

MySQL has its own lexical layer in `libs/mysql/src/lexer/` and its own `lexeme`, `keyword` and `punctuation` over its own trivia, all with `R = never`. Every scanned form below that MySQL accepts but the subset does not is a **committed** `ParseError` that names it.

**Trivia** (`comments.html`). `skipMysqlTrivia(source, offset)` and `trivia: Codec<void>`:

- Whitespace is space, tab, newline, carriage return, vertical tab and form feed.
- `#` starts a comment to the end of the line.
- `--` starts a comment only when followed by whitespace or a control character. A `--` at the end of the input is also a comment. Otherwise `--` is two minus tokens, so `5--1` is `5 - (-1)`. The CLI's `-- ` header lines are therefore comments (ADR 0007 Decision 4).
- `/* … */` **does not nest**: the first `*/` closes it. An unterminated comment is a committed error at its `/*`, as in PostgreSQL (`libs/postgresql/src/lexer/trivia.ts:57-66`).
- **`/*! … */` and `/*!NNNNN … */` version comments are rejected** ("version comments are not supported: MySQL executes their content"). MySQL executes their text, so reading them as trivia would silently drop executed SQL (invariant 10). `skipMysqlTrivia` stops before them, so a driver never skips one. **`/*+ … */` optimizer hints** are rejected the same way.
- Trivia encodes to the empty string. Comments are not preserved.

**Identifiers** (`identifiers.html`, `identifier-qualifiers.html`, `identifier-length.html`).

- **Bare.** Characters `[0-9A-Za-z$_]` and U+0080–U+FFFF. MySQL also accepts names that start with a digit, such as `1abc`. The subset rejects them ("quote identifiers that start with a digit"), so a digit always starts a number. It rejects names that start with `$`, which 8.4 deprecates. It also rejects characters outside the BMP, which MySQL forbids.
- **Quoted.** `` `…` `` with ` `` ` as the escape. An empty quoted name, U+0000 and characters outside the BMP are committed errors.
- **Case.** The AST and the model keep the source spelling. MySQL never folds a name in the parser, so folding as PostgreSQL does (ADR 0003 Decision 2) would rename tables on servers with `lower_case_table_names = 0`.
- **Encoding.** A name is written bare when it matches `^[A-Za-z_][A-Za-z0-9_$]*$` and is not a keyword of any category. Otherwise it is written in backticks, with backticks doubled. Since nothing folds, `decode(encode(name)) === name`.
- **Keywords after a dot.** A word after `.` in a qualified name is read as a name even when it is reserved, as MySQL does. It is written quoted when reserved.
- **ANSI_QUOTES.** `"…"` is rejected everywhere: "double-quoted text is a string in MySQL's default sql_mode and an identifier under ANSI_QUOTES; write '…' or `…`". Formatted output contains no `"`, so it means the same with or without `ANSI_QUOTES`. Accepting `"…"` as a string would silently turn a PostgreSQL-style `CHECK ("a" > 0)` into a string comparison.

**Case sensitivity and `lower_case_table_names`** (`identifier-case-sensitivity.html`, `server-system-variables.html`).

- Database, table and view names compare case-sensitively when `lower_case_table_names` is 0 (the Linux default) and case-insensitively when it is 1 (Windows) or 2 (the macOS default). The value is fixed when the data directory is initialized. Setting 0 on a case-insensitive file system, as macOS uses, is unsupported.
- Column, index, constraint-label and alias names compare case-insensitively on every platform.
- The subset accepts only documents whose meaning is the same under all three settings. `toDatabaseSchema` reports:
  - two databases, or two tables or views of one database, whose names differ only by case;
  - a reference to a database, table or view whose spelling differs from the declaration only by case (foreign keys, `ON` of `CREATE INDEX`, view `FROM`).
- **Model keys.** Table, view and database identities keep the declared spelling. Column, index and constraint keys fold ASCII letters to lower case, like SQLite's `foldIdentifier` (`libs/sqlite/src/schema-identity.ts:8-9`), and duplicate keys are reported.
- **Known limit.** MySQL compares column names with its Unicode, accent-insensitive system collation. Two non-ASCII column names that collide only under that collation are rejected by the server, not by `toDatabaseSchema`. The server error is not silent, and the package README records the limit.
- **Native tests** compare catalog snapshots taken from the same server, so the server's own case rule applies to both sides (Decision 7). Case-collision documents are unit tests in `tests/database.test.ts`, not native fixtures, because the server's verdict depends on the setting.

**Reserved words** (`keywords.html`, `information-schema-keywords-table.html`).

- `lexer/keywords.ts` holds MySQL 8.4's keywords as two frozen arrays, reserved and non-reserved, in upper case.
- `MysqlLexicon` has `reserved` and `keywords` (every keyword) as `ReadonlySet`s. The assembly copies it into private sets, as PostgreSQL does.
- A bare name may be any non-reserved keyword. A grammar position that a non-reserved word would make ambiguous excludes it with a per-position set, as in `libs/postgresql/src/codecs/lexical.ts:94-112`.
- The native test compares both arrays with `INFORMATION_SCHEMA.KEYWORDS` (`WORD`, `RESERVED`), so the list cannot drift (Decision 7).

**Strings** (`string-literals.html`, `charset-introducer.html`).

- `'…'` with `''` and the backslash escapes of the default `sql_mode`: `\0`, `\'`, `\"`, `\b`, `\n`, `\r`, `\t`, `\Z` (0x1A) and `\\`. `\%` and `\_` keep their backslash, and any other `\x` decodes to `x`.
- Encoding always writes `'…'` with `''` for a quote, `\\` for a backslash and `\0` for NUL, and writes every other character as is. Only a value that contains a backslash or NUL is read differently under `NO_BACKSLASH_ESCAPES`. The harness asserts the mode, and the driver ADR decides the run-time check (Consequences).
- Rejected: adjacent-literal concatenation (`'a' 'b'`), charset introducers (`_utf8mb4'…'`, `N'…'`), hexadecimal and bit literals (`X'…'`, `0x…`, `B'…'`, `0b…`), `"…"` (above), and `@` user and `@@` system variables.

**Numbers** (`number-literals.html`). Decimal integers, decimals (`1.`, `.5`) and exponents, kept as source text without a sign. A number directly followed by an identifier character is a committed error ("quote identifiers that start with a digit"). `0x`/`0b` get their own message.

**Operators.** One token per operator in the subset's table (Decision 4), longest match first: `<=>` before `<=` before `<`, and `!=` and `<>` both. An unsupported operator is a committed error that names it: `||` ("deprecated logical OR in MySQL: use OR, or CONCAT for strings"), `&&`, `!`, `:=`, `->`, `->>`, `^`, `|`, `&`, `~`, `<<` and `>>`. Without `IGNORE_SPACE`, a built-in function name must be followed directly by `(` (`function-resolution.html`). The function-call rule therefore reads `(` with no trivia before it, and the encoder writes none.

**Reuse.** The lexical layer reuses no SQLite or PostgreSQL code. The candidates ADR 0008 named, compared with what MySQL needs:

| Candidate                                      | Closest existing code                                                                                                                           | Exact match?                                                                                                                                                                         | Decision                                                                                                                                              |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trivia                                         | `libs/sqlite/src/operators/trivia.ts:6-27`; `libs/postgresql/src/lexer/trivia.ts:9-66`                                                          | No. SQLite treats `--` as a comment without a following space, lets an unterminated comment run to the end and skips a BOM (`:14-21`). PostgreSQL nests. Neither reads `#` or `/*!`. | Own                                                                                                                                                   |
| Quoted identifier                              | `libs/postgresql/src/lexer/identifier.ts:22-51` (`"`, doubled, NUL and empty rejected); `libs/sqlite/src/lexer/quoted.ts:6-47` (accepts empty)  | No. PostgreSQL's has the same algorithm but a hard-coded delimiter, so its output differs (ADR 0008's test). SQLite's accepts empty names.                                           | Own. Merging needs a delimiter parameter in a lexical helper, which ADR 0008 rejected as a family package with flags.                                 |
| Lexicon and frozen sets                        | `libs/sqlite/src/lexer/lexicon.ts:13-44` (two sets, folded to upper case); `libs/postgresql/src/lexer/lexicon.ts:21-56` (four sets, lower case) | Nearly: MySQL's code matches SQLite's except the field names, which are public types (`SqliteLexicon`). The data differ, and the frozen-set residue is not a combinator.             | Own. This is the third copy of the 6-line mutation guard. A shared `wordSets` helper is reconsidered when DIA-14 adds a fourth (ADR 0008 Decision 1). |
| `lexeme` with an out-of-scope guard; `keyword` | `libs/postgresql/src/codecs/lexical.ts:19-51`; `libs/sqlite/src/operators/lexeme.ts:9-14`, `keyword.ts:9-27`                                    | No. Each reads its own module's trivia constant, PostgreSQL also runs its own guard function, and keywords are written in different case.                                            | Own. Parameterizing trivia was rejected by ADR 0002 Decision 7.                                                                                       |
| Strings                                        | `libs/postgresql/src/lexer/strings.ts:56-221`                                                                                                   | No: different escapes, and E-strings                                                                                                                                                 | Own                                                                                                                                                   |
| Numbers                                        | `libs/postgresql/src/lexer/numbers.ts:18-64`; `libs/sqlite/src/codecs/numeric-literal.ts:15-28`                                                 | No. SQLite accepts hex and `_`. PostgreSQL's messages name `0o` and `_`, but in MySQL `1_000` is an identifier.                                                                      | Own                                                                                                                                                   |
| Precedence memo                                | `libs/codec/src/memo.ts:8`                                                                                                                      | Yes                                                                                                                                                                                  | **Reused** from codec                                                                                                                                 |
| Drop-guard scratch table ("the guard pattern") | ADR 0008 Decision 1 (`docs/adr/0008-shared-components-and-conformance-suite.md:34`)                                                             | Not applicable: lowering is out of this ADR                                                                                                                                          | Decided by the lowering ADR                                                                                                                           |

## Decision 4 — The bounded subset

A schema document is a sequence of statements separated by `;`, with an optional final `;` and empty statements. Every in-scope form is parsed, formatted, mapped to the model and verified natively. Every out-of-scope form that MySQL accepts is a committed parse error naming it, or a `toDatabaseSchema` diagnostic when it needs the model. Forms MySQL itself rejects are ordinary parse errors.

**CREATE DATABASE** (`create-database.html`). `CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] name [create_option …]`, with `[DEFAULT] CHARACTER SET [=] charset` (or `CHARSET`) and `[DEFAULT] COLLATE [=] collation`.

- `SCHEMA` is a synonym. The AST keeps the spelling, and the model does not distinguish the two.
- `mysql`, `sys`, `information_schema` and `performance_schema` get a diagnostic.
- Out: `ENCRYPTION` and `READ ONLY`.

**CREATE TABLE** (`create-table.html`). `CREATE TABLE [IF NOT EXISTS] [db.]name ( element [, …] ) [table_option [[,] …]]`. An element is a column definition, a table constraint or an index definition. `IF NOT EXISTS` has no model meaning.

- Table options:
  - `ENGINE [=] InnoDB`, matched case-insensitively. Other engines are out. InnoDB is the only engine in the subset and the asserted default, so the option is parsed and formatted but has no model value.
  - `[DEFAULT] CHARACTER SET [=] charset` and `[DEFAULT] COLLATE [=] collation` (Decision 5).
- Out: `TEMPORARY`, `LIKE`, `… AS SELECT` / `… SELECT`, `PARTITION BY`, the `AUTO_INCREMENT = n` option (the counter is data state), `COMMENT`, `ROW_FORMAT`, `KEY_BLOCK_SIZE`, `STATS_*`, `TABLESPACE`, `ENCRYPTION`, `COMPRESSION`, `DATA`/`INDEX DIRECTORY`, `UNION`, `INSERT_METHOD`, `SECONDARY_ENGINE`, `ENGINE_ATTRIBUTE`, `AUTOEXTEND_SIZE` and `START TRANSACTION`.

**Column definition.** `name type [attribute …]`. The attributes:

- `NOT NULL` and `NULL`. Primary-key columns are implicitly `NOT NULL` in the model. An explicit `NULL` on one gets a diagnostic, as MySQL rejects it.
- `DEFAULT literal`, `DEFAULT now` and `DEFAULT (expr)` (`data-type-defaults.html`).
  - A literal is a signed number, a string, `TRUE`, `FALSE` or `NULL`.
  - `now` is `CURRENT_TIMESTAMP`, `NOW`, `LOCALTIME` or `LOCALTIMESTAMP`, optionally with `([fsp])`.
  - `DEFAULT 1` and `DEFAULT (1)` are different server states: a literal and an expression default. The AST and the model keep them apart: `{ literal }`, `{ now: fsp }` and `{ expression }`.
- `ON UPDATE now` (`timestamp-initialization.html`).
- `AUTO_INCREMENT`. `toDatabaseSchema` reports a second one in a table, and one whose column does not start a key.
- `[CONSTRAINT [name]] CHECK (expr)` (`create-table-check-constraints.html`).
- `UNIQUE [KEY]` and `[PRIMARY] KEY`.
- `[CHARACTER SET charset] [COLLATE collation]`, after the type (Decision 5).
- `[GENERATED ALWAYS] AS (expr) [VIRTUAL | STORED]` (`create-table-generated-columns.html`). A missing keyword decodes as `VIRTUAL`, the default, and the formatter always writes `GENERATED ALWAYS AS (…) VIRTUAL|STORED`.
- Out:
  - **inline `REFERENCES`**: "MySQL 8.4 parses and ignores inline REFERENCES; use a FOREIGN KEY table constraint" (`create-table-foreign-keys.html`). Accepting it would declare a foreign key the server never creates (invariant 10);
  - `[NOT] ENFORCED`, `VISIBLE`/`INVISIBLE`, `COMMENT`, `COLUMN_FORMAT`, `STORAGE`, `SRID`, `ENGINE_ATTRIBUTE`, `SECONDARY_ENGINE_ATTRIBUTE` and `SERIAL DEFAULT VALUE`.

**Table constraints and index definitions.**

- `[CONSTRAINT [name]] PRIMARY KEY (key_part, …)`.
- `[CONSTRAINT [name]] UNIQUE [INDEX | KEY] [index_name] (key_part, …)`.
- `{INDEX | KEY} index_name (key_part, …)`. The name is required: an unnamed non-unique index gets a server-derived name, and the model needs a stable key (`libs/core/src/model.ts:31`).
- `[CONSTRAINT [name]] FOREIGN KEY [index_name] (column, …) REFERENCES [db.]table (column, …) [ON DELETE action] [ON UPDATE action]`, where the action is `RESTRICT`, `CASCADE`, `SET NULL` or `NO ACTION`. The referenced column list is required.
- `[CONSTRAINT [name]] CHECK (expr)`.
- A key part is `column [(length)] [ASC | DESC]` or `(expr) [ASC | DESC]` (functional key parts).
- Out:
  - `SET DEFAULT`: InnoDB rejects it;
  - `MATCH FULL | PARTIAL | SIMPLE`: InnoDB ignores it, so accepting it would be silent;
  - `FULLTEXT` and `SPATIAL`, `USING BTREE | HASH`, index options (`KEY_BLOCK_SIZE`, `COMMENT`, `VISIBLE`/`INVISIBLE`, `WITH PARSER`, `ENGINE_ATTRIBUTE`) and `[NOT] ENFORCED`.
    Superseded in part by [ADR 0021](0021-mysql-index-types-and-view-characteristics.md) (PGA-08-11-b): `USING BTREE` is accepted on both servers, and `USING HASH` on MariaDB outside `PRIMARY KEY`.

**Keys in the model.** Every key except `PRIMARY KEY` and `FOREIGN KEY` is an index in MySQL. So every form maps to one `DatabaseIndex`, keyed by its folded name: `UNIQUE` as a column attribute, `UNIQUE …` and `INDEX`/`KEY` in the table, and `CREATE [UNIQUE] INDEX`. Equal declarations therefore give equal models, whichever form they use.

- An unnamed `UNIQUE` gets MySQL's derived name: the first key part's column, then `_2`, `_3`, … until no earlier key of the statement holds the name (`create-table.html`). The native fidelity checks compare index names, which verifies the derivation.
  - The earlier keys include the generated keys of foreign keys that survive the `CREATE TABLE`, in source order (ADR 0010 fact 5). `FOREIGN KEY (a, b) …, UNIQUE (a)` therefore names the `UNIQUE` `a_2`, and the reverse order names it `a`.
  - A declared name that an earlier key holds gives `DuplicateIndex`, and `primary` gives `ReservedIndexName`. This covers foreign-key constraint names and `index_name`s that name a surviving generated key. It also covers a `CREATE INDEX` name, checked after the generated keys that the new index covers are dropped.
  - A table whose server names depend on statement form gives `FormDependentIndexName` (ADR 0010, "Supporting foreign-key indexes are explicit").
  - The computation lives in the model layer, in `libs/mysql/src/model/indexes.ts`: the coverage test, the candidate walk used by `toDatabaseSchema`, and `supportIndexes`. `src/migration/names.ts` reuses it, and the model never imports migration code.
- `PRIMARY KEY`, `FOREIGN KEY` and `CHECK` are constraints with `kind` and semantic `properties`, as in PostgreSQL. An undeclared constraint name is absent from the model: MySQL derives names such as `t_chk_1` and `t_ibfk_1`, and those are not schema facts.
- Named `CHECK` and `FOREIGN KEY` constraints share one name space per database. `toDatabaseSchema` reports duplicates.
- The index that InnoDB creates implicitly for a foreign key is not modeled. The derived `UNIQUE` names and the diagnostics above still account for it. ADR 0010 writes it explicitly as a supporting index, and the driver accounts for it in introspection.

**Types** (`data-types.html`, `numeric-type-syntax.html`, `date-and-time-type-syntax.html`, `string-type-syntax.html`). A closed list. `dataType` is `{ name, … }` with the canonical lower-case name, plus only the parameters listed:

| Canonical `name`                                    | Accepted spellings                                                                         | Model parameters                                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `tinyint`, `smallint`, `mediumint`, `int`, `bigint` | `integer` → `int`; `SIGNED` accepted                                                       | `unsigned: true` when declared                                            |
| `boolean`                                           | `bool` (stored by MySQL as `tinyint(1)`)                                                   | none                                                                      |
| `decimal`                                           | `dec`, `numeric`, `fixed`                                                                  | `precision`, `scale`; bare → 10, 0; `(p)` → p, 0                          |
| `float`, `double`                                   | `double precision`, `real` → `double`; `float(p)` → `float` for p ≤ 24, `double` for 25–53 | none                                                                      |
| `date`, `year`                                      |                                                                                            | none                                                                      |
| `time`, `datetime`, `timestamp`                     |                                                                                            | `fsp` 0–6; bare → 0                                                       |
| `char`, `varchar`                                   | `character` → `char`; `char varying`, `character varying` → `varchar`                      | `length` (`char` bare → 1; `varchar` requires it); `charset`, `collation` |
| `binary`, `varbinary`                               |                                                                                            | `length` (`binary` bare → 1)                                              |
| `tinytext`, `text`, `mediumtext`, `longtext`        |                                                                                            | `charset`, `collation`                                                    |
| `tinyblob`, `blob`, `mediumblob`, `longblob`        |                                                                                            | none                                                                      |
| `enum`, `set`                                       |                                                                                            | `values` (strings, in order); `charset`, `collation`                      |
| `json`                                              |                                                                                            | none                                                                      |

Out:

- deprecated forms: integer display widths (`int(11)`, `tinyint(1)`), `ZEROFILL`, `UNSIGNED` on `decimal`/`float`/`double`, `float(M,D)`/`double(M,D)` and `year(4)`;
- `text(n)` and `blob(n)`, which pick a type by size;
- the `BINARY`, `ASCII` and `UNICODE` attributes, `NATIONAL`/`NCHAR`/`NVARCHAR`, `LONG`/`LONG VARCHAR` and `SERIAL`;
- `bit` and the spatial types.

**CREATE INDEX** (`create-index.html`). `CREATE [UNIQUE] INDEX name ON [db.]table (key_part, …)`. The index lives in its table's database and maps to the same `DatabaseIndex` as a table-level definition. Out: `FULLTEXT`, `SPATIAL`, `USING`, index options, and `ALGORITHM`/`LOCK`. Superseded in part by ADR 0021 for `USING`, as above.

**Views: in scope, as the last grammar slice** (`create-view.html`). `CREATE VIEW [db.]name [(column, …)] AS query`.

- The server records `DEFINER` and `SQL SECURITY`. They are server-derived and not modeled. Superseded in part by ADR 0021 Decision 4: a written `SQL SECURITY INVOKER` is modelled; `DEFINER` is not.
- Out: `OR REPLACE`, `ALGORITHM`, `DEFINER`, `SQL SECURITY` and `WITH [CASCADED | LOCAL] CHECK OPTION`. Superseded in part by ADR 0021 Decision 4: `SQL SECURITY` and the check option are in scope.
- If the views slice does not fit one session, views move to a follow-up task. No earlier slice depends on them.

**Out of scope, explicitly.**

- `ALTER`, `DROP`, `RENAME`, `TRUNCATE`, DML, `SET`, `USE`, `LOCK TABLES`, and the client command `DELIMITER`.
- `CREATE TRIGGER`, `PROCEDURE`, `FUNCTION`, `EVENT`, `TABLESPACE`, `SERVER`, `LOGFILE GROUP`, `RESOURCE GROUP`, `SPATIAL REFERENCE SYSTEM`, users, roles and grants.
- Partitioning, temporary tables, table comments and every option listed above.

**Expressions** used by `DEFAULT (…)`, `CHECK`, generated columns, functional key parts and views:

- Literals: numbers, strings, `TRUE`, `FALSE`, `NULL`, and typed literals `DATE '…'`, `TIME '…'` and `TIMESTAMP '…'`.
- Column references: `column`, `table.column` and `db.table.column`.
- Function calls `[db.]name(args)`, including `COUNT(*)` and `DISTINCT` arguments for views. The keyword functions `CURRENT_DATE`, `CURRENT_TIME`, `CURRENT_TIMESTAMP`, `LOCALTIME`, `LOCALTIMESTAMP`, `UTC_DATE`, `UTC_TIME`, `UTC_TIMESTAMP` and `CURRENT_USER` take optional `()`.
- `CAST(expr AS cast_type)` (`cast-functions.html`). Cast types have their own closed list, distinct from column types: `BINARY[(n)]`, `CHAR[(n)]`, `DATE`, `DATETIME[(fsp)]`, `TIME[(fsp)]`, `DECIMAL[(p[, s])]`, `SIGNED [INTEGER]`, `UNSIGNED [INTEGER]`, `DOUBLE`, `FLOAT[(p)]`, `REAL`, `JSON` and `YEAR`.
- Operators: unary `-` and `+`; `*`, `/`, `DIV`, `%`, `MOD`, binary `+` and `-`; `=`, `<=>`, `<>`, `!=`, `<`, `<=`, `>`, `>=`; `NOT`, `AND`, `XOR` and `OR`.
- Predicates: `IS [NOT] NULL | TRUE | FALSE | UNKNOWN`, `[NOT] IN (list)`, `[NOT] LIKE … [ESCAPE …]` and `[NOT] BETWEEN … AND …`.
- Simple and searched `CASE`, `expr COLLATE collation` and parentheses.
- Out: subqueries (`EXISTS`, `IN (SELECT …)`, scalar), row constructors, `INTERVAL` expressions and `DATE_ADD(… INTERVAL …)`, the special-syntax functions (`EXTRACT`, `TRIM … FROM`, `SUBSTRING … FROM`, `POSITION … IN`, `CONVERT … USING`, `CHAR … USING`), `MATCH … AGAINST`, `REGEXP`/`RLIKE`, `SOUNDS LIKE`, `MEMBER OF`, the `BINARY` operator, the JSON operators, the operators rejected by the lexer, window functions, variables and parameters.

MySQL rejects subqueries in `CHECK`, defaults, generated columns and functional key parts. Only views could use one, and the subset leaves them out there too, so there is no expression ↔ query knot.

**Precedence** (`operator-precedence.html`), from highest to lowest. Each member carries the manual's level number as data, including levels that only out-of-scope operators occupy, so adding them later renumbers nothing:

1. `INTERVAL` (out)
2. `BINARY` (out), `COLLATE`
3. `!` (out)
4. unary `-` (and `~`, out)
5. `^` (out)
6. `*`, `/`, `DIV`, `%`, `MOD`
7. binary `-` and `+`
8. `<<`, `>>` (out)
9. `&` (out)
10. `|` (out)
11. `=`, `<=>`, `>=`, `>`, `<=`, `<`, `<>`, `!=`, `IS`, `LIKE`, `IN` (and `REGEXP`, `MEMBER OF`, out)
12. `BETWEEN`, `CASE`, `WHEN`, `THEN`, `ELSE`
13. `NOT`
14. `AND`
15. `XOR`
16. `OR`

Unlike SQLite and PostgreSQL, `IS`, `LIKE` and `IN` share the comparison level, `BETWEEN` sits below it, `NOT` sits below `BETWEEN`, and `XOR` sits between `AND` and `OR`. The table is MySQL's own. The machinery follows the reimplemented pattern of ADR 0003 Decision 4: a member record carrying precedence data, one codec per precedence through `memoizeByPrecedence` from codec, and encoding that parenthesizes by comparing levels.

**Recursion.** Expression self-recursion (parentheses, arguments, `CASE`, `CAST`) goes through the per-precedence memo. Members that need the whole expression receive it through `lazy`, tied once in `mysqlGrammar()` and never inside a `decode`/`encode` callback (ADR 0002 Decision 3). `CAST` receives the cast-type codec as a parameter. Queries take the expression as a parameter. The factory takes its subquery-dependent members from a record, so the task that adds subqueries ties the knot with `lazy` without reshaping it.

**Queries, used only by views.**

- `SELECT [ALL | DISTINCT]` with result columns (`expr [[AS] alias]`, `*` and `table.*`).
- `FROM [db.]table [[AS] alias]`, with `[INNER | CROSS] JOIN` and `LEFT | RIGHT [OUTER] JOIN`, each with `ON expr` or `USING (columns)`.
- `WHERE`, `GROUP BY` expressions and `HAVING`.
- `UNION | INTERSECT | EXCEPT [ALL | DISTINCT]` (`union.html`, `intersect.html`, `except.html`).
- `ORDER BY expr [ASC | DESC]` and `LIMIT n [OFFSET m]`. `LIMIT m, n` decodes to the same AST, and the formatter writes `LIMIT n OFFSET m`.
- Out: `WITH`, derived tables, `LATERAL`, `NATURAL` and `STRAIGHT_JOIN`, `WITH ROLLUP`, `WINDOW`, `VALUES` and `TABLE` statements, `INTO`, locking clauses, index hints, `SQL_*` and `HIGH_PRIORITY` modifiers, and parenthesized compound operands.

## Decision 5 — Charsets and collations

**Core gets no charset concept.** Charsets and collations are carried in the existing dialect-normalized `SchemaValue`s. No general-purpose extension is justified: core never compares a collation except by `schemaValueEqual` (`libs/core/src/model.ts:100`), and no MySQL term enters `libs/core/src`.

| Level    | Where                                                                            | Keys                                   |
| -------- | -------------------------------------------------------------------------------- | -------------------------------------- |
| Database | `DatabaseNamespace.options`                                                      | `"mysql:charset"`, `"mysql:collation"` |
| Table    | `DatabaseTable.options`                                                          | `"mysql:charset"`, `"mysql:collation"` |
| Column   | `DatabaseColumn.dataType` of `char`, `varchar`, the text types, `enum` and `set` | `charset`, `collation`                 |

A column's charset is part of its type in MySQL's grammar (`charset-column.html`), so it belongs in `dataType`. Table and database defaults are options under the dialect prefix, as `sqlite:STRICT` is.

**The subset's charsets.** `utf8mb4`, `utf8mb3` (with its deprecated alias `utf8`, `charset-unicode-utf8.html`), `latin1` and `ascii`, with all their collations. `src/model/charsets.ts` holds the static table from 8.4's `INFORMATION_SCHEMA.COLLATIONS` and `CHARACTER_SETS`: each collation's charset, and each charset's default collation. The native test compares it with the server (Decision 7).

- Another charset gets a diagnostic. `CHARACTER SET binary` gets one too, because it turns `char` into `binary`: "use BINARY, VARBINARY or BLOB".
- `CHARACTER SET` or `COLLATE` on a type without a charset gets a diagnostic.
- A collation that does not belong to the declared charset gets a diagnostic.

**Canonicalization.** Charset and collation names are case-insensitive. `toDatabaseSchema` lower-cases them, maps `utf8` to `utf8mb3` and `utf8_…` collations to `utf8mb3_…`, and writes both keys whenever either is known:

- a collation alone implies its charset;
- a charset alone implies its default collation (`charset-table.html`, `charset-column.html`), for example `utf8mb4` → `utf8mb4_0900_ai_ci` under the asserted `default_collation_for_utf8mb4`. A column's charset without a collation takes that default, not the table's collation.

**Inheritance** (`charset-server.html`, `charset-database.html`, `charset-table.html`). MySQL resolves an undeclared value from the next level up, once, at creation. The model resolves it as far as it is statically known:

- **Column ← table.** A string column without its own charset or collation takes the table's resolved pair.
- **Table ← database.** A table in a declared database (`CREATE DATABASE d CHARSET latin1; CREATE TABLE d.t …`) without its own options takes the database's resolved pair.
- **Database ← server, and the connection's database.** These are not known statically: the server may be configured differently, and the connection's database was created outside the document. They are not resolved. A table or column with nothing declared at or above it has no charset keys, meaning "the target database's defaults".

So `CHARSET utf8mb4`, `CHARACTER SET = utf8mb4` and `DEFAULT CHARSET=utf8mb4 COLLATE utf8mb4_0900_ai_ci` give equal models, and a column that repeats its table's default equals one that omits it. Restoration diffs stay empty:

- `fromDatabaseSchema` writes both `CHARACTER SET` and `COLLATE` wherever the model has them. Re-parsing resolves the same pairs.
- Changing a table's default in the document changes the resolved pair of every inheriting column. That change is visible to lowering, which decides between `CONVERT TO CHARACTER SET` and per-column changes (lowering ADR).
- The resolved values are what introspection can observe: the server reports an effective collation for every string column.
- The model-fidelity slice checks, natively, that every resolved column pair equals `INFORMATION_SCHEMA.COLUMNS`' `CHARACTER_SET_NAME` and `COLLATION_NAME`.

## Decision 6 — Namespaces

- **A MySQL database is a `schema`** in `TableIdentity` and a `DatabaseNamespace` with `identity: { name }`. `catalog` is always omitted. MySQL reports `TABLE_CATALOG = 'def'` and `TABLE_SCHEMA` = the database, and core's namespace object sits at the schema level (`libs/core/src/model.ts:92-97`). A database in `catalog` would bypass namespace validation and diffs.
- **The connection's database is unnamed.** An unqualified object has no `schema` and means "the database the migration targets". A qualified object must name a database declared by `CREATE DATABASE` in the document. Otherwise `toDatabaseSchema` reports it: a qualifier equal to the connection's database is not knowable statically. Foreign keys and views may refer across declared databases.
- **`namespaces` is always present**, possibly empty. Core's `UndeclaredNamespace` check therefore also runs on decoded and hand-edited snapshots (`libs/core/src/diff.ts:208`).
- **No `emptyDatabaseSchema`.** No database is predefined from the document's point of view. An absent `namespaces` diffs as empty (`diff.ts:326-329`), so the default baseline `{ tables: [] }` already describes an empty target. PostgreSQL needed one only for `public` (`libs/postgresql/src/dialect.ts:30`).
- Tables and views share one name space per database, and `toDatabaseSchema` checks that, along with the case rules of Decision 3.

## Decision 7 — Native MySQL tests

**Alternatives compared.**

| Option                                                                                       | Provisioning                                                                                                                                                                      | Lifecycle control                                             | On the development Mac (arm64, no Docker)                                      |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **`mysql-memory-server` 1.18.0** (downloaded binary)                                         | Downloads the official MySQL build for the platform on first use and caches it outside the repository. No install script, so no `allowBuilds` entry (`pnpm-workspace.yaml:5-14`). | Starts and stops one `mysqld` per call, with a version option | Runs, but selects the 8.4.13 archive, not the pinned 8.4.13.1 (revision note). |
| External server through `UNCUTSQL_MYSQL_URL` (container, Homebrew `mysql@8.4`, a CI service) | Outside the repository                                                                                                                                                            | None. The server is shared and must be dedicated to tests.    | Needs an install the machine does not have                                     |
| Own downloader with a pinned SHA-256                                                         | A test helper fetches and checks the exact archive                                                                                                                                | Full                                                          | Possible, but more code: tar.xz extraction on Linux needs the system `tar`     |
| Container by default (Docker, testcontainers)                                                | Container runtime                                                                                                                                                                 | Full                                                          | No runtime is installed (Context)                                              |

**Decision.**

- The default is an own downloader in test code, `libs/mysql/tests/native/download.ts`, with a pinned SHA-256 per platform. `mysql-memory-server` is not used.
- `UNCUTSQL_MYSQL_URL` selects an external server.
- A container default is not adopted.

**Revised by DIA-10-7-a, 2026-11-30.** DIA-10-7 measured `mysql-memory-server` 1.18.0 on the development platform. It cannot select the pinned patch 8.4.13.1 (Decision 1), so the default is the downloader below. The alternatives table is kept as the comparison. Measured wrapper results:

- It runs on macOS 26 arm64 and selects the 8.4.13 archive, not the pinned 8.4.13.1 build.
- It downloads 165 MB over HTTPS from `cdn.mysql.com` and caches it in `os.tmpdir()/mysqlmsn/binaries` (637 MB extracted).
- Startup takes 21.6 s on the first run and 7.4 s once cached.
- The server binds 127.0.0.1 with a socket in a temporary directory, but the X plugin listens on `*` unless `xEnabled` is `"OFF"`.
- The settings match Decision 1, and `lower_case_table_names` is 2.
- Check 2 fails for 8.4.13.1.

**Revised by DIA-10-7-b-a, 2026-11-30.** The pinned build is the official archive `mysql-8.4.13.1-macos15-arm64.tar.gz` (165,361,031 bytes; MD5 `caf8e9207d6a99585448690cd3802599`, matching the published value). The server it starts reports `VERSION() = '8.4.13'`, and `mysqld --version` prints `Ver 8.4.13`. The hotfix build keeps the 8.4.13 version string, so the pin is the archive (file name and SHA-256), not `VERSION()`. `mysql-memory-server` fetches the 8.4.13 archive, so the downloader stays the default.

**Downloader.**

- A table keyed by `${process.platform}-${process.arch}` maps each platform to the official "Compressed TAR Archive" file name under `https://cdn.mysql.com/Downloads/MySQL-8.4/` and its SHA-256.
- `darwin-arm64` is required. Other platforms are added only if the implementer computes their SHA-256 from the official archive. An unpinned platform fails with the remedy (`UNCUTSQL_MYSQL_URL` or `UNCUTSQL_MYSQL=off`).
- The SHA-256 is computed by the implementer from the official download and cross-checked against the MD5 that MySQL publishes for that file.
- The archive is downloaded over HTTPS only to a temporary file and verified before extraction. A mismatch deletes the file and fails.
- Extraction uses the system `tar` (xz support is needed for Linux `.tar.xz`) into a staging directory, renamed atomically into the cache.
- The cache is outside the repository: `join(os.tmpdir(), "uncutsql-mysql", "<version>-<platform>")`. A cached, extracted tree is reused without a network call.
  **Amended (2026-12-04)**: the cache root is the user cache directory (`env-paths`: `~/Library/Caches/uncutsql-mysql` on macOS, `$XDG_CACHE_HOME` or `~/.cache` on Linux), because macOS deletes old files under `os.tmpdir()` and left partial server trees there.
- The server is initialized with `mysqld --no-defaults --initialize-insecure` in a fresh `mkdtemp` directory.
- It starts with `--no-defaults`, `--skip-networking` (socket in that temp directory only), `--mysqlx=OFF`, plus explicit datadir, socket, pid-file, tmpdir and log-error paths in that directory.
- Readiness is the first successful connection, with a bounded timeout.
- Stop with SHUTDOWN or SIGTERM, wait for the process to exit, then remove the directory.
- Clients connect over `socketPath` as root with no password.

Unlike `embedded-postgres` (ADR 0003 Decision 6), the server binary is not installed by `pnpm install` and not pinned by `pnpm-lock.yaml`. The first native run downloads it. The downloader, its pinned checksum and the version assertion together pin the server. Only the checksum separates the patch builds.

**Wrapper checks (DIA-10-7; results in the revision note):**

1. It runs on the development platform: macOS 26 on arm64.
2. It selects the exact pinned version.
3. It downloads over HTTPS from MySQL's distribution site, and its cache directory. The slice records both, with the download size and the startup time.
4. The server listens only on loopback or a socket in a temporary directory.
5. The default `sql_mode` and the other asserted settings hold.

Check 2 failed, so the downloader replaced the wrapper as the default.

**Environment rules** (as ADR 0003 Decision 6 and ADR 0008 Decision 3), implemented in `tests/native/server.ts` with the shape of `libs/postgresql/tests/native/server.ts:13-71`:

- `UNCUTSQL_MYSQL_URL=mysql://user[:password]@host[:port]` uses an external server. Any other URL scheme is a configuration error.
- `UNCUTSQL_MYSQL=off` registers every native test as skipped with `offReason`: "UNCUTSQL_MYSQL=off: native MySQL tests are disabled (unset it to run them)". The reporter shows it. The runner and release checks never set it.
- Any other value of `UNCUTSQL_MYSQL`, a malformed URL, a failed download or a server that cannot start **fails** the run with the underlying error and the remedy: network access for the first download, `UNCUTSQL_MYSQL_URL`, or `UNCUTSQL_MYSQL=off`. Native tests never skip on their own.
- **One server per process.** All native checks live in `tests/native.test.ts`, because `node --test` runs each file in its own process.
- **Fresh databases per check.** Each check creates a database `uncutsql_<n>` and connects with it as the default database, so it receives the unqualified objects. Afterwards the check drops it, along with every database the fixture created, found by comparing `SHOW DATABASES` before and after. Fixtures that run `CREATE DATABASE` therefore need a server dedicated to tests, which the URL rule states.
- **Client:** `mysql2` `3.24.6`, pinned exactly, the newest release that passes the workspace `minimumReleaseAge` policy, with no release-age exclusion in `pnpm-workspace.yaml`. It is used from tests only, with `multipleStatements` to execute fixtures. Every connection passes `flags: ["-IGNORE_SPACE"]`, because `mysql2` otherwise adds `IGNORE_SPACE` to the session `sql_mode` and breaks Decision 1's settings.

**What the native tests verify** (`tests/native.test.ts`):

1. **Version and settings.** The first test asserts `VERSION() = '8.4.13'` (`serverVersion`) and the settings of Decision 1. `pinnedVersion` ('8.4.13.1') names the archive and the cache directory. It records `@@lower_case_table_names` in its output. A different server, including another MySQL-family server, fails here.
2. **Word lists.** `INFORMATION_SCHEMA.KEYWORDS` equals `lexer/keywords.ts`.
3. **Collation table.** `INFORMATION_SCHEMA.COLLATIONS` and `CHARACTER_SETS`, restricted to the subset's charsets, equal `model/charsets.ts`.
4. **Acceptance oracle.** As in PostgreSQL:
   - every `tests/fixtures/schema/valid/*.sql` file executes;
   - every `rejected/invalid/` file is rejected by the server too;
   - every `rejected/out-of-scope/` file is **accepted by the server** and rejected by our parser.
5. **Formatting fidelity.** The fixture and `format(parse(fixture))` run one after the other on fresh databases, and their catalog snapshots are equal. `tests/native/catalog.ts` reads `INFORMATION_SCHEMA`:
   - `SCHEMATA` (default charset and collation);
   - `TABLES` (`ENGINE`, `TABLE_COLLATION`);
   - `COLUMNS` (`ORDINAL_POSITION`, `COLUMN_TYPE`, `IS_NULLABLE`, `COLUMN_DEFAULT`, `EXTRA`, `CHARACTER_SET_NAME`, `COLLATION_NAME`, `GENERATION_EXPRESSION`);
   - `STATISTICS` (index name, uniqueness, order, column or `EXPRESSION`, `SUB_PART`, `COLLATION`);
   - `TABLE_CONSTRAINTS`, `KEY_COLUMN_USAGE`, `REFERENTIAL_CONSTRAINTS` and `CHECK_CONSTRAINTS`;
   - `VIEWS.VIEW_DEFINITION`.

   Database names are compared relative to the per-check default database.

6. **Model fidelity** (model slice). `fromDatabaseSchema(JSON.parse(JSON.stringify(toDatabaseSchema(ast))))` is formatted and executed, and its catalog snapshot equals the original's. Resolved column charsets equal the server's (Decision 5).

The snapshot is test code, not `src`, because live introspection belongs to the driver. The driver ADR decides whether to share it, as ADR 0008 kept PostgreSQL's two copies apart.

## Decision 8 — Conformance

`libs/mysql/tests/conformance.test.ts` adopts `@uncutsql/conformance` as PostgreSQL does (`libs/postgresql/tests/conformance.test.ts:92,385,405`):

- `captureIsolation` at module load, then `grammarConformance("MySQL", grammar, corpus, { data: ["lexicon"], trivia })` over a rule corpus in which every rule has accepted and rejected inputs.
- `modelConformance("MySQL", { dialect, fromDatabaseSchema, schemas })`. Until lowering exists, `dialect` is a **test-local record**: `name: "mysql"`, `parse`, `format` and `toDatabaseSchema` from the package, and `lowerMigration`/`encodeMigration` that fail with "MySQL lowering is not implemented". The suite never calls them (`libs/conformance/src/model.ts:44-64`). The record is not exported, which keeps Decision 2. The lowering ADR replaces it with the exported `dialect`.
- `assertIndependent` over `grammar` and a second `mysqlGrammar()`.
- `schemas` comes from `tests/conformance/corpus.ts` (`tests/fixtures/schema/valid/*.sql`, as `libs/postgresql/tests/conformance/corpus.ts:7-15`), exported in development as `@uncutsql/mysql/conformance`.
- Dialect-specific tests stay beside the suite calls: rejected and out-of-scope fixtures, case and charset diagnostics, and the index-name derivation.
- **Later:**
  - `migrationConformance` runs from the MySQL driver's tests, with its executor and `NativeTargets` (driver ADR);
  - the coexistence check in `apps/demo/tests/coexistence.test.ts` gains MySQL once the package exports `dialect` and the demo depends on it.

## Decision 9 — Readiness for MariaDB (DIA-11)

- `mysqlGrammar()` takes no argument and adds **no override hook**. ADR 0002 adds hooks only when a real target needs one, and MariaDB's needs are DIA-11's to establish.
- The member records are still built as plain frozen records inside the assembly, as PostgreSQL does (`libs/postgresql/src/grammar.ts:128-142`): column attributes, table elements (constraints and index definitions), table options, database options, type names, cast types, expression members with their precedence data, and statement kinds. The lexicon is assembly data. DIA-11 can then add hooks over these records without changing a rule factory.
- `libs/mysql` contains no MariaDB-specific code, names and tests. It never branches on a server flavor (invariant 1). The version assertion rejects any server that is not the pinned MySQL without naming one. The closure slice greps `libs/mysql` for `mariadb`, case-insensitively, and expects nothing.

## Decision 10 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. It updates:

- the DIA-10 progress in `docs/roadmaps/dialects.md`;
- the checklist in `libs/mysql/README.md`, in the format of `libs/postgresql/README.md`;
- a subsection of a "DIA-10: MySQL schema subset" section in `docs/dialects-poc.md`, with the `libs/mysql` type-check instantiation count, measured as in the DIA-03 sections.

Paths are relative to `libs/mysql` unless stated otherwise. No slice changes `libs/core`, `libs/codec`, `libs/sqlite` or `libs/postgresql`.

1. **DIA-10-2 — Package scaffold and trivia.**
   - Files: `package.json` (Decision 2, without the native dev dependencies), `tsconfig.json` and `tsdown.config.ts` (as PostgreSQL's), `README.md`, `src/index.ts`, `src/tokens.ts`, `src/lexer/characters.ts`, `src/lexer/trivia.ts`; `scripts/check-codegen-boundaries.ts` (the `mysql` entry and the driver ban); `pnpm-lock.yaml`.
   - Tests: `tests/trivia.test.ts` covers the whitespace class, `#`, `-- ` against `--x` and `--` at the end of the input, non-nesting, unterminated comments, the `/*!` and `/*+` rejections and `skipMysqlTrivia` offsets. `tests/package.test.ts` checks that the dependencies are exactly codec, core and effect, that both entry points import, and that there is no `dialect` export.
   - Docs: the README with its scope and checklist.
2. **DIA-10-3 — Lexical layer.**
   - Files: `src/lexer/keywords.ts`, `lexicon.ts`, `identifier.ts`, `strings.ts`, `numbers.ts` and `operators.ts`; `src/codecs/lexical.ts` (`lexeme` with the out-of-scope token guard, `keyword`, `punctuation`, `operator` and the name codecs); `src/tokens.ts`.
   - Tests: `tests/lexical.test.ts` covers bare and backtick names, digit-leading and `$`-leading names, non-BMP characters, empty quoted names, case preservation, bare-or-quoted encoding, reserved words after `.`, the rejection of `"…"`, string escapes and their encoding, introducers and hex and bit literals, numbers, the rejected operators, `(` directly after a function name, and that the lexicon copy ignores later mutation.
   - Docs: README.
3. **DIA-10-4 — Type names and the charset table.**
   - Files: `src/codecs/type-name.ts`, `src/model/data-type.ts`, `src/model/charsets.ts`.
   - Tests: `tests/type-name.test.ts` covers every spelling with its canonical value, decimal and `fsp` defaults, `float(p)`, `enum`/`set` values with charsets, and the deprecated and out-of-scope forms. `tests/charsets.test.ts` covers aliases, implied charsets and default collations, and mismatches.
   - Docs: README.
4. **DIA-10-5 — Expressions and the first assembly.**
   - Files: `src/codecs/expression/` (members, precedence table, family, literals, references, function calls, keyword functions, `CAST` with cast types, predicates, `CASE`, `COLLATE`); `src/grammar.ts` (`mysqlGrammar()` with `lazy`).
   - Tests: `tests/expression.test.ts` covers precedence and parenthesization against Decision 4's table, the `NOT`/`BETWEEN`/`XOR` levels and the rejected forms. `tests/grammar.test.ts` checks that the assembly is frozen and that a round trip builds no codec.
   - Docs: README.
5. **DIA-10-6 — CREATE DATABASE, CREATE TABLE and the document; grammar conformance.**
   - Files: `src/codecs/create-database.ts`, `src/codecs/create-table/` (column attributes, table elements and table options as member records), `src/codecs/schema.ts`, `src/grammar.ts`, `src/index.ts`; `tests/fixtures/schema/{valid,rejected/invalid,rejected/out-of-scope}/`.
   - Tests: `tests/create-database.test.ts`, `tests/create-table.test.ts` (the three default forms, inline `REFERENCES` rejected, generated columns) and `tests/conformance.test.ts` with `grammarConformance`, isolation and independence. `tests/types.typecheck.ts` covers the published AST types.
   - Docs: README.
6. **DIA-10-7 — Native harness.**
   - Files: `package.json` (`mysql2`, the `./native-testing` export), `pnpm-lock.yaml`, `tests/native/download.ts`, `tests/native/server.ts`, `tests/native/catalog.ts`, `tests/native.test.ts`.
   - Split (DIA-10-7-a): DIA-10-7-b takes the downloader, server, configuration tests and item 1; DIA-10-7-c takes the catalog, items 2–5 and the docs.
   - The patch is confirmed (Decision 1): `VERSION()` must equal `8.4.13` (`serverVersion`), and the downloaded archive must match the pinned 8.4.13.1 SHA-256.
   - Tests: native items 1–5 for the slice 5 corpus, and the configuration paths: default, `off` with its reason, URL, malformed values, and a failing start with its remedy.
   - Docs: README "Testing" (environment variables, first-run download). `docs/dialects-poc.md` records the startup time, the download size and the `lower_case_table_names` seen on macOS.
   - If an item fails, return `rescope` (Decision 7).
7. **DIA-10-8 — Model: databases, tables, constraints and charsets.**
   - Files: `src/database.ts`, `src/model/identity.ts`, `names.ts`, `namespaces.ts`, `tables.ts` and `constraints.ts`, charset resolution in `src/model/charsets.ts`, `src/index.ts`; `tests/conformance/corpus.ts` and the `./conformance` export.
   - Tests: `tests/database.test.ts` covers identities and qualifiers, undeclared databases, system database names, case collisions and case-only reference mismatches, primary-key `NOT NULL`, `AUTO_INCREMENT` rules, duplicate `CHECK`/foreign key names, charset inheritance and canonicalization, and refusal of unsupported model values in `fromDatabaseSchema`. `modelConformance` joins `tests/conformance.test.ts` with the test-local record. Native item 6, with the charset comparison, joins `tests/native.test.ts`.
   - Docs: README, including the non-ASCII column-name limit.
8. **DIA-10-9 — Indexes.**
   - Files: `src/codecs/create-index.ts`, `src/model/indexes.ts`, `src/database.ts`, `src/grammar.ts`, `src/index.ts`.
   - Tests: `tests/create-index.test.ts`; fixtures with prefix and functional key parts, `ASC`/`DESC`, and unnamed `UNIQUE` with `_2` derivation; equal models for the table-level and `CREATE INDEX` forms; conformance and native items for the new fixtures.
   - Docs: README.
9. **DIA-10-10 — Views.**
   - Files: `src/codecs/query/` (select core, result columns, from and joins, compound, order and limit), `src/codecs/create-view.ts`, `src/model/views.ts`, `src/database.ts`, `src/grammar.ts`, `src/index.ts`.
   - Tests: `tests/query.test.ts`, `tests/create-view.test.ts`, view fixtures across declared databases, and `VIEW_DEFINITION` equality natively.
   - Docs: README.
   - If the slice does not fit, return `rescope`: views move to a follow-up task.
10. **DIA-10-11 — Closure of the schema subset.**
    - Files: `docs/roadmaps/dialects.md` (progress only: no DIA-10 checkbox is ticked, since both items need lowering, the driver or implicit commits), `libs/mysql/README.md` (final checklist), and `docs/architecture.md` (a paragraph under "Portable engine and dialect adapters" pointing to this ADR).
    - Checks: the full `pnpm check`, the native suite timing, and greps confirming that:
      - `libs/core/src` gained no `mysql`, `charset` or `collation` token;
      - `libs/mysql` contains no `mariadb`;
      - `libs/mysql/src` imports no client.

## Rejected alternatives

- **`mysql-memory-server` as the default harness.** Its version list ends at 8.4.13, so it downloads the 8.4.13 archive and cannot fetch the pinned 8.4.13.1 build (Decision 1). Both report `VERSION()` '8.4.13', so only the archive checksum tells them apart. Pinning 8.4.13 would contradict Decision 1.
- **Reusing SQLite or PostgreSQL lexer code, or a SQL-family lexer package.** No candidate matches exactly (Decision 3). A parameterized merge would be a modified copy with flags (invariant 2, ADR 0008).
- **Folding names in the AST, as PostgreSQL does.** MySQL never folds in the parser, and folding would rename tables where `lower_case_table_names = 0`.
- **Case-insensitive identity keys for tables and databases** (the semantics of settings 1 and 2). They would merge distinct tables on Linux. The subset instead rejects documents whose meaning depends on the setting.
- **A charset field in core**, such as `DatabaseColumn.charset`. Invariant 7 forbids it, and no core code needs it: diffs compare the `SchemaValue`s.
- **Declared-only charsets**, without resolution. Equal server states would diff non-empty, and introspection cannot tell a declared collation from an inherited one.
- **Resolving through server defaults.** They are server configuration, not schema, and the connection's database is not described by the document.
- **Accepting `"…"`**, as a string or as an identifier under `ANSI_QUOTES`. Either choice makes a document's meaning depend on `sql_mode`.
- **Version comments as trivia, or as their content.** The first silently drops executed SQL. The second makes parsing depend on the server version.
- **Accepting inline `REFERENCES`.** It would model a foreign key that MySQL 8.4 does not create.
- **Databases in `catalog`.** That bypasses core's namespace validation and diff (Decision 6).
- **A predefined namespace and `emptyDatabaseSchema`.** MySQL has no fixed database name, and the connection's database is unnamed.
- **Exporting a `dialect` record before lowering.** It would be a loadable dialect that cannot produce a migration (invariant 10).
- **A container as the default harness** (no runtime on the development machine), **a Homebrew-installed `mysqld`** (an unpinned install outside the repository), or **MariaDB as a stand-in** (a different engine).
- **Supporting a 9.x Innovation release, or two lines.** See Decision 1 and ADR 0007 Decision 3.
- **An override hook for MariaDB now.** It has no consumer before DIA-11 (ADR 0002).

## Consequences

- **No core change.** Charsets, collations, databases and case rules use existing model fields with `mysql:` option keys. Every existing model, snapshot and dialect is unaffected.
- **A third independent lexer.** The comparison table in Decision 3 is the record for DIA-14 and later extractions. Only the precedence memo is reused.
- **Formatting is canonical,** as in the other dialects. Comments, keyword case, identifier quoting, string escapes, alias spellings and `LIMIT m, n` are not preserved. Name spelling is, because MySQL names are not folded.
- **The native suite** downloads a MySQL build on its first run. That needs network access once, and `UNCUTSQL_MYSQL=off` is the offline escape. Size and startup time are recorded by DIA-10-7.
- **Follow-up ADRs, out of this one:**
  - **MySQL migration lowering and implicit commits.** Every DDL statement commits implicitly (`implicit-commit.html`), so this ADR covers partial failure, resumption and diagnostics. It also answers the `ExecutionResult` question that ADR 0007 Decision 1 deferred to DIA-10, and decides `supportsDropGuards` and the drop-guard form (the "guard pattern" of ADR 0008). It covers charset-change lowering, unique-key forms and the exported `dialect` record.
  - **MySQL driver package.** Connection, the version check, run-time checks of `sql_mode` (`ANSI_QUOTES`, `NO_BACKSLASH_ESCAPES`) and `lower_case_table_names`, the history table, statement splitting with `skipMysqlTrivia`, introspection (implicit foreign key indexes, server-derived names, the connection's database defaults), and `migrationConformance` with `NativeTargets`.
  - **MySQL semantic resolution and code generation** (ADR 0005's counterpart): `boolean`, unsigned ranges, `enum`/`set`, and generated and `AUTO_INCREMENT` write policies.
  - **Language service** (ADR 0006's counterpart), and MySQL in the demo's coexistence check once `dialect` is exported.
- **Migrations and driver: [ADR 0010](0010-mysql-migrations-and-driver.md)** (DIA-10-12) decides the first two follow-ups. It covers lowering, statement ordering, the script protocol with per-statement progress and resumption, drop guards as `CHECK` constraints, the exported `dialect` record without `emptyDatabaseSchema`, and the `@uncutsql/mysql-driver` package. It leaves core unchanged.
- **Semantic resolution and code generation: [ADR 0011](0011-mysql-semantic-resolution.md)** (DIA-10-13) decides the third follow-up. It maps every type to the existing vocabulary (`boolean` as advisory, `time` as `opaque`), adds no vocabulary, and depends on ADR 0010's `dialect` record for its wiring and demo slices.
- **DIA-10 roadmap items.** Charsets and collations are modeled by DIA-10-8. The second DIA-10 checkbox also requires implicit-commit handling, so no checkbox is ticked by this subset.
