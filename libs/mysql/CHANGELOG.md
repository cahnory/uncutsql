# @uncutsql/mysql

## 0.10.2

### Patch Changes

- 6bc2cde: `fromDatabaseSchema`, lowering and canonical models refuse the core list `virtualTables` by name with `EncodeError`.
- Updated dependencies [6bc2cde]
  - @uncutsql/core@0.22.0

## 0.10.1

### Patch Changes

- 2dc007d: `fromDatabaseSchema` and lowering refuse the core lists that MySQL does not model, privileges and default privileges, with `EncodeError`.
- Updated dependencies [2dc007d]
  - @uncutsql/core@0.21.0

## 0.10.0

### Minor Changes

- cee34b4: **Breaking:** `fromDatabaseSchema` and lowering refuse the core lists that MySQL does not model, operators, operator families, casts, conversions, languages, transforms, access methods, text search objects, foreign data, publications, subscriptions and security labels, with `UnsupportedOperator`, `UnsupportedOperatorFamily`, `UnsupportedCast`, `UnsupportedConversion`, `UnsupportedLanguage`, `UnsupportedTransform`, `UnsupportedAccessMethod`, `UnsupportedTextSearch`, `UnsupportedForeignData`, `UnsupportedPublication`, `UnsupportedSubscription` and `UnsupportedSecurityLabel`. Externals of the new kinds (`publications`, `foreignData`) are refused with `UnsupportedExternal`, and `publicationMembers` with `UnsupportedPublication`.

  Breaking: `MigrationDiagnosticCode` gains those codes. Breaking for exhaustive consumers.

### Patch Changes

- Updated dependencies [cee34b4]
  - @uncutsql/core@0.20.0

## 0.9.0

### Minor Changes

- 5311ad9: **Breaking:** `fromDatabaseSchema` and lowering refuse the core lists that MySQL does not model, rules, policies, event triggers and statistics, with `UnsupportedRule`, `UnsupportedPolicy`, `UnsupportedEventTrigger` and `UnsupportedStatistics`.

  Breaking: `MigrationDiagnosticCode` gains those four codes. Breaking for exhaustive consumers.

### Patch Changes

- Updated dependencies [5311ad9]
  - @uncutsql/core@0.19.0

## 0.8.2

### Patch Changes

- Updated dependencies [44e90a9]
  - @uncutsql/core@0.18.0

## 0.8.1

### Patch Changes

- Updated dependencies [0ca29e5]
  - @uncutsql/core@0.17.0

## 0.8.0

### Minor Changes

- 7cf7fc3: The semantic schema says which dialect resolved it (`"sqlite"`, `"postgresql"`, `"mysql"`, `"duckdb"`, `"libsql"`; D1 resolves as SQLite), and a foreign key carries its constraint's name when the SQL declares one (`CONSTRAINT author FOREIGN KEY ...`).

### Patch Changes

- Updated dependencies [7cf7fc3]
  - @uncutsql/core@0.16.0

## 0.7.4

### Patch Changes

- Updated dependencies [ae6483c]
  - @uncutsql/core@0.15.0

## 0.7.3

### Patch Changes

- Updated dependencies [d2315ca]
- Updated dependencies [2eba7e4]
  - @uncutsql/core@0.14.0

## 0.7.2

### Patch Changes

- c526f6d: Parsing is faster: a 200-table SQLite schema parses in half the time, and PostgreSQL schemas in about 20–35% less. Errors and their messages are unchanged.

  `@uncutsql/codec` adds what made it faster, for grammars built on it:

  - `Codec.refuse`, the error a codec's decode certainly fails with at a position, found without decoding. `alternatives`, `optional`, `repeat` and `attempt` skip a member that refuses and still report its error. `guarded(refuse, codec)` builds a token from one check.
  - `lexemeOf`, `keywordToken` and `exactToken`, the token leaves of a dialect, and `TriviaStep` with `fromTriviaStep` to write trivia once.
  - `firstContinuation` and `continuationScans`, for an expression engine that reuses its last operator scan at the same position.

- Updated dependencies [c526f6d]
- Updated dependencies [45a120c]
- Updated dependencies [1a94b2a]
  - @uncutsql/codec@0.4.0
  - @uncutsql/core@0.13.0

## 0.7.1

### Patch Changes

- Updated dependencies [ed0de47]
- Updated dependencies [f62cf7a]
  - @uncutsql/core@0.12.0

## 0.7.0

### Minor Changes

- 738509c: **Breaking:** `canonicalDatabaseSchema` returns an `Effect<DatabaseSchema, EncodeError>` instead of throwing for a model it cannot write (an unsupported enum or comment), like the PostgreSQL and DuckDB functions of the same name.

