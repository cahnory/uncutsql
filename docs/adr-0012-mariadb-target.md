# ADR 0012 — MariaDB as a composed MySQL-family target

**Amended (DIA-11-3, 2026-12-01).** The probes ran on the pinned server. Their results change the handling of rows 14, 19, 22–25, 29, 34 and 35 within Decision 4's rules, and the re-evaluation trigger is not met. See [Probe results (DIA-11-3)](#probe-results-dia-11-3-2026-12-01).

**Accepted (DIA-11-1, 2026-11-30).** MariaDB publishes no macOS binary (fact M3), so Decision 2, how the native harness obtains the pinned server on macOS, was left to the operator, who chose option A: a checksum-pinned source build on darwin-arm64 and the official tarball on linux-x64, with B then C as fallbacks. The [multi-dialect roadmap](roadmaps/dialects.md#dia-11--mariadb) tracks the status.

This ADR is based on the source at `90d15c8` and on ADRs [0002](adr-0002-multi-dialect-grammar-composition.md), [0007](adr-0007-engine-version-capability-contracts.md), [0008](adr-0008-shared-components-and-conformance-suite.md), [0009](adr-0009-mysql-schema-subset.md), [0010](adr-0010-mysql-migrations-and-driver.md) and [0011](adr-0011-mysql-semantic-resolution.md). Paths are relative to the repository root.

- MariaDB pages are cited by their path under `https://mariadb.com/docs/server/`, for example `reference/sql-statements/comment-syntax`. Appending `.md` to a page URL gives its Markdown source, which is what this session read on 2026-11-30.
- MySQL facts come from ADRs 0009–0011.
- Facts marked **(probe)** come from the documentation only, or the documentation is ambiguous on them. Slice 2 confirms each one on the pinned server before any later slice relies on it (Decision 7).

## Context

### Repository

1. **Grammar assembly.** `mysqlGrammar()` takes no argument (`libs/mysql/src/grammar.ts:185`). `assembleMysqlGrammar` copies the lexicon, then builds the names, the type name and the cast type (`:120-124`), then the member records (`:133-155`). `MysqlGrammarRules` is internal, with the comment "there is no override" (`:95-112`). ADR 0009 Decision 9 left the hooks to DIA-11.
2. **Trivia is module-level.** `lexeme` reads the `trivia` constant imported from `lexer/trivia.ts` (`libs/mysql/src/codecs/lexical.ts:23,30-40`). `skipMysqlTrivia` rejects `/*!` and `/*+` and skips every other `/* … */` (`libs/mysql/src/lexer/trivia.ts:8-9,33-44`). `src/codecs` calls `keyword`, `punctuation`, `lexeme` and `operator` 217 times in 18 files, and builds 22 module-level constants from them. For a family target whose trivia differs, ADR 0002 prescribes making trivia a lexicon field and `lexeme` a factory, in a dedicated measured slice (`docs/adr-0002-multi-dialect-grammar-composition.md:237`).
3. **Types.** The closed type list includes `json` (`libs/mysql/src/codecs/type-name.ts:11-41,132`). `rules.typeName()` takes no member record (`grammar.ts:123`). The cast types are a record passed to the assembly (`grammar.ts:124`), and they include `json` (`libs/mysql/src/codecs/expression/cast-type.ts:19`).
4. **Messages naming MySQL** occur in shared code, about 35 strings. Examples:
   - `codecs/create-table/column-attributes.ts:64`;
   - `lexer/strings.ts:12,17`, `lexer/operators.ts:25-26`, `lexer/trivia.ts:8-9`;
   - `migration/encode.ts:18` (the script header);
   - `migration/alter.ts:527,563,767,829`;
   - `model/constraints.ts:173,249,272,355`, `database.ts:400-440`.
5. **Model and lowering data.**
   - The charset table, with `utf8mb4_0900_ai_ci` as the utf8mb4 default (`libs/mysql/src/model/charsets.ts:11,93`).
   - The option keys `mysql:charset` and `mysql:collation` (ADR 0009 Decision 5).
   - The derived names `<table>_chk_<n>` and `<table>_ibfk_<n>`, and the rename rule for both prefixes (`libs/mysql/src/migration/names.ts:17-21,77-81`).
   - The server's index naming (`libs/mysql/src/model/indexes.ts:146`).
   - `libs/mysql/src` totals about 13,700 lines.
6. **Dialect record.** `name: "mysql"`, with `resolveSemanticSchema` and `supportsDropGuards: true` (`libs/mysql/src/dialect.ts:23-37`).
7. **Driver constants** in `libs/mysql-driver/src`:
   - target scheme `mysql://` (`connection.ts:9,143-147`) and system databases (`:20`);
   - mysql2 `charset: "utf8mb4_0900_ai_ci"` (`:217`);
   - the session `sql_mode`, `SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci`, and the lock-wait default `31536000` (`:261-293`);
   - the version check `8.4.` (`:346-352`);
   - history `dialect = 'mysql'` (`history.ts:252`) and executor `dialect: "mysql"` (`index.ts:503-507`);
   - introspection reads `STATISTICS.IS_VISIBLE` and `EXPRESSION` (`inspect.ts:209`), and the fingerprint reads `STATISTICS.EXPRESSION` (`catalog.ts:46-48`).
8. **Harness.** `ensureServer` already takes `archives`, `baseUrl`, `fetch`, `platform` and `root` (`libs/mysql/tests/native/download.ts:69-80,110`). It still hard-codes MySQL in several places:
   - the cache directory name, from `pinnedVersion` (`:55-56`);
   - the server-tree test, `bin/mysqld` (`:103`);
   - the remedy text (`:59-64`);
   - `mysqld --initialize-insecure` and the start flags (`server.ts:152-190`);
   - the variable names `UNCUTSQL_MYSQL` and `UNCUTSQL_MYSQL_URL` (`server.ts:36-63`).

   The harness is published as `@uncutsql/mysql/native-testing` (`libs/mysql/package.json:16`).

9. **Boundaries.** Edges are listed at `scripts/check-codegen-boundaries.ts:8-22`. The driver ban covers the `postgresql` and `mysql` owners' `src/` and the pattern `mysql2` (`:102-112`).
10. **CLI and demo.**
    - `libs/cli/src/official-plugins.json` lists the SQLite, PostgreSQL and MySQL pairs.
    - The CLI loads a dialect only when it has `lowerMigration` and `encodeMigration` (`libs/cli/src/plugins.ts:61`), and `codegen` reports `missing-semantic-resolver` without one (`libs/cli/src/codegen.ts:116`).
    - The coexistence check includes MySQL (`apps/demo/tests/coexistence.test.ts:20-28`).
11. **Development platform.** macOS 26.6.2 on arm64, with Homebrew, Homebrew's `cmake` and `/usr/bin/bison`. There is no Docker, Podman, Colima or `mariadbd`, and no CI workflow (`.github` is absent), so `pnpm check` on this machine is the only gate.

### MariaDB

**Releases and distribution**

- **M1.** The REST API `https://downloads.mariadb.org/rest-api/mariadb/` lists these series:
  - LTS: 12.3 (EOL 2029-06-12), 11.8 (2028-06-04), 11.4 (2029-05-29) and 10.11 (2028-02-16);
  - rolling: 13.1 (Stable) and 13.2 (RC).

  12.3.4 was released on 2026-11-16 (`…/rest-api/mariadb/12.3/`).

- **M2.** The official 12.3.4 files are:
  - `mariadb-12.3.4-linux-systemd-x86_64.tar.gz`, SHA-256 `26868ab54e3fffa822ffe433537e9c6dde0bdaa45f45a83ef43bd72e29b58baa`;
  - Windows `.zip` and `.msi`;
  - the source `mariadb-12.3.4.tar.gz`, SHA-256 `75aae4d48df905734e24a85b955bbcdc43f4b122b450bc4ad2bc92f5d1ac578d`.

  The API gives MD5, SHA-1, SHA-256, SHA-512 and a PGP signature for each file. There is **no macOS file and no Linux aarch64 file**.

- **M3.** "MariaDB Server does not provide a `.pkg` installer for macOS" (`server-management/install-and-upgrade-mariadb/installing-mariadb/binary-packages/installing-mariadb-server-pkg-packages-on-macos`). Building on macOS "relies on the Apple-provided toolchain and Homebrew for dependencies": `brew install bison byacc cmake git gnutls libxml2 m4 openssl pcre pcre2 zlib zstd` (`…/compiling-mariadb-from-source/build_environment_setup_for_mac`).
- **M4.** Homebrew `mariadb@12.3` is 12.3.4, built from the official source tarball with the same SHA-256 (`https://formulae.brew.sh/api/formula/mariadb@12.3.json`).
  - The `arm64_tahoe` bottle has SHA-256 `a1fc048b64176166cda6e8d3537434e2896de286a9f41ca93f2f9af92ef125eb`.
  - The bottle is bound to the cellar `/opt/homebrew/Cellar`, so it is not relocatable.
  - It links the bottles of seven other formulae: `groonga`, `lz4`, `lzo`, `openssl@4`, `pcre2`, `xz` and `zstd`.
- **M5.** `mariadb-install-db --auth-root-authentication-method=normal` creates `root@localhost` with `mysql_native_password` and no password. The default is `socket` (`unix_socket`). `--no-defaults`, `--basedir` and `--datadir` exist (`clients-and-utilities/deployment-tools/mariadb-install-db`).

**Lexical layer**

- **M6.** Comments are `#`, `-- ` (the space is required) and `/* … */`. "Nested comments are possible in some situations, but they are not supported" **(probe)**. MariaDB executes `/*! … */` and `/*!NNNNN … */` as MySQL does. It also executes **`/*M! … */` and `/*M!NNNNNN … */`, which MySQL reads as plain comments** (`reference/sql-statements/comment-syntax`). `/*+ … */` **(probe)**.
- **M7.** The reserved words differ from MySQL's. The list carries version qualifiers such as "ACCESSIBLE (before 12.0)", and "`DATABASE`, `SCHEMA`, `OPTION` and `WINDOW`" are reserved in MySQL but not in MariaDB (`reference/sql-structure/sql-language-structure/reserved-words`). `INFORMATION_SCHEMA.KEYWORDS` has the single column `WORD`, with no `RESERVED`, and it also lists operators such as `&&` (`…/information-schema-keywords-table`).
- **M8.** The default `sql_mode` is `STRICT_TRANS_TABLES, ERROR_FOR_DIVISION_BY_ZERO, NO_AUTO_CREATE_USER, NO_ENGINE_SUBSTITUTION`, without `ONLY_FULL_GROUP_BY`, `NO_ZERO_IN_DATE` and `NO_ZERO_DATE` (`server-management/variables-and-modes/sql_mode`). `ANSI_QUOTES`, `NO_BACKSLASH_ESCAPES`, `PIPES_AS_CONCAT` and `IGNORE_SPACE` exist with MySQL's meaning. The string escapes, the identifier rules (backticks, `$`-leading and digit-leading names, non-BMP characters) and the number forms are those of ADR 0009 Decision 3 **(probe)**.

**Types and charsets**

- **M9.** `JSON` is "an alias for `LONGTEXT COLLATE utf8mb4_bin`", and a `JSON_VALID` check "is automatically included". `DESC` shows `longtext`, and a violation reports a constraint named after the column (`reference/data-types/string-data-types/json`).
- **M10.** `UUID` (10.7), `INET6` (10.5) and `INET4` (10.10) are MariaDB-only types (`reference/data-types/string-data-types/uuid-data-type`, `…/inet6`, `…/inet4`).
- **M11.** `TIMESTAMP` holds values up to `2106-02-07 06:28:15 UTC`. The page also shows the older 2038 bound, so the pinned build is **(probe)** (`reference/data-types/date-and-time-data-types/timestamp`). `explicit_defaults_for_timestamp` is ON by default since 10.10 (same page).
- **M12.** Since 11.6 the default charset is `utf8mb4` and the default collation is `utf8mb4_uca1400_ai_ci`.
  - A table or column that names a charset without `COLLATE` takes the collation from the `character_set_collations` map, which has a non-empty default since 11.5. It does not inherit the database's collation (`reference/data-types/string-data-types/character-sets/setting-character-sets-and-collations`).
  - `utf8mb4_0900_ai_ci` (id 255) is an alias of `utf8mb4_uca1400_nopad_ai_ci`, among other `0900` aliases (`…/supported-character-sets-and-collations`).
  - Which name the catalog reports for an alias is **(probe)**.
- **M13.** `COLUMN_TYPE` of integers, display widths included **(probe)**. `boolean` is stored as `tinyint(1)` **(probe)**.

**DDL**

- **M14.** A key part is `col_name [(length)] [ASC | DESC]`, so there are **no functional key parts**. `DESC` is honored since 10.8 (`server-usage/tables/create-table`, `reference/sql-statements/data-definition/constraint`).
- **M15.** On inline `REFERENCES`, the page says both that the syntax "does nothing" and that "MariaDB will attempt to apply the constraint" **(probe)** (`server-usage/tables/create-table`).
- **M16.** Generated columns are `VIRTUAL | PERSISTENT | STORED`, with `VIRTUAL` the default (same page). Their `NOT NULL`, `DEFAULT` and `ALTER` conversion rules are **(probe)**.
- **M17.** An unnamed `CONSTRAINT CHECK` "gets an automatically generated name". `CHECK_CONSTRAINTS` has `TABLE_NAME` and `LEVEL` (`Column` or `Table`) (`…/constraint`, `…/information-schema-check_constraints-table`). The derived names are **(probe)**.
- **M18.** "From MariaDB 12.1, multiple tables in the same database are allowed to use the same constraint name" (`…/constraint`). MySQL refuses duplicate `CHECK` names database-wide (ADR 0010 fact 4).
- **M19.** Foreign keys:
  - The constraint page shows the derived name `<table>_ibfk_1`.
  - InnoDB accepts `SET DEFAULT` but ignores it, and the constraint behaves like `RESTRICT`. `MATCH` "has no meaning" (`server-usage/tables/create-table`).
  - The generated-key survival and naming rules of ADR 0010 fact 5 are **(probe)**.
- **M20.** `CREATE OR REPLACE TABLE`, sequences, system versioning, `INVISIBLE` columns and `WITHOUT OVERLAPS` are MariaDB-only forms (`server-usage/tables/create-table`).
- **M21.** In `COLUMNS.COLUMN_DEFAULT`, "Literals are quoted to distinguish them from expressions", and `NULL` means "no default" (`…/information-schema-columns-table`). `STATISTICS` has no `EXPRESSION` column, as M14 implies, and its `IS_VISIBLE` or `IGNORED` column is **(probe)**.

**Execution**

- **M22.** `CREATE`, `ALTER` and `DROP` of databases, tables, indexes and views commit implicitly (`reference/sql-statements/transactions/sql-statements-that-cause-an-implicit-commit`).
- **M23.** Since 10.6.1 these statements are atomic: `CREATE TABLE`, `RENAME TABLE(S)`, `CREATE VIEW`, `DROP TABLE`/`VIEW` and `ALTER TABLE`. However, "Dropping multiple tables is only crash safe": each table is dropped as a separate atomic operation (`reference/sql-statements/data-definition/atomic-ddl`). Whether a failing `DROP TABLE a, nosuch` leaves `a` dropped is **(probe)**. MySQL keeps `a` (ADR 0010 fact 2).
- **M24.** `GET_LOCK` survives `COMMIT` and is released by `RELEASE_LOCK` or at the end of the session. Lock names are case-sensitive, and a session may hold several locks (`reference/sql-functions/secondary-functions/miscellaneous-functions/get_lock`). The maximum name length is **(probe)**.
- **M25.** The `lock_wait_timeout` default is `86400` (`server-management/variables-and-modes/server-system-variables`). `lower_case_table_names` defaults to 0 on Unix, 1 on Windows and 2 on macOS (same page).
- **M26.** `VERSION()` returns `<version>-MariaDB`, with optional suffixes `-log`, `-debug` and others, and `--version` can change it (`reference/sql-functions/secondary-functions/information-functions/version`). The exact string of the pinned build is **(probe)**.
- **M27.** mysql2 has to work with the server: native-password authentication (M5), the collation id 255 (M12) and the handshake are **(probe)**.

## Decision 1 — Pinned engine

**MariaDB 12.3.4, of the 12.3 LTS series.**

- 12.3 is the newest LTS series, and its EOL, 2029-06-12, is the latest of the four (M1). Rolling releases are supported only until the next one, which makes them a poor pin for a test oracle, as with MySQL's Innovation releases (ADR 0009 Decision 1).
- **One version, no version contract** (ADR 0007 Decision 3). The MariaDB driver accepts a `VERSION()` that starts with `12.3.` and contains `-MariaDB`. The harness asserts the exact string of the pinned build, and probe P1 records it. A patch inside 12.3 moves the pin and the archive checksum together.
- **Assumed server defaults**, which the harness asserts (Decision 7, item 1):
  - the default `sql_mode` of M8;
  - `character_set_server = utf8mb4` and `collation_server = utf8mb4_uca1400_ai_ci`;
  - the default `character_set_collations`;
  - `default_storage_engine = InnoDB` and `explicit_defaults_for_timestamp = ON`.

  As in MySQL, `lower_case_table_names` is recorded, not assumed.

- **Migration session.** The MariaDB driver sets the MySQL subset's `sql_mode` (ADR 0010 Decision 7), since every mode in it exists in MariaDB (M8), and reads it back as a set. It sets `SET NAMES utf8mb4 COLLATE utf8mb4_uca1400_ai_ci` and lowers `lock_wait_timeout` to 5 when it equals the MariaDB default 86400 (M25). These values belong to the driver profile (Decision 4). Probe P2 confirms that the mode is accepted and read back.

## Decision 2 — Native harness: a checksum-pinned source build on macOS

**Constraints.** These come from ADR 0009 Decision 7 and its rejected alternatives:

- the server is pinned by a checksum of an official artifact;
- a container is not the default;
- no unpinned Homebrew install is used;
- the first run downloads, and later runs reuse a cache outside the repository;
- the server listens only on a socket in a temporary directory;
- `UNCUTSQL_*=off` and a URL to an external server are the only alternatives, and native tests never skip on their own.

**What each platform can satisfy.**

- **linux-x64** satisfies every constraint with the official binary tarball (M2), through the same downloader as MySQL.
- **darwin-arm64**, the development machine, has no official binary (M2, M3).

**Options for darwin-arm64.**

| Option                                                                                                                                                                                                                           | Pinned by                                                                                                                  | Constraints broken                                                                                                                                                                                                                                              | Costs                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Build from the official source tarball.** The harness downloads `mariadb-12.3.4.tar.gz`, checks its SHA-256 (M2), configures a minimal server with CMake (bundled SSL and zlib, plugins off) and caches the installed tree. | Source SHA-256. The build inputs that come from the machine are not pinned: compiler, CMake, bison and any system library. | None formally: the artifact is official and checksum-pinned. But the binary is the product of an unpinned toolchain.                                                                                                                                            | <ul><li>Prerequisites on every machine: Xcode command-line tools, CMake and a bison that MariaDB accepts. M3 lists more Homebrew packages; which ones bundled options avoid is to be measured.</li><li>A first build of tens of minutes (to be measured) and a large cache.</li><li>The harness gains a configure-and-build step with failure remedies.</li><li>A build failure on a new macOS or Xcode blocks `pnpm check`.</li></ul> |
| **B. Homebrew bottles fetched by checksum**, without `brew install`: `mariadb@12.3` (M4) and its seven dependency bottles, all pinned by SHA-256 from `ghcr.io`, extracted into a private prefix.                                | Eight bottle SHA-256s                                                                                                      | <ul><li>Not an official MariaDB artifact.</li><li>The bottle is bound to `/opt/homebrew/Cellar` (M4), so a private prefix needs install-name rewriting, or else extraction into the real Homebrew prefix, which is an install outside the repository.</li></ul> | Pins move with every Homebrew rebuild of nine formulae. Rewriting Mach-O load paths is fragile, and old bottle blobs may disappear from `ghcr.io`.                                                                                                                                                                                                                                                                                     |
| **C. Container by default** (Docker, Podman or Colima), with the official `mariadb:12.3.4` image pinned by digest.                                                                                                               | Image digest                                                                                                               | The container default that ADR 0009 rejected                                                                                                                                                                                                                    | No runtime is installed (fact 11). A Linux VM is needed on macOS. The run time and the socket/loopback rule then depend on the runtime.                                                                                                                                                                                                                                                                                                |
| **D. Linux-only embedded server.** darwin uses `UNCUTSQL_MARIADB_URL` (for example a Homebrew `mariadb@12.3` that the developer starts) or `UNCUTSQL_MARIADB=off`.                                                               | linux-x64 tarball SHA-256. On macOS, the version assertion only.                                                           | <ul><li>On the only gated machine, the default is either an unpinned install or no native tests.</li><li>With no CI (fact 11), native MariaDB verification would then never run by default.</li></ul>                                                           | None in code. The risk is coverage: probes and fidelity checks would run only when someone sets the URL.                                                                                                                                                                                                                                                                                                                               |
| **E. External server required everywhere** (`UNCUTSQL_MARIADB_URL` only)                                                                                                                                                         | Version assertion only                                                                                                     | No pinned artifact                                                                                                                                                                                                                                              | As D, on every platform                                                                                                                                                                                                                                                                                                                                                                                                                |

**Decision (operator, 2026-11-30): A on darwin-arm64 and the official tarball on linux-x64.** Both are pinned by the SHA-256 of an official MariaDB artifact. A is the only option that keeps native tests running by default on the development machine without a container or an unpinned install.

- Slice 1 measures the prerequisites and the build time first.
- If the build needs unpinned Homebrew libraries, or takes longer than the operator accepts, slice 1 returns `rescope` with the measurements.
- B and C are the fallbacks, in that order. Switching to one amends this decision.

**Decided whatever the option:**

- The environment rules mirror MySQL's:
  - `UNCUTSQL_MARIADB=off` with its reason;
  - `UNCUTSQL_MARIADB_URL=mariadb://user[:password]@host[:port]` for an external server;
  - any other value, a failed download or build, or a server that does not start fails the run with the remedy.
- **Server setup.**
  - Initialization: `mariadb-install-db --no-defaults --auth-root-authentication-method=normal`, in a fresh `mkdtemp` directory (M5).
  - Start: `mariadbd --no-defaults --skip-networking`, with the socket, datadir, pid file, tmpdir and error log in that directory.
  - One server per test process, and a fresh database per check.
- **Harness reuse, without a copy.** `libs/mysql/tests/native/download.ts` and `server.ts` take a flavor-free **distribution record** with these fields:
  - display name and version;
  - archives per platform, with the base URL;
  - an optional source build;
  - the cache name and the server binary path;
  - the initialization and start commands;
  - the environment variable names, the URL scheme and the remedy text.

  The MySQL record holds today's values, and its behavior does not change. `libs/mariadb/tests/native/server.ts` supplies the MariaDB record and imports `@uncutsql/mysql/native-testing`. `libs/mysql` never names MariaDB (Decision 4).

## Decision 3 — Divergence inventory

Each row compares MySQL 8.4 as `libs/mysql` and `libs/mysql-driver` implement it with MariaDB 12.3. The handling column uses three values:

- **shared**: MariaDB reuses the MySQL code unchanged;
- **hook**: a typed override from Decision 4;
- **reject**: a committed parse error or a `toDatabaseSchema` diagnostic in the MariaDB subset.

`Pn` names the probe that confirms a row (Decision 7).

| #   | Layer       | Area                                                                 | MySQL 8.4 (repository)                                         | MariaDB 12.3                                                                | Handling                                                                                                                                                                                                  |
| --- | ----------- | -------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Trivia      | `/*!`, `/*!NNNNN`                                                    | Rejected: executed (fact 2)                                    | Executed (M6)                                                               | Shared                                                                                                                                                                                                    |
| 2   | Trivia      | `/*M!`, `/*M!NNNNNN`                                                 | A plain comment, skipped                                       | Executed (M6)                                                               | **Hook** (trivia): rejected, "MariaDB executes their content". Skipping it would silently drop executed SQL (invariant 10).                                                                               |
| 3   | Trivia      | `/*+`, `#`, `-- `, nesting                                           | `/*+` rejected; non-nesting                                    | Same forms; nesting "possible in some situations" (M6)                      | Shared (P3)                                                                                                                                                                                               |
| 4   | Lexicon     | Reserved words                                                       | 8.4 lists in `lexer/keywords.ts`                               | Different lists (M7)                                                        | **Hook** (lexicon): MariaDB 12.3 lists. `KEYWORDS` has no `RESERVED` column, so a per-word probe checks reserved-ness (P4).                                                                               |
| 5   | Lexicon     | Identifiers, `"…"`, string escapes                                   | ADR 0009 Decision 3                                            | Same rules (M8)                                                             | Shared (P5); messages made server-neutral (Decision 4)                                                                                                                                                    |
| 6   | Lexicon     | Operators `\|\|`, `&&`, `->`, `->>`                                  | Rejected                                                       | `\|\|` and `&&` mean OR and AND; no JSON arrows                             | Shared rejection; neutral messages                                                                                                                                                                        |
| 7   | Settings    | Default `sql_mode`                                                   | Includes `ONLY_FULL_GROUP_BY` and the `NO_ZERO_*` modes        | Without them (M8)                                                           | **Hook** (driver profile): the session sets the subset's mode (Decision 1). The harness asserts MariaDB's default.                                                                                        |
| 8   | Types       | Closed list                                                          | 29 names (fact 3)                                              | Same names (P6), plus `UUID`, `INET4` and `INET6` (M10)                     | Shared list. **Reject**, by name, the MariaDB-only types (type-name hook).                                                                                                                                |
| 9   | Types       | `JSON`                                                               | A distinct type                                                | Alias of `LONGTEXT COLLATE utf8mb4_bin` with an implicit check (M9)         | **Reject** (type-name hook): "MariaDB stores JSON as LONGTEXT COLLATE utf8mb4_bin with an implicit JSON_VALID check; declare that column and a named CHECK (JSON_VALID(…))". Modeling it is a follow-up.  |
| 10  | Types       | `COLUMN_TYPE` text, `boolean`                                        | No display widths; `tinyint(1)`                                | Widths **(P6)**; `tinyint(1)` **(P6)**                                      | **Hook** (driver introspection: the `COLUMN_TYPE` parser) if P6 shows widths                                                                                                                              |
| 11  | Expressions | Cast types                                                           | Includes `JSON`, `YEAR`, `FLOAT(p)`, `REAL`                    | **(P7)**                                                                    | **Hook** (castTypes) removes what P7 refuses                                                                                                                                                              |
| 12  | Expressions | Operators and precedence                                             | ADR 0009 Decision 4 table                                      | **(P8)**                                                                    | Shared if P8 agrees; otherwise expression members get a hook, which this ADR's amendment designs                                                                                                          |
| 13  | Queries     | Set operators `ALL`, `LIMIT … OFFSET`                                | Supported                                                      | **(P8)**                                                                    | Shared                                                                                                                                                                                                    |
| 14  | Charsets    | Collation table, defaults                                            | `utf8mb4_0900_ai_ci` (fact 5)                                  | `utf8mb4_uca1400_ai_ci`; `0900` names are aliases (M12)                     | **Hook** (model: charset table). The MariaDB table is read from its `COLLATIONS` view (P9), and the declared aliases canonicalize to the name the catalog reports.                                        |
| 15  | Charsets    | Charset without `COLLATE`                                            | The charset's default collation                                | The `character_set_collations` map (M12)                                    | Same model rule, with the map's value as the default in the charset table (P9)                                                                                                                            |
| 16  | DDL         | `CREATE DATABASE`, table options                                     | `CHARACTER SET`, `COLLATE`, `ENGINE=InnoDB`                    | Same                                                                        | Shared                                                                                                                                                                                                    |
| 17  | DDL         | Functional key parts `(expr)`                                        | Accepted (ADR 0009 Decision 4)                                 | Not in the grammar (M14)                                                    | **Reject** (key-part hook), named                                                                                                                                                                         |
| 18  | DDL         | Inline `REFERENCES`                                                  | Rejected: 8.4 ignores it                                       | Ambiguous (M15)                                                             | Shared rejection with a neutral message (P10 records what MariaDB does)                                                                                                                                   |
| 19  | DDL         | Generated columns                                                    | `VIRTUAL`/`STORED`; ADR 0010 fact 8                            | Adds the synonym `PERSISTENT`; rules **(P11)**                              | Shared. `PERSISTENT` stays a parse error. Lowering conversions per P11 (lowering hook only if they differ).                                                                                               |
| 20  | DDL         | `SET DEFAULT`, `MATCH`                                               | Rejected                                                       | Accepted and ignored (M19)                                                  | Shared rejection                                                                                                                                                                                          |
| 21  | DDL         | MariaDB-only forms (M20)                                             | Parse errors                                                   | Accepted                                                                    | Shared: MySQL's grammar already rejects them as parse errors                                                                                                                                              |
| 22  | Names       | Derived `CHECK` names                                                | `<table>_chk_<n>` (fact 5)                                     | Generated **(P12)**; column-level checks may take the column name (M9, M17) | **Hook** (lowering: derived names, and the canonical form). Dropping a CHECK uses `DROP CONSTRAINT name` on MariaDB, through the `dropCheck` form ([Revision, DIA-11-12](#revision-dia-11-12-2026-12-01)) |
| 23  | Names       | Constraint name scope                                                | `CHECK` names unique per database                              | Per table since 12.1 (M18)                                                  | **Hook** (model: the constraint-name scope), so that duplicate-name diagnostics follow the server (P12)                                                                                                   |
| 24  | Names       | Foreign-key names and keys                                           | `<table>_ibfk_<n>`; ADR 0010 fact 5                            | `_ibfk_` (M19); key rules **(P13)**                                         | Shared if P13 reproduces fact 5. Otherwise a model hook (index naming), designed in the amendment. Omitted referential actions: `omittedAction` ([Revision, DIA-11-14](#revision-dia-11-14-2026-12-01))   |
| 25  | Names       | Renames carrying prefixes                                            | `RENAME TABLE` renames `<old>_chk_`/`_ibfk_` (ADR 0010 fact 6) | **(P14)**                                                                   | **Hook** (lowering: the rename rule) if it differs                                                                                                                                                        |
| 26  | Catalog     | `COLUMN_DEFAULT`                                                     | Unquoted                                                       | Quoted literals (M21)                                                       | **Hook** (driver: introspection and fingerprint queries)                                                                                                                                                  |
| 27  | Catalog     | `STATISTICS`                                                         | `EXPRESSION`, `IS_VISIBLE`                                     | No `EXPRESSION`; visibility column **(P15)**                                | **Hook** (driver queries)                                                                                                                                                                                 |
| 28  | Catalog     | `CHECK_CONSTRAINTS`                                                  | Joined through `TABLE_CONSTRAINTS`                             | Has `TABLE_NAME` and `LEVEL` (M17)                                          | **Hook** (driver queries)                                                                                                                                                                                 |
| 29  | Catalog     | `VIEW_DEFINITION`                                                    | Deparsed with introducers                                      | **(P15)**                                                                   | Fingerprint hook if needed                                                                                                                                                                                |
| 30  | Execution   | Implicit commits                                                     | Every DDL (ADR 0010 fact 1)                                    | Same list (M22)                                                             | Shared script protocol: progress, resumption, no envelope (P16)                                                                                                                                           |
| 31  | Execution   | Statement atomicity                                                  | Atomic, including multi-table `DROP` (fact 2)                  | Atomic since 10.6, except multi-table `DROP` (M23)                          | **Hook** (lowering: one `DROP TABLE` per table) if P16 shows a partial drop                                                                                                                               |
| 32  | Execution   | `GET_LOCK`                                                           | Survives DDL; 64-character names                               | Survives `COMMIT` (M24); length **(P17)**                                   | Shared (the 41-character name)                                                                                                                                                                            |
| 33  | Execution   | `lock_wait_timeout`, version                                         | `31536000`; `8.4.`                                             | `86400` (M25); `12.3.x-MariaDB` (M26)                                       | **Hook** (driver profile)                                                                                                                                                                                 |
| 34  | Client      | mysql2                                                               | Pinned `3.24.6`, `-IGNORE_SPACE`, id 255                       | Native password, id 255 alias **(P18)**                                     | Shared client. The profile's `charset` option is `utf8mb4_uca1400_ai_ci` if P18 refuses 255.                                                                                                              |
| 35  | Driver      | System databases, history                                            | Four names; `dialect = 'mysql'`                                | Same four names **(P19)**; history `dialect = 'mariadb'`                    | **Hook** (driver profile: the dialect record and system names)                                                                                                                                            |
| 36  | Semantics   | `TIMESTAMP` bound, zero dates, FK targets, `AUTO_INCREMENT` NOT NULL | ADR 0011 server facts                                          | 2106 bound (M11); default mode allows zero dates (M8); the rest **(P20)**   | Out of DIA-11 (Decision 6). The probes are recorded for the follow-up ADR.                                                                                                                                |

## Decision 4 — Composition: a direct dependency through typed hooks, no family package

**`@uncutsql/mariadb` depends on `@uncutsql/mysql`, and `@uncutsql/mariadb-driver` on `@uncutsql/mysql-driver`.** Each MySQL package gains typed, flavor-free override hooks. No shared family package is extracted now.

**Why not a family package.** The roadmap prefers one if the targets diverge significantly. Decision 3 shows that they share the structure:

- the AST and its codecs;
- the model shape and the option keys;
- the physical plan, the dependency ordering and the script protocol with resumption;
- the history and progress tables;
- the canonical-model and fingerprint approach.

What differs is data (word lists, comment forms, type and cast lists, the charset table, settings, catalog columns) and a few rules (derived names, the name scope, key-part support, multi-table drops). A family package would move most of the 13,700 lines of `libs/mysql/src` (fact 5) and leave `@uncutsql/mysql` as a data record. The parameters would be the same, and the two targets would be no more isolated.

**Re-evaluation trigger.** Two probe outcomes trigger an amendment that extracts `@uncutsql/mysql-family` for the affected layer instead of adding the hook:

- a hook would have to replace a whole `libs/mysql` module (for example index naming in `model/indexes.ts` if P13 contradicts fact 5);
- the MariaDB model would need a different AST.

**Rules for every hook.**

- **Flavor-free.** A hook is named after what it parameterizes, and its default is MySQL's current value. `libs/mysql` and `libs/mysql-driver` never test which target is calling: no flavor string, version sniffing or `if` on a server name (invariant 1, ADR 0009 Decision 9). Their source, tests and fixtures contain no `mariadb`, case-insensitively, and the boundary script enforces this (Decision 5).
- **Propagating.**
  - Grammar hooks follow ADR 0002 Decision 1. A hook receives the base member record or data and returns the replacement, and the assembly builds every parent from it. Nothing is mutated or registered (invariants 3 and 5).
  - Model, lowering and driver hooks are fields of a profile record passed to a factory, which returns the functions that today's module-level exports are default instances of.
- **Added only when used.** Each hook lands in the slice whose MariaDB code first needs it. That slice measures the `libs/mysql` (or `libs/mysql-driver`) type-check instantiations before and after, as ADR 0002 Decision 10 requires. A hook that a probe makes unnecessary is not added.
- **Tested without MariaDB.** `libs/mysql` tests each hook with a neutral test-local derivation, as the DIA-02 mini-dialect does: for example, a trivia that rejects a made-up `/*X!` prefix, and a lexicon with one more reserved word. Propagation and independence are checked there, and MariaDB's behavior is tested in `libs/mariadb`.
- **Neutral shared messages.** A message in shared code that a MariaDB user can see is reworded so that it names the subset or "the server" instead of MySQL (fact 4). The wording is MySQL-neutral, not MariaDB-specific. Messages of members that MariaDB replaces stay as they are. `libs/mysql/DEVELOPMENT.md` lists the changed messages.

**Hooks** (names illustrative, fixed by the slices):

| Package                  | Entry                                                                                      | Hook                                                                                                                                                                                                                                                                                     | Rows                |
| ------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `@uncutsql/mysql`        | `mysqlGrammar(overrides?)`                                                                 | `trivia`: comment-rule data. Tokens (`lexeme`, `keyword`, `punctuation`, `operator`) become per assembly, as ADR 0002 prescribes (fact 2).                                                                                                                                               | 2                   |
|                          |                                                                                            | `lexicon`                                                                                                                                                                                                                                                                                | 4                   |
|                          |                                                                                            | `typeNames`: the type-name members, made a record in the assembly                                                                                                                                                                                                                        | 8, 9                |
|                          |                                                                                            | `castTypes`: already a record (fact 3)                                                                                                                                                                                                                                                   | 11                  |
|                          |                                                                                            | `keyParts`: the key-part members (column, expression)                                                                                                                                                                                                                                    | 17                  |
|                          | `mysqlModel(profile?)` → `{ toDatabaseSchema, fromDatabaseSchema }`                        | `charsets` (table and defaults), `constraintNameScope`                                                                                                                                                                                                                                   | 14, 15, 23          |
|                          | `mysqlLowering(profile?)` → `{ lowerMigration, encodeMigration, canonicalDatabaseSchema }` | `derivedNames` (`CHECK` and foreign key), `renameRule`, `dropTables` form, `dropCheck` form (`DROP CHECK` or `DROP CONSTRAINT`), `omittedAction` (`NO ACTION` or `RESTRICT`), script header text                                                                                         | 22, 24, 25, 31      |
| `@uncutsql/mysql-driver` | `mysqlExecutor(profile)`; `executor = mysqlExecutor(mysqlProfile)`                         | `dialect` (record and history name), `targetScheme`, `checkServerVersion`, `session` (mode, names collation, client charset, lock-wait default), `systemDatabases`, `introspection` and `fingerprint` queries with their `COLUMN_TYPE` parser, `splitScript`'s trivia (from the grammar) | 7, 10, 26–29, 33–35 |

The exported default instances keep their names and types: `grammar`, the published codecs, `toDatabaseSchema`, `fromDatabaseSchema`, `lowerMigration`, `encodeMigration`, `dialect` and `executor`. The MySQL behavior and the MySQL test suites stay unchanged apart from additions and the neutral messages.

**Option keys stay `mysql:charset` and `mysql:collation`.** They are the family's option namespace. The two dialects' snapshots are not exchanged: history records the dialect name, and the MariaDB driver refuses a history whose `dialect` is not `'mariadb'`.

## Decision 5 — Packages, boundaries, conformance and the CLI

**`libs/mariadb` → `@uncutsql/mariadb`.**

- `dependencies`: `@uncutsql/codec`, `@uncutsql/core`, `@uncutsql/mysql` (`workspace:*`) and `effect` `4.1.4`.
- `devDependencies`: `@uncutsql/conformance`, `mysql2` `3.24.6` (tests only) and `tsdown`.
- Exports:
  - `.`: `mariadbGrammar` and `grammar`, the published codecs, `toDatabaseSchema`, `fromDatabaseSchema`, `lowerMigration`, `encodeMigration`, `canonicalDatabaseSchema`, and `dialect` from the lowering slice on;
  - `./tokens`: `trivia` and `skipMariadbTrivia`;
  - unpublished development exports `./native-testing` and `./conformance`.
- Source:
  - `src/lexer/keywords.ts` (the 12.3 lists) and `src/lexer/trivia.ts` (the comment-rule data);
  - `src/grammar.ts` (`mariadbGrammar()` over `mysqlGrammar` with the hooks);
  - `src/model.ts`, `src/charsets.ts`, `src/lowering.ts` and `src/dialect.ts`;
  - `src/index.ts`.

  It contains no copied MySQL rule.

**`libs/mariadb-driver` → `@uncutsql/mariadb-driver`.**

- `dependencies`: `@uncutsql/core`, `@uncutsql/mariadb`, `@uncutsql/mysql-driver` and `effect`. It imports no `mysql2`, which stays behind `mysql-driver`.
- Exports: `executor`, `applyMigrations`, `rollbackMigration`, `parseTarget` and `redactTarget`.
- The target is `mariadb://user[:password]@host[:port]/database[?socket=…&ssl=true]`, and the password can come from `UNCUTSQL_MARIADB_PASSWORD`.

**Boundary script** (`scripts/check-codegen-boundaries.ts`):

- `mariadb: ["codec", "conformance", "core", "mysql"]` and `"mariadb-driver": ["conformance", "core", "mariadb", "mysql-driver"]`.
- The existing lists stay. `mysql` and `mysql-driver` therefore cannot import a MariaDB package, and `mariadb` cannot import a driver (invariant 8).
- The driver ban (`:102-112`) adds `mariadb` to its owners.
- A new check fails when a file under `libs/mysql` or `libs/mysql-driver` contains `mariadb`, case-insensitively. This turns ADR 0009 Decision 9's closure grep into a permanent gate.

**Conformance** (ADR 0008):

- `libs/mariadb/tests/conformance.test.ts`:
  - `captureIsolation`;
  - `grammarConformance("MariaDB", grammar, corpus, { data: ["lexicon"], trivia })`;
  - `modelConformance("MariaDB", …)`;
  - `assertIndependent` over `grammar`, a second `mariadbGrammar()` and MySQL's `grammar`.
- The corpus is MySQL's valid fixtures (`@uncutsql/mysql/conformance`) that the MariaDB subset accepts, plus MariaDB's own fixtures for rows 2, 8, 9, 17, 22 and 23.
- `migrationConformance` runs from the MariaDB driver's native tests.
- `apps/demo/tests/coexistence.test.ts` gains MariaDB. The MySQL corpus output must stay byte-identical once the MariaDB assembly has been built in the same process.

**CLI.** `official-plugins.json` gains `{ "dialect": "@uncutsql/mariadb", "drivers": ["@uncutsql/mariadb-driver"] }`, with its init tests. `libs/cli` gains no dependency and no code path.

## Decision 6 — Scope of DIA-11

**In scope:**

- parse, format and the model, verified natively;
- lowering and the exported `dialect` record;
- the driver, with the implicit-commit protocol, resumption and the partial-failure tests that rows 30–31 affect;
- the CLI entry, the end-to-end demo test and coexistence.

**The MariaDB subset** is the MySQL subset (ADR 0009 Decision 4) minus `JSON` (row 9) and functional key parts (row 17). Every form a probe shows MariaDB to treat differently within the subset is either handled by a hook or rejected with a diagnostic. MariaDB-only forms are rejected (rows 2, 8, 21).

**Left to follow-up ADRs, as ADR 0009 did:**

- **Semantic resolution and codegen** (row 36). The MariaDB `dialect` record has no `resolveSemanticSchema`, so `codegen` fails with `missing-semantic-resolver` (fact 10), which is an actionable diagnostic (invariant 10). The MySQL resolver cannot be reused as is: its facts assume the 2038 `TIMESTAMP` bound, the `NO_ZERO_*` modes and MySQL's foreign-key target rule (ADR 0011), and MariaDB contradicts the first two (M8, M11).
- **MariaDB-only types and forms**: `JSON` as a model type, `UUID`, `INET4`, `INET6`, `PERSISTENT`, sequences and `CREATE OR REPLACE`.
- **Language service**, as for MySQL (ADR 0006). No consumer needs it in DIA-11.

## Decision 7 — Native tests and probes

`libs/mariadb/tests/native.test.ts` runs with one server per process. Items 1–6 of ADR 0009 Decision 7 run against MariaDB, through the generalized harness and a MariaDB catalog snapshot in `tests/native/catalog.ts`, which handles rows 26–29. Item 2 becomes two checks:

- the `WORD` set of `INFORMATION_SCHEMA.KEYWORDS`, without operators, equals the lexicon's words;
- each word is reserved if and only if `CREATE TABLE t (<word> INT)` fails.

**Probes** run in slice 2 and are recorded in this ADR as an amendment, with the measurements in `docs/dialects-poc.md`:

- **P1.** `VERSION()`, `@@version_comment`, and the asserted defaults of Decision 1.
- **P2.** The session settings of Decision 1, read back.
- **P3.** Comment forms: `/*M!`, `/*!`, `/*+`, nesting, and `--x`.
- **P4.** Reserved-ness of every `KEYWORDS` word.
- **P5.** String escapes, `"…"` under the default mode, `$`- and digit-leading names, non-BMP names, number forms.
- **P6.** `COLUMN_TYPE` for every type of the closed list, and `boolean`.
- **P7.** Each cast type of the subset.
- **P8.** Operator precedence on ADR 0009's levels (`NOT`, `BETWEEN`, `XOR`, `IS`, `COLLATE`), and the set operators.
- **P9.** `COLLATIONS` and `CHARACTER_SETS` for the subset's charsets, alias reporting, and charset-only declarations at the table and column levels.
- **P10.** Inline `REFERENCES`.
- **P11.** Generated columns: `NOT NULL`, `DEFAULT`, `VIRTUAL` ↔ `STORED` ↔ plain.
- **P12.** Derived `CHECK` names (column- and table-level, after `ALTER`), duplicate names across tables, and the `JSON` implicit check.
- **P13.** The foreign-key key cases of ADR 0010 fact 5: its listed examples, and the survival, naming-order and refusal cases in `libs/mysql/tests/native/migrations.ts`.
- **P14.** The rename facts of ADR 0010 fact 6.
- **P15.** `STATISTICS` and `VIEWS` columns, and the `COLUMN_DEFAULT` forms.
- **P16.** ADR 0010 facts 1–2 (implicit commit, atomic statements, `DROP TABLE a, nosuch`).
- **P17.** `GET_LOCK` across DDL, and with a 41- and a 65-character name.
- **P18.** mysql2 authentication, the `charset` option and `-IGNORE_SPACE`.
- **P19.** System databases.
- **P20.** ADR 0011's probes 2–14.

A probe that contradicts a row changes only that row's handling within Decision 4's rules. A probe that meets the re-evaluation trigger makes slice 2 return `rescope`.

## Decision 8 — Implementation slices

Each slice fits one session and ends with `pnpm check` green. It updates:

- the DIA-11 progress in `docs/roadmaps/dialects.md`;
- the checklist in `libs/mariadb/DEVELOPMENT.md`;
- a subsection of a "DIA-11: MariaDB" section in `docs/dialects-poc.md`, with the type-check instantiation counts of `libs/mysql`, and of `libs/mariadb` and the drivers when they change.

No slice changes `libs/core`, `libs/codec`, `libs/sqlite`, `libs/postgresql` or their drivers. Paths are relative to the repository root.

In the slices below, "README" and "driver README" mean the package's maintainer notes in `DEVELOPMENT.md` (checklist, Testing, records, changed messages, script formats). A package's `README.md` is user-facing: a slice updates it only when users see the change, as [CONTRIBUTING.md](../CONTRIBUTING.md) describes. A new package gets both files.

1. **Harness and package scaffold** (Decision 2's source build; it starts by measuring the build's prerequisites and time).
   - Files:
     - `libs/mysql/tests/native/download.ts` and `server.ts` (the distribution record, with MySQL behavior unchanged);
     - `libs/mariadb/` (`package.json`, `tsconfig.json`, `tsdown.config.ts`, `README.md`, `DEVELOPMENT.md`, an empty `src/index.ts`, `tests/native/server.ts` with the MariaDB record, `tests/native.test.ts`);
     - `scripts/check-codegen-boundaries.ts` (the `mariadb` edge, the driver-ban owner and the `mariadb` grep gate) and `pnpm-lock.yaml`.
   - Tests: native item 1 (P1), and the configuration paths (default, `off`, URL, malformed values, a failing download or build with its remedy). The MySQL harness tests pass unchanged.
   - Docs: README "Testing", and `docs/dialects-poc.md` (download or build size, first-run and cached startup times, `lower_case_table_names`).
2. **Probes.**
   - Files: `libs/mariadb/tests/native/probes.ts` and `tests/native.test.ts`, and this ADR (an amendment with the probe results).
   - Tests: P2–P20.
   - Docs: `docs/dialects-poc.md`.
   - Returns `rescope` if the re-evaluation trigger is met.
3. **Per-assembly trivia and tokens in `libs/mysql`.**
   - Files: `libs/mysql/src/lexer/trivia.ts`, `src/codecs/lexical.ts`, every `src/codecs/**` factory that uses the tokens, `src/grammar.ts` (the `trivia` hook) and `src/tokens.ts` (default exports unchanged).
   - Tests: the MySQL suites unchanged; a neutral derivation that rejects `/*X!` everywhere a token is read; independence; `types.typecheck.ts`.
   - Docs: `libs/mysql/DEVELOPMENT.md`, and the measurement of fact 2's cost.
   - If it does not fit, it splits by codec directory.
4. **Grammar hooks in `libs/mysql`.**
   - Files: `libs/mysql/src/grammar.ts` (`lexicon`, `typeNames`, `castTypes`, `keyParts`), `src/codecs/type-name.ts` and `src/codecs/create-table/table-elements.ts` (member records), and the neutral messages of fact 4 for the grammar.
   - Tests: neutral derivations for each hook, propagation into `CREATE TABLE`, `CREATE INDEX` and `CAST`, and `types.typecheck.ts`.
   - Docs: `libs/mysql/DEVELOPMENT.md` (changed messages).
5. **MariaDB grammar.**
   - Files: `libs/mariadb/src/lexer/keywords.ts`, `src/lexer/trivia.ts`, `src/grammar.ts`, `src/index.ts`, `src/tokens.ts`, `tests/fixtures/schema/{valid,rejected/invalid,rejected/out-of-scope}/` and `tests/conformance/corpus.ts`.
   - Tests:
     - `tests/trivia.test.ts`, `tests/grammar.test.ts` (rows 2, 4, 8, 9, 11, 17) and `tests/types.typecheck.ts`;
     - `tests/conformance.test.ts` with `grammarConformance` and independence;
     - native items 2–5, with the catalog snapshot for rows 26–29.
   - Docs: README.
6. **Model.**
   - Files: `libs/mysql/src/database.ts` and `src/model/*` (`mysqlModel(profile)`, the `charsets` and `constraintNameScope` hooks, neutral model messages); `libs/mariadb/src/charsets.ts`, `src/model.ts` and `src/index.ts`.
   - Tests: MySQL suites unchanged plus a neutral derivation; MariaDB `tests/database.test.ts` (charset aliases and defaults, name scope, rejections); `modelConformance`; native item 6.
   - Docs: both READMEs.
7. **Lowering and the `dialect` record.**
   - Files: `libs/mysql/src/migration/*` (`mysqlLowering(profile)`, the hooks of rows 22, 25 and 31, a neutral header); `libs/mariadb/src/lowering.ts`, `src/dialect.ts` and `src/index.ts`.
   - Tests: MySQL migration suites unchanged; MariaDB `tests/migration.test.ts` and `tests/names.test.ts`; natively, corpus migrations empty → fixture → empty, derived names against the server, and pair cases for rows 19, 22, 25 and 31.
   - Docs: README "Migration script format".
8. **Driver hooks in `libs/mysql-driver`.**
   - Files: `libs/mysql-driver/src/index.ts`, `connection.ts`, `history.ts`, `inspect.ts`, `catalog.ts` and `script.ts` (`mysqlExecutor(profile)`, with `executor` as its default instance).
   - Tests: the driver suites unchanged; a neutral profile test for each hook.
   - Docs: `libs/mysql-driver/DEVELOPMENT.md`.
9. **MariaDB driver: connection, introspection and fingerprint.**
   - Files: `libs/mariadb-driver/` (package files, `src/profile.ts`, `src/index.ts`), `scripts/check-codegen-boundaries.ts` and `pnpm-lock.yaml`.
   - Tests: target parsing and redaction; native version, session (P2) and `lower_case_table_names` checks; canonical live-model equality for every valid fixture; unsupported live objects; fingerprint stability.
   - Docs: driver README.
10. **MariaDB driver: execution and partial failure.**
    - Tests: apply, no-op, rollback, drift, the lock, `migrationConformance`, and ADR 0010's partial-failure tests 1–9 through the hooked executor.
    - Docs: driver README "Partial failure and resumption".
11. **CLI and end-to-end.**
    - Files: `libs/cli/src/official-plugins.json` and its init tests, `apps/demo/package.json`, `apps/demo/tests/mariadb.test.ts`, `apps/demo/tests/coexistence.test.ts` and `pnpm-lock.yaml`.
    - Tests: ADR 0010 Decision 8's end-to-end sequence against MariaDB, and the "does not support" messages.
12. **Closure.**
    - Files: `docs/roadmaps/dialects.md` (both DIA-11 items), and `docs/architecture.md` (a paragraph under "Portable engine and dialect adapters").
    - Checks: the full `pnpm check` with native timings, plus greps confirming that:
      - `libs/mysql` and `libs/mysql-driver` contain no `mariadb` (the boundary gate);
      - `libs/core/src` contains no `mariadb`;
      - `libs/cli` depends on no MySQL-family package.

If a slice does not fit, it returns `rescope` with the split point. The natural splits are slice 3 by directory, and slice 10 between tests 1–5 and 6–9.

## Probe results (DIA-11-3, 2026-12-01)

P2–P20 ran on the pinned 12.3.4 server (darwin-arm64 source build, `lower_case_table_names = 2`). `libs/mariadb/tests/native/probes.ts` asserts each observation, so a server change fails `pnpm check`. The raw values are in the [record](dialects-poc.md#dia-11-3-native-probes-p2p20). An error written `errno N` has a MariaDB-only number that mysql2 names after an unrelated MySQL error.

| Probe | Observation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Row: handling                                                                                                                                                                                                                                            |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P2    | The subset's `sql_mode` reads back verbatim. `SET NAMES utf8mb4 COLLATE utf8mb4_uca1400_ai_ci` gives that `collation_connection`. `lock_wait_timeout` is 86400 before the driver lowers it to 5.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 7, 33: hook confirmed                                                                                                                                                                                                                                    |
| P3    | `/*M!` runs, and `/*M!NNNNNN` runs up to the server version (`120304`, not `120305`). `/*m!` is a plain comment. `/*!` runs, but `/*!NNNNN` from 50700 to 99999 is skipped. `/*+ … */` is accepted. Comments do not nest. `--` needs whitespace (`5--1` is 6), and a `--` at the end is a comment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 1, 3: shared confirmed. 2: hook confirmed, for `/*M!` only (case-sensitive).                                                                                                                                                                             |
| P4    | 247 of the 686 name-like `KEYWORDS` words are reserved. 20 are reserved only in MariaDB, such as `OFFSET`, `RETURNING`, `VECTOR` and `CURRENT_ROLE`. 36 are reserved only in MySQL, such as `DATABASE`, `SCHEMA`, `GENERATED`, `STORED`, `VIRTUAL`, `ROW`, `FUNCTION` and the window functions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 4: hook confirmed                                                                                                                                                                                                                                        |
| P5    | ADR 0009 Decision 3's escapes, `''` and number forms hold. `"…"` is a string. The server accepts `$`- and digit-leading names and adjacent-literal concatenation, which the subset rejects as for MySQL. Non-BMP names fail.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 5: shared confirmed                                                                                                                                                                                                                                      |
| P6    | `COLUMN_TYPE` has display widths: `tinyint(4)`, `int(11)`, `int(10) unsigned`, `bigint(20)`, `year(4)`, and `tinyint(1)` for `boolean`. The other 23 types read as in MySQL. `json` is `longtext` with `utf8mb4_bin`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 8: shared list confirmed. 9: reject confirmed. 10: hook needed.                                                                                                                                                                                          |
| P7    | `FLOAT(p)`, `REAL`, `JSON` and `YEAR` are parse errors in `CAST`, in queries and in generated columns. Bare `FLOAT`, `DOUBLE` and the other subset types work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 11: hook needed                                                                                                                                                                                                                                          |
| P8    | All 26 precedence cases give ADR 0009 Decision 4's grouping: `NOT`, `BETWEEN`, `IS`, `IN`, `XOR` and `COLLATE`. `\|\|` and `&&` are OR and AND, and `->` is a parse error. `UNION`, `INTERSECT` and `EXCEPT` support `ALL` and `DISTINCT`, and `INTERSECT` binds tighter. `LIMIT … OFFSET` and `LIMIT m, n` work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 6, 12, 13: shared; no expression-member hook                                                                                                                                                                                                             |
| P9    | The defaults are `utf8mb3_uca1400_ai_ci` and `utf8mb4_uca1400_ai_ci` (from `character_set_collations`), plus `ascii_general_ci` and `latin1_swedish_ci`. `COLLATIONS` has 4, 10, 35 and 78 rows for those charsets. Full names and ids are in `COLLATION_CHARACTER_SET_APPLICABILITY`, for example `utf8mb4_0900_ai_ci` with id 255. **A `0900` alias is reported under its declared name** in `COLUMNS`, `TABLES`, `SCHEMATA` and `@@collation_connection`. A charset without `COLLATE` takes that charset's map default, not the database's or the table's collation. `utf8` is `utf8mb3`.                                                                                                                                                                                                                                        | 14: hook, changed: the charset table includes the aliases as their own names, with no canonicalization. 15: confirmed.                                                                                                                                   |
| P10   | MariaDB creates and enforces an inline `REFERENCES`: the constraint is named `1`, with a key `a`, and inserts fail.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 18: shared rejection confirmed                                                                                                                                                                                                                           |
| P11   | A generated column with `NULL`, `NOT NULL`, `DEFAULT` or `PRIMARY KEY` is a parse error (MySQL's `valid/generated.sql` has `STORED NOT NULL`). `UNIQUE` and `CHECK` are accepted. It always reads as nullable. `PERSISTENT` reads back as `STORED`. VIRTUAL ↔ STORED and VIRTUAL ↔ plain fail (errno 1907); STORED → plain and plain → STORED succeed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 19: changed. Shared conversions; **reject** generated `NULL`, `NOT NULL` and `PRIMARY KEY` through a column-attribute hook.                                                                                                                              |
| P12   | A column-level `CHECK` is named after its column (`LEVEL = Column`) and takes no `CONSTRAINT name` (parse error). A column takes at most one. A table-level unnamed check is `CONSTRAINT_<n>`, with the lowest free number per table, in `CREATE` and `ALTER` alike. `CHECK` and foreign-key names share one scope per table; equal names in two tables are accepted for both kinds. `JSON` adds a column check `json_valid(doc)`, which an explicit column check replaces. A violation fails with errno 4025.                                                                                                                                                                                                                                                                                                                      | 22: hook confirmed, with these rules. 23: hook confirmed, extended to foreign-key names. Column-level `CONSTRAINT name CHECK` and a second column check: **reject** (column-attribute hook).                                                             |
| P13   | `@uncutsql/mysql`'s `supportIndexes` derives the same index names for the six naming cases, with one exception. **A `DESC` key part covers a foreign key** (`KEY x (a DESC)`, `INDEX ix (c DESC, a)`). Survival, positional naming, `_2` suffixes, `ER_DUP_KEYNAME` refusals, `CREATE INDEX` drops and form dependence match fact 5. Foreign-key names differ: the constraint name, else the `index_name`, else `1`, `2`, … per table (counting only unnamed foreign keys in `CREATE TABLE`, the highest plus one in `ALTER TABLE`). Because the `index_name` is also the constraint name, two `FOREIGN KEY fx` collide, and a `primary` `index_name` fails even when covered. A declared number that an unnamed foreign key takes also fails. `DROP FOREIGN KEY f, ADD CONSTRAINT g …` on the same columns renames the key to `g`. | 24: changed from shared to **hook**: index naming takes the usable-key-part rule as a parameter, and foreign-key names go to the derived-name and name-scope hooks. The trigger is not met: one predicate of `model/indexes.ts` differs, not the module. |
| P14   | `RENAME TABLE` and `ALTER TABLE … RENAME TO` keep every constraint name (`ch_chk_abc`, `ch_ibfk_x`). Renaming a column rewrites the `CHECK` clauses and generation expressions that read it, so it succeeds alone, and MySQL's drop-and-add and `MODIFY` forms also succeed. Foreign-key column renames update the constraint. A retype fails (`ER_FK_COLUMN_CANNOT_CHANGE`). Views become invalid (`ER_VIEW_INVALID`).                                                                                                                                                                                                                                                                                                                                                                                                             | 25: hook needed (the rule renames nothing). Column renames: shared.                                                                                                                                                                                      |
| P15   | `STATISTICS` has `IGNORED` but no `EXPRESSION` or `IS_VISIBLE`, and `INVISIBLE` is a parse error. `VIEWS` adds `ALGORITHM`. `VIEW_DEFINITION` qualifies columns with the database, drops introducers and writes `cast(… as char charset utf8mb4)`. `COLUMN_DEFAULT` quotes strings (`'x'`, `'it''s'`) and writes `NULL` for a NULL default. SQL NULL means no default. Expressions read back as text (`current_timestamp()`, `uuid()`), and `ON UPDATE` appears in `EXTRA`.                                                                                                                                                                                                                                                                                                                                                         | 26, 27: hooks confirmed. 28: unchanged. 29: shared: the fingerprint reads the definition as opaque text.                                                                                                                                                 |
| P16   | A failing DDL statement commits the open transaction, and a temporary table does not. `ALTER TABLE` and `RENAME TABLE` are atomic. **`DROP TABLE da, nosuch` drops `da`**, and `DROP TABLE nosuch, db` drops `db`. Temporary tables are listed in `TABLES` as `TEMPORARY`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 30: shared confirmed. 31: hook needed. 26–28: the introspection queries skip `TEMPORARY`.                                                                                                                                                                |
| P17   | `GET_LOCK` survives DDL and `COMMIT`. Names of 41, 64 and 65 characters are accepted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | 32: shared confirmed                                                                                                                                                                                                                                     |
| P18   | The embedded root has an empty `plugin` (native password). mysql2 3.24.6 sends id 255 for `charset: "utf8mb4_0900_ai_ci"`, and the session keeps that collation. It does not know `utf8mb4_uca1400_ai_ci`. Its default is `utf8mb4_unicode_ci`, and `-IGNORE_SPACE` keeps `IGNORE_SPACE` out of the mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 34: shared client and charset option; the session's `SET NAMES` (row 7) sets the collation                                                                                                                                                               |
| P19   | The four system databases exist. The embedded server also has `test`, created by `mariadb-install-db` and not a system database.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 35: changed: system names shared; the hook covers only the dialect record                                                                                                                                                                                |
| P20   | ADR 0011's probes 2–4, 6, 8–10, 12 and 13 give MySQL's outcomes. A non-fitting `DEFAULT (300)` fails at `CREATE TABLE` rather than at insert, and a generated `DEFAULT` is a parse error. They differ on the following: zero dates are stored under the default mode (refused under the subset's mode); `TIMESTAMP` stores up to `2106-02-07 06:28:15` UTC; `datetime(3) DEFAULT CURRENT_TIMESTAMP` is accepted; a generated column accepts an explicit NULL (an explicit value fails with errno 1906); a foreign key may reference a non-unique key (no `restrict_fk_on_non_standard_key`). Permuted, prefix and view targets fail.                                                                                                                                                                                                | 36: recorded for the follow-up ADR                                                                                                                                                                                                                       |

**Hooks the later slices need:**

| Hook                    | Probe                         | Needed                  | Content                                                                                                                                                                      |
| ----------------------- | ----------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `castTypes`             | P7                            | Yes (slice 4)           | Without `json`, `real` and `year`. `float` takes no parameter.                                                                                                               |
| Expression members      | P8                            | No                      |                                                                                                                                                                              |
| Column attributes (new) | P11, P12                      | Yes (slice 4)           | The `Generated` member refuses `NULL`, `NOT NULL` and `PRIMARY KEY`. `Check` refuses `CONSTRAINT name` and a second column check. Neutral derivation as Decision 4 requires. |
| `COLUMN_TYPE` parser    | P6                            | Yes (slice 8)           | Integer widths, `year(4)`, `tinyint(1)`                                                                                                                                      |
| Derived names           | P12, P13                      | Yes (slice 7)           | `CHECK`: the column name, else `CONSTRAINT_<n>` (lowest free). Foreign key: the name, else `index_name`, else `<n>`.                                                         |
| Name scope              | P12, P13                      | Yes (slice 6)           | Per table, `CHECK` and foreign keys together, `index_name` included                                                                                                          |
| Index naming            | P13                           | Yes (slice 6), narrowed | Only the usable key-part rule: `DESC` parts count.                                                                                                                           |
| Rename rule             | P14                           | Yes (slice 7)           | Renames no constraint                                                                                                                                                        |
| `dropTables` form       | P16                           | Yes (slice 7)           | One `DROP TABLE` per table                                                                                                                                                   |
| `dropCheck` form        | DIA-11-12 native row-22 pair  | Yes (slice 7)           | `DROP CONSTRAINT name` instead of `DROP CHECK name`                                                                                                                          |
| `omittedAction` form    | DIA-11-14 live-model equality | Yes (slice 9)           | RESTRICT for an omitted action                                                                                                                                               |
| Catalog queries         | P15, P16                      | Yes (slice 8)           | `STATISTICS.IGNORED`, no `EXPRESSION`; `CHECK_CONSTRAINTS.TABLE_NAME`; quoted `COLUMN_DEFAULT`; `TEMPORARY` excluded                                                         |
| Client charset          | P18                           | No                      | mysql2 keeps `utf8mb4_0900_ai_ci`, and the session sets the collation.                                                                                                       |
| System databases        | P19                           | No                      |                                                                                                                                                                              |

## Revision (DIA-11-12, 2026-12-01)

Found while implementing slice 7's MariaDB lowering. It amends rows 22 and the hook tables above.

- **(a) Observation.** On 12.3.4, `ALTER TABLE t DROP CHECK c` is a parse error (`ER_PARSE_ERROR`). `ALTER TABLE t DROP CONSTRAINT c` drops the check.
- **(b) Hook.** `LoweringProfile.dropCheck: DropCheckForm`, where `DropCheckForm = "dropCheck" | "dropConstraint"`. MySQL's default `"dropCheck"` writes `DROP CHECK name` unchanged. `"dropConstraint"` writes `DROP CONSTRAINT name`. The hook is flavor-free and is tested in `libs/mysql` with a neutral derivation. Its instantiation cost is measured as Decision 4 requires.
- **(c) `LEVEL`.** Lowering writes every CHECK, column checks included, as a named table-level element. MariaDB then records `CHECK_CONSTRAINTS.LEVEL = 'Table'` where a parsed column check has `'Column'`. The model does not distinguish the two, so native comparisons of migrated catalogs ignore `LEVEL`.
- **(d) Generated columns.** MySQL's shared rule already avoids the conversions P11 refuses, so no hook is needed.

## Revision (DIA-11-14, 2026-12-01)

Found while checking the live model against 12.3.4 for slice 9. It amends row 24 and the hook tables above.

- **(a) Observation.** On 12.3.4, `INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS` reports an omitted `ON DELETE` or `ON UPDATE` as `RESTRICT`, the same as an explicit `RESTRICT`; an explicit `NO ACTION` reads `NO ACTION`. MySQL 8.4 reports an omitted action as `NO ACTION`. `libs/mysql`'s physical set fills an absent action with `NO ACTION`, so the canonical form of a foreign key without actions differs from the live one (fixtures `qualified-names.sql` and `name-scope.sql`). The foreign-key diff in `alter.ts` reads the same set, so lowering would also re-create foreign keys that have not changed.
- **(b) Hook.** `LoweringProfile.omittedAction: OmittedActionForm`, where `OmittedActionForm = "NO ACTION" | "RESTRICT"`. MySQL's default `"NO ACTION"` leaves behavior unchanged. The value fills an absent `onDelete` or `onUpdate` in the physical set, which the canonical form and the foreign-key diff both read, so an omitted action equals an explicit one that matches the server's default. The hook is flavor-free and is tested in `libs/mysql` with a neutral derivation. Its instantiation cost is measured as Decision 4 requires. `libs/mariadb` keeps `"NO ACTION"` until slice 9 sets `RESTRICT`.
- **(c) Rejected alternative.** A driver-only fold of `NO ACTION` into `RESTRICT`. It would hide a real difference between an explicit `NO ACTION` and `RESTRICT`, and lowering would still re-create the foreign keys.

## Rejected alternatives

- **A shared family package now.** See Decision 4: the structure is shared, so it would move about 13,700 lines for no isolation. The re-evaluation trigger keeps the option open per layer.
- **A copy or fork of `libs/mysql` or `libs/mysql-driver`** (invariant 2).
- **A flavor switch in the MySQL packages**, or MariaDB as a mode of the MySQL `dialect` record. Either branches on a server flavor (invariant 1) and names MariaDB in `libs/mysql`.
- **Rejecting `/*M!` in MySQL's trivia.** It names MariaDB syntax in `libs/mysql` and rejects comments that are valid in MySQL.
- **A MariaDB pre-scan for `/*M!`** instead of per-assembly trivia. It would re-implement MySQL's string, identifier and comment boundaries (a partial copy). It would also miss codecs used outside the document, such as the expression codec, and the driver's script splitter.
- **Hook parameters as flags**, such as `functionalKeyParts: false`. ADR 0008 rejected flags. Member records are replaced instead (ADR 0002 Decision 1).
- **Modeling `JSON` in DIA-11.** It needs model and lowering rules for the implicit, column-named check (M9). That belongs with the follow-up on MariaDB-only types.
- **Pinning 11.8 or 11.4.** 12.3 is the newest LTS, and it has the latest EOL (M1). **A rolling release** (13.1) is supported only until the next one.
- **Semantic resolution in DIA-11.** Its server facts differ (row 36), and a resolver over unprobed facts would report false facts. The follow-up ADR compares it with ADR 0011.
- **Homebrew bottles, a container, a Linux-only server or an external server everywhere** (Decision 2, options B–E). B is not an official artifact and is bound to the Homebrew prefix; C is the container default ADR 0009 rejected; D and E leave the development machine without pinned native tests by default. B and C stay the fallbacks if slice 1's measurements are unacceptable.

## Consequences

- **`libs/mysql` and `libs/mysql-driver` gain flavor-free hooks** and a per-assembly token layer.
  - Their default exports, behavior and tests are unchanged, except for messages reworded to be server-neutral.
  - Each hook's type cost is measured in its slice.
  - A permanent boundary check keeps `mariadb` out of both packages.
- **Core is unchanged.** The CLI gains one `official-plugins.json` entry and no dependency.
- **MariaDB models reuse the `mysql:` option keys.** Snapshots stay per dialect through the history's `dialect` column.
- **The native suite** builds the server on the first macOS run (Decision 2), so it needs the toolchain and network access once. `UNCUTSQL_MARIADB=off` is the escape.
- **Follow-up ADRs:**
  - MariaDB semantic resolution and codegen;
  - MariaDB-only types and forms;
  - a MariaDB language service.
- **DIA-08 candidates, named only.** The harness distribution record is the first harness shared between two targets, through a hook. Extracting it, and any `@uncutsql/mysql-family` layer, is reconsidered when the re-evaluation trigger fires or DIA-14 adds a third target.
