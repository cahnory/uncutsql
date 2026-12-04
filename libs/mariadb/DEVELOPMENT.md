# @uncutsql/mariadb — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

**Scope.** MariaDB 12.3.4 (12.3 LTS), composed over `@uncutsql/mysql` through flavor-free hooks,
as decided in [ADR 0012](../../docs/adr/0012-mariadb-target.md). This package has no
database-driver dependency, and `libs/mysql` never names it.

## Progress at a glance

**Checked means implemented within the stated limits.** The checklist follows the slices of
[ADR 0012, Decision 8](../../docs/adr/0012-mariadb-target.md).

- [x] 1. DIA-11-2, harness and package scaffold: the MySQL harness takes a distribution record,
      the pinned 12.3.4 server is built or downloaded by checksum, native item 1 (P1) and the
      configuration paths are tested.
- [x] 2. DIA-11-3, probes P2–P20: `tests/native/probes.ts` asserts each observation natively, and
      [ADR 0012's amendment](../../docs/adr/0012-mariadb-target.md#probe-results-dia-11-3-2026-12-01)
      lists the hooks the later slices need.
- [x] 3. DIA-11-4, per-assembly trivia and tokens in `libs/mysql`: `mysqlGrammar({ trivia })`
      builds every token from the hook's comment rules
      ([MySQL notes](../mysql/DEVELOPMENT.md#grammar-hooks)).
- [x] 4. DIA-11-5, grammar hooks in `libs/mysql`: `mysqlGrammar` takes `lexicon`, `typeNames`,
      `castTypes` and `keyParts`, and its grammar messages name the server, not MySQL
      ([MySQL notes](../mysql/DEVELOPMENT.md#grammar-hooks)).
- [x] 5. MariaDB grammar (DIA-11-7, DIA-11-8): word lists, trivia and the `mariadbGrammar()`
      assembly ([Grammar](#grammar)), the fixtures and conformance corpus, and native items 2, 4
      and 5 ([Testing](#testing)). Native item 3 compares the charset table, so it lands with the
      model (slice 6).
- [x] 6. Model (DIA-11-9, DIA-11-10): `mysqlModel(profile)` in `libs/mysql`, then MariaDB's
      profile, `toDatabaseSchema` and `fromDatabaseSchema` ([Model](#model)), `modelConformance`
      and native items 3 and 6.
- [x] 7. Lowering and the `dialect` record (DIA-11-11, DIA-11-12): `mysqlLowering(profile)` in
      `libs/mysql`, then MariaDB's profile ([Lowering](#lowering)), the
      [dialect record](#dialect-record), and native derived names, corpus migrations and pair
      cases.
- [x] 8. Driver hooks in `libs/mysql-driver` (DIA-11-13): `mysqlExecutor(profile)`
      ([MySQL driver notes](../mysql-driver/DEVELOPMENT.md#driver-profile)).
- [x] 9. MariaDB driver: connection, introspection and fingerprint (DIA-11-14):
      [`libs/mariadb-driver`](../mariadb-driver/DEVELOPMENT.md), with `omittedAction: "RESTRICT"`
      in the [lowering profile](#lowering).
- [x] 10. MariaDB driver: execution and partial failure (DIA-11-15, DIA-11-16):
      [`libs/mariadb-driver`](../mariadb-driver/DEVELOPMENT.md#partial-failure-and-resumption),
      with a `guard` field in MySQL's driver profile.
- [x] 11. CLI and end-to-end (DIA-11-17): `official-plugins.json` lists MariaDB, and
      `apps/demo/tests/mariadb.test.ts` and `coexistence.test.ts` cover it.
- [x] 12. Closure (DIA-11-18): the native suites pass, and the greps are clean ([record](../../docs/dialects-poc.md#dia-11-18-closure)).

## Grammar

`src/grammar.ts` builds `mariadbGrammar()` by calling `mysqlGrammar` from `@uncutsql/mysql`
with hooks; it copies no MySQL rule. The record type is `MysqlGrammar` (exported as
`MariadbGrammar`), so the AST is MySQL's. Each call builds an independent grammar; `grammar` is
the default instance and the published codecs are its fields.

| Hook                 | MariaDB value                                                                                            | ADR 0012 row or probe |
| -------------------- | -------------------------------------------------------------------------------------------------------- | --------------------- |
| `trivia`             | MySQL's rejections plus `/*M!` (case-sensitive), from `src/lexer/trivia.ts`                              | Row 2, P3             |
| `lexicon`            | `src/lexer/keywords.ts`: the 686 name-like `KEYWORDS` words, 247 reserved; MySQL's lists are dropped     | Row 4, P4             |
| `typeNames`          | `json` rejected with row 9's message; `uuid`, `inet4` and `inet6` rejected by name                       | Rows 8, 9             |
| `castTypes`          | Without `json`, `real` and `year`; `float` takes no parameter                                            | Row 11, P7            |
| `keyParts`           | `Expression` wrapped in `rejectingMember`                                                                | Row 17                |
| `columnAttributes`   | `ConstraintCheck` wrapped in `rejectingMember`                                                           | P12                   |
| `columnCombinations` | MySQL's rule, plus: no `NULL`, `NOT NULL` or `PRIMARY KEY` after `Generated`; at most one column `Check` | P11, P12              |
| `indexTypes`         | `HASH` accepted (MySQL refuses it)                                                                       | ADR 0021, I1–I4       |

The messages are exported constants of `src/grammar.ts` and `src/lexer/trivia.ts`; each names
MariaDB, which `libs/mysql` never does. `src/tokens.ts` (`./tokens`) builds `trivia` and
`skipMariadbTrivia` with MySQL's `triviaCodec` and `triviaSkipper`.

## Model

`src/model.ts` builds `toDatabaseSchema` and `fromDatabaseSchema` with one
`mysqlModel(mariadbModelProfile)` call; it copies no MySQL model code. Option keys stay
`mysql:charset` and `mysql:collation`.

| Profile field         | MariaDB value                                                                                                    | ADR 0012 row, probe   |
| --------------------- | ---------------------------------------------------------------------------------------------------------------- | --------------------- |
| `charsets`            | `src/charsets.ts`: the subset's collations by full name, the `0900` aliases as their own names, MariaDB defaults | Rows 14, 15, P9       |
| `constraintNameScope` | Per table: `CHECK` names, and each foreign key's constraint name, else its `index_name`                          | Row 23, P12, P13      |
| `usableKeyPart`       | No prefix length; a `DESC` part covers a foreign key                                                             | Row 24, P13           |
| `renameRule`          | `mariadbRenameRule`: `RENAME TABLE` keeps every constraint name                                                  | P14                   |
| `indexTypes`          | `["HASH"]`: `USING HASH` is `mysql:using: "HASH"`                                                                | ADR 0021, I1–I4       |
| `impliedIndexType`    | `mariadbImpliedIndexType`: `HASH` for a long unique key (see below)                                              | ADR 0021, PGA-08-11-b |

The charset table is `COLLATION_CHARACTER_SET_APPLICABILITY`'s `FULL_COLLATION_NAME`s (4, 10,
219 and 262 rows), not `COLLATIONS` (4, 10, 35 and 78): only the former lists the `uca1400`
collations, the utf8 defaults among them. A charset declared without `COLLATE` takes that
charset's default, whatever the table's or the database's collation. `utf8` and `utf8_…` mean
`utf8mb3` (MySQL's charset rules). Derived constraint names (`CONSTRAINT_<n>`, column-named
checks, numbered foreign keys) belong to [lowering](#lowering).

Index types (PGA-08-11-b probes, recorded in
[the adoption record](../../docs/postgresql-adoption.md#pga-08-11-b--mysql-and-mariadb-index-types)):
`mariadbImpliedIndexType` gives `HASH` for a `UNIQUE` key with a `TEXT`/`BLOB` part without a
prefix, or whose key bytes exceed 3072 (characters × the charset's most bytes, binary lengths,
`int` 4, `bigint` 8, other fixed sizes from `fixedBytes`). A key with an unresolved charset or a
`decimal`/temporal part is implied only by the first rule. A written `UNIQUE … USING HASH` that
the rule does not imply is `UnsupportedIndexType`: the server turns it into a BTREE at the next
`ALTER TABLE` of the table.

## Lowering

`src/lowering.ts` builds `lowerMigration`, `encodeMigration` and `canonicalDatabaseSchema` with
one `mysqlLowering(mariadbLoweringProfile)` call; it copies no MySQL lowering code.

| Profile field   | MariaDB value                                                                                              | ADR 0012 row, probe      |
| --------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------ |
| `derivedNames`  | Column `CHECK`: the column name; table `CHECK`: lowest free `CONSTRAINT_<n>`; FK: `index_name`, else `<n>` | Row 22, P12, P13         |
| `renameRule`    | Keeps every name                                                                                           | Row 25, P14              |
| `dropTables`    | `"perTable"`                                                                                               | Row 31, P16              |
| `dropCheck`     | `"dropConstraint"`                                                                                         | Revision (DIA-11-12) (a) |
| `omittedAction` | `"RESTRICT"`, which `REFERENTIAL_CONSTRAINTS` reports for an omitted action                                | Revision (DIA-11-14)     |
| `scriptHeader`  | `mariadbScriptHeader`                                                                                      | Row 31                   |
| `model`         | `mariadbModelProfile` ([Model](#model))                                                                    | Rows 14, 15, 23, 24      |

Generated-column changes follow MySQL's rule: STORED ↔ plain and expression changes are lowered
with `MODIFY COLUMN`; VIRTUAL ↔ STORED and VIRTUAL ↔ plain, which 12.3.4 refuses (P11), fail
with `UnsupportedGeneratedChange`.

### Migration script format

MySQL's format ([MySQL notes](../mysql/DEVELOPMENT.md#migration-script-format)), with these
differences:

- the first line is `-- MariaDB commits each statement: a failed apply keeps the statements
  before it and resumes at the failed one.`; the `-- WARNING: …` lines follow, as in MySQL;
- tables are dropped with one `DROP TABLE t` per table, children first;
- a removed `CHECK` is dropped with `ALTER TABLE t DROP CONSTRAINT name` (12.3.4 refuses
  `DROP CHECK`);
- every `CHECK`, column checks included, is written as a named table element
  (`CONSTRAINT a CHECK (…)`, `CONSTRAINT CONSTRAINT_1 CHECK (…)`), and each foreign key as
  `CONSTRAINT name FOREIGN KEY`, with the derived names above;
- `RENAME TABLE` is never followed by constraint renames or recreations.

## Dialect record

`src/dialect.ts` exports `dialect`, named `mariadb`, with MySQL's record shape: `parse` and
`format` use MariaDB's `schema` and `trivia`, `combineSchemas` keeps source order, and
`supportsDropGuards` is `true`. It has no `emptyDatabaseSchema` and no `resolveSemanticSchema`
(ADR 0012 Decision 6), so codegen does not accept MariaDB. `modelConformance` and the native
migration tests use this record.

## Static replay (ADR 0036 S6-5)

Replay is MySQL's grammar and model
([databases](../mysql/DEVELOPMENT.md#static-replay-databases-adr-0036-s6-1),
[tables and views](../mysql/DEVELOPMENT.md#static-replay-tables-and-views-adr-0036-s6-2),
[columns](../mysql/DEVELOPMENT.md#static-replay-columns-adr-0036-s6-3),
[keys](../mysql/DEVELOPMENT.md#static-replay-keys-and-constraints-adr-0036-s6-4)) under MariaDB's
hooks: `dropConstraint: true` on the grammar and these `ModelProfile` fields, each probed on
MariaDB 12.3.4:

| Field                   | MariaDB value                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `addedNames`            | `CHECK`: as in `CREATE TABLE`, dropped names free again; FK: `index_name`, else highest numeric FK name (dropped ones included) + 1                                      |
| `columnChecks`          | `"attribute"`: redefining or dropping the column removes it; `DROP CONSTRAINT` cannot (1091); a column CHECK that reads another column refuses that column's drop (1054) |
| `dropListOrder`         | `"childrenFirst"`: `DROP TABLE parent, child` fails (1451) after dropping the child                                                                                      |
| `foreignKeyReplacement` | `"accepted"`: one statement drops and adds a foreign key of one name                                                                                                     |

- `DROP CONSTRAINT` replays on table `CHECK`s only. MariaDB also drops foreign keys and keys with
  it; the replay refuses them (`UndeclaredConstraint`, "not supported yet").
- `DROP CHECK` stays accepted (S6-4, and MySQL's shared pairs use it), though MariaDB refuses it
  (1064).
- MariaDB rewrites a `CHECK` on `RENAME COLUMN`; the replay refuses the rename, as for MySQL.
- H2 and the other H6 rules match MySQL's, the drop list order excepted.
- **H9, normal form:** MySQL's (`mysqlModel(profile).normalizeSchema`) with MariaDB's derived
  names and key-part rule. It folds column checks into table checks, as lowering writes them,
  although MariaDB stores their level. A column check is named after its column and an unnamed
  table check `CONSTRAINT_<n>`, so the two forms of one expression differ unless named alike.
- Native checks: `tests/native.test.ts` (S6-5): the refusals, and every `.a.sql` of MariaDB's
  pairs against the catalog of its replayed model.

## Testing

`tests/trivia.test.ts` checks the comment rules and that `/*M!` is rejected wherever a token is
read. `tests/grammar.test.ts` checks each rejection (committed, at its offset, with its message,
and refused on encode) and independence from MySQL's `grammar` and from a second
`mariadbGrammar()`.

`tests/conformance.test.ts` runs `replayConformance` ([ADR 0036](../../docs/adr/0036-script-semantics.md)
Decision 8) over MariaDB's schemas, over MySQL's `equivalences` and `differences` (imported from
`@uncutsql/mysql/conformance`) and over MariaDB's own pairs in `tests/fixtures/equivalence/`.
Its list of fixtures not replayable yet is empty. `tests/replay.test.ts` checks the refusals
where MariaDB differs ([Static replay](#static-replay-adr-0036-s6-5)).

### Fixtures and corpus

`tests/fixtures/schema/` holds MariaDB's own fixtures for ADR 0012 rows 2, 8, 9, 17, 22 and 23:

- `valid/`: unnamed and column-level CHECKs, the same CHECK and foreign-key names in two tables,
  column-only key parts, generated columns with `UNIQUE` and `CHECK`, the LONGTEXT declaration
  that row 9's message suggests, `/*m!` and `/* M!` as plain comments, and `USING BTREE | HASH`
  at both positions with an implied long-unique HASH (`index-types.sql`, which MySQL's grammar
  refuses);
- `rejected/invalid/` (the server refuses them too, per P7, P11, P12 and row 17): generated
  `NOT NULL` and `PRIMARY KEY`, `CONSTRAINT name` on a column CHECK, a second column CHECK, a
  functional key part, and `CAST(… AS JSON)`. The task first placed generated `NOT NULL`, the
  named column CHECK and functional key parts in `out-of-scope/`; the probes and the native oracle
  put them here;
- `rejected/out-of-scope/` (the server accepts them): `/*M!`, `/*M!NNNNNN`, `UUID`, `INET4` and
  `INET6`, `JSON`, `PERSISTENT`, and `PRIMARY KEY … USING HASH`.

`tests/conformance/corpus.ts` (`./conformance`, unpublished) exports `schemas`: MySQL's valid
fixtures from `@uncutsql/mysql/conformance` that the subset accepts (paths start with
`../mysql/`), then MariaDB's `valid/` files. `excludedMysqlFixtures` lists the five MySQL
fixtures the subset rejects, each with its reason (`checks.sql`, `defaults.sql`,
`generated.sql`, `indexes.sql`, `keys.sql`). The conformance test asserts that exactly these
fail to parse.

`tests/conformance.test.ts` runs `captureIsolation`, `grammarConformance` over a per-rule corpus
and `assertIndependent` over `grammar`, a second `mariadbGrammar()` and MySQL's `grammar`.
`columnAttributes.ConstraintCheck` refuses every input, so it has no accepted input. The generic
checks therefore run on `grammar` without that member, and a separate test checks its committed
error and its encode refusal.

`tests/database.test.ts` checks the charset table (counts, defaults, aliases, P9's
declarations, rejections), the name scope (equal names in two tables, duplicates within one,
`index_name` included) and the key-part rule. `tests/conformance.test.ts` also runs
`modelConformance("MariaDB", …)` over the corpus with a test-local dialect record whose
`lowerMigration` and `encodeMigration` fail with `MariaDB lowering is not implemented` until
DIA-11-12.

### Native items

Native item 3 (collation table): the subset's rows of `COLLATION_CHARACTER_SET_APPLICABILITY`
equal `collationCharsets`, every `COLLATIONS` row (127) is in it under its own name, the
`CHARACTER_SETS` defaults equal `defaultCollations`, and `utf8` and every `utf8_` name resolve to
`utf8mb3`.

Native item 6 (model fidelity): each `schemas` file and `fromDatabaseSchema` of its JSON-restored
model give equal catalog snapshots, and every resolved column charset and collation equals the
server's. A separate case covers P9's declarations, a `0900` alias and a `uca1400` full name.

Native item 2 (word lists) runs two checks in `tests/native.test.ts`: the name-like `WORD` set
of `INFORMATION_SCHEMA.KEYWORDS` equals `grammar.lexicon.keywords`, and the words for which
`CREATE TEMPORARY TABLE t (<word> INT)` fails equal `grammar.lexicon.reserved`.

Native item 4, the acceptance oracle, runs over every corpus file and fixture. Each `schemas`
file parses and executes. Each `rejected/out-of-scope/` file executes, and our parser rejects
it. Each `rejected/invalid/` file fails on the server and in our parser.

Native item 5, formatting fidelity, runs each `schemas` file and its `format(parse(…))` on fresh
databases and compares their catalog snapshots. `tests/native/catalog.ts` adapts MySQL's
snapshot to rows 26–29:

- `STATISTICS` reads `IGNORED`, without `EXPRESSION` or `IS_VISIBLE`;
- `CHECK_CONSTRAINTS` reads `TABLE_NAME` and `LEVEL`;
- `TABLE_CONSTRAINTS` has no `ENFORCED`;
- `COLUMN_DEFAULT` is compared as the server's text (quoted strings, `NULL` for a NULL default);
- `VIEW_DEFINITION` is opaque text;
- `TEMPORARY` tables are excluded.

A check shows that the snapshot tells apart schemas that differ in any compared part, and that a
temporary table leaves it unchanged.

`tests/native.test.ts` checks against a real MariaDB 12.3.4 server
([ADR 0012, Decision 2](../../docs/adr/0012-mariadb-target.md)). `tests/native/server.ts` holds the
MariaDB distribution record and uses the harness of `@uncutsql/mysql/native-testing`. The
environment selects the server:

- Unset: an embedded server, cached in `uncutsql-mariadb/12.3.4-<platform>` under the user cache
  directory (`~/Library/Caches` on macOS, `$XDG_CACHE_HOME` or `~/.cache` on Linux). Later runs
  reuse that tree without network access. Delete it to download and build again.
  - **linux-x64**: the first run downloads the official
    `mariadb-12.3.4-linux-systemd-x86_64.tar.gz` (about 456 MB) from `archive.mariadb.org`,
    verifies its pinned SHA-256 and extracts it.
  - **darwin-arm64**: MariaDB publishes no binary. The first run downloads the official
    `mariadb-12.3.4.tar.gz` source (about 232 MB), verifies its pinned SHA-256 and builds the
    server with CMake. The build takes about 3 minutes and leaves a 40 MB tree. It needs the Xcode
    command-line tools and CMake 3.15 or later, but no bison and no Homebrew library. It builds
    only the server, its two `mariadb-install-db` helpers and the error messages
    (`buildOptions` and `buildTargets`); the [record](../../docs/dialects-poc.md#dia-11-2-native-harness-and-package-scaffold)
    explains why.

  Each run initializes a fresh temporary directory with
  `mariadb-install-db --no-defaults --auth-root-authentication-method=normal`, with that directory
  as `--tmpdir` (a starting server deletes the `#sql*` files of its tmpdir, so concurrent
  bootstraps sharing the system one could delete each other's temporary tables). It starts
  `mariadbd --no-defaults --skip-networking` on a Unix socket in that directory, and deletes the
  directory when it stops. Startup from the cache takes about 9 s.

- `UNCUTSQL_MARIADB_URL=mariadb://user[:password]@host[:port]`: an external MariaDB 12.3.4
  server. It must be dedicated to tests, because fixtures create and drop databases.
- `UNCUTSQL_MARIADB=off`: the native tests are reported as skipped with
  `UNCUTSQL_MARIADB=off: native MariaDB tests are disabled (unset it to run them)`.

Any other value, a malformed URL, a failed download or build, or a server that cannot start fails
the run with the remedy. Native tests never skip on their own. The version check asserts
`VERSION()` = `12.3.4-MariaDB`. `lower_case_table_names` is recorded, not asserted; it is 2 on
darwin-arm64. The client is `mysql2`, used from tests only.

`tests/native/probes.ts` holds probes P2–P20 of ADR 0012, Decision 7. Each probe returns an
observation as plain data, and `native.test.ts` compares it with the expected constant beside it,
so a change of server behavior fails the run. On an external server, P18 does not assert the
account's authentication plugin, and P19 asserts only the four system databases. P13 compares the
index names with those derived by `@uncutsql/mysql`'s exports (`toDatabaseSchema`, `supportIndexes`).
P4 checks reserved-ness with `CREATE TEMPORARY TABLE`: it has the same grammar and runs in 0.1 s
instead of 27 s. The native file has 96 tests.