### Patch Changes

- Updated dependencies [738509c]
  - @uncutsql/core@0.11.0

## 0.6.3

### Patch Changes

- 57a876c: Data statements in migrations are not supported yet for this dialect: `finalize` refuses a draft that holds one, `generate --draft` needs a schema change, and `generate` refuses a `migrate` answer.
- Updated dependencies [127884b]
- Updated dependencies [9d01889]
- Updated dependencies [57a876c]
- Updated dependencies [3580fee]
- Updated dependencies [bdf04a0]
- Updated dependencies [7d67169]
- Updated dependencies [7e609d0]
- Updated dependencies [e055891]
  - @uncutsql/core@0.10.0

## 0.6.2

### Patch Changes

- Updated dependencies [150aefd]
- Updated dependencies [d98b448]
- Updated dependencies [b1de51e]
  - @uncutsql/codec@0.3.0
  - @uncutsql/core@0.9.0

## 0.6.1

### Patch Changes

- Updated dependencies [e6cb9c6]
  - @uncutsql/core@0.8.0

## 0.6.0

### Minor Changes

- 589548c: **Breaking:** The CLI now loads an experimental dialect or driver only once your configuration accepts it by name. The MySQL, MariaDB, DuckDB, Cloudflare D1 and libSQL dialects and drivers are experimental: a project using one of them fails with a message until you add, for example:

  ```json
  "experimentalDialect": "mysql",
  "experimentalDriver": "mysql"
  ```

  The names are `mysql`, `mariadb`, `duckdb`, `d1` and `libsql`. A project that only generates code needs `experimentalDialect` alone. On the command line, `--experimental-dialect <name>` and `--experimental-driver <name>` do the same for one command. `uncutsql init` labels these packages and writes the keys after you confirm. SQLite and PostgreSQL projects are unaffected.

### Patch Changes

- Updated dependencies [589548c]
  - @uncutsql/core@0.7.0

## 0.5.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

### Patch Changes

- daae698: Mark the package as experimental in its README. MySQL, MariaDB, DuckDB, Cloudflare D1 and libSQL support is a proof of concept that is not actively developed. UncutSQL focuses on SQLite and PostgreSQL. No code changes.
- Updated dependencies [a2a0d82]
  - @uncutsql/codec@0.2.0
  - @uncutsql/core@0.6.0

## 0.4.0

### Minor Changes

- c6ee8c6: **Breaking:** Schema files accept `ALTER DATABASE`, `DROP DATABASE`, `DROP TABLE`, `DROP VIEW`, `RENAME TABLE` and the column, key and constraint actions of `ALTER TABLE`, applied in order; MariaDB also accepts `ALTER TABLE … DROP CONSTRAINT` for a table `CHECK`. This covers what `uncutsql generate` writes. Other statements are not supported yet.

  Breaking: the `Statement`, grammar and member types gain members, `ModelProfile` has new required fields, and some error messages changed.

### Patch Changes

- Updated dependencies [d933ebf]
- Updated dependencies [6d49b58]
- Updated dependencies [c6ee8c6]
- Updated dependencies [24f2a7e]
- Updated dependencies [74a41cc]
  - @uncutsql/core@0.5.0

## 0.3.0

### Minor Changes

- 5a4c78e: **Breaking:** The semantic `text` domain can list its allowed `values`. MySQL `enum` and DuckDB `ENUM` columns now generate string literal unions instead of `string`; set the TypeScript mapper's `types.allowedValues` to `"kind"` to keep the previous types. MySQL and MariaDB `enum` and `set` members lose their trailing spaces, as on the server.

### Patch Changes

- 59160d5: A schema model that holds comments is refused with `UnsupportedComment`, naming each commented object, instead of being written without them. Comments are not supported in this dialect yet.
- 2b1a582: A schema model that holds extensions is refused with `UnsupportedExtension`, naming each extension, instead of being written without them. Extensions are not supported in this dialect yet.
- Updated dependencies [5a4c78e]
- Updated dependencies [59160d5]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [9191bd6]
- Updated dependencies [520eed0]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0

## 0.2.0

### Minor Changes

- 1feeaaf: Accept `USING BTREE` and `USING HASH` on indexes, and `SQL SECURITY` and `WITH [CASCADED | LOCAL] CHECK OPTION` on views. They are modeled, migrated and compared with the live database.

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
  - @uncutsql/core@0.3.0

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/core@0.2.1
  - @uncutsql/codec@0.1.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of MySQL 8.4 LTS support: `@uncutsql/mysql` reads and formats MySQL schemas, writes migrations and resolves schemas for code generation; `@uncutsql/mysql-driver` applies and rolls back migrations on a MySQL 8.4 server.

### Patch Changes

- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
