# @uncutsql/mariadb — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

**Scope.** MariaDB 12.3.4 (12.3 LTS), composed over `@uncutsql/mysql` through flavor-free hooks,
as decided in [ADR 0012](../../docs/adr-0012-mariadb-target.md). This package has no
database-driver dependency, and `libs/mysql` never names it.

## Progress at a glance

**Checked means implemented within the stated limits.** The checklist follows the slices of
[ADR 0012, Decision 8](../../docs/adr-0012-mariadb-target.md).

- [x] 1. DIA-11-2, harness and package scaffold: the MySQL harness takes a distribution record,
      the pinned 12.3.4 server is built or downloaded by checksum, native item 1 (P1) and the
      configuration paths are tested.
- [x] 2. DIA-11-3, probes P2–P20: `tests/native/probes.ts` asserts each observation natively, and
      [ADR 0012's amendment](../../docs/adr-0012-mariadb-target.md#probe-results-dia-11-3-2026-12-01)
      lists the hooks the later slices need.
- [x] 3. DIA-11-4, per-assembly trivia and tokens in `libs/mysql`: `mysqlGrammar({ trivia })`
      builds every token from the hook's comment rules
      ([MySQL notes](../mysql/DEVELOPMENT.md#grammar-hooks)).
- [x] 4. DIA-11-5, grammar hooks in `libs/mysql`: `mysqlGrammar` takes `lexicon`, `typeNames`,
      `castTypes` and `keyParts`, and its grammar messages name the server, not MySQL
      ([MySQL notes](../mysql/DEVELOPMENT.md#grammar-hooks)).
- [ ] 5. MariaDB grammar. Partly done (DIA-11-7): word lists, trivia and the `mariadbGrammar()`
      assembly ([Grammar](#grammar)), with native item 2. Fixtures, the conformance corpus and
      native items 3–5 follow.
- [ ] 6. Model.
- [ ] 7. Lowering and the `dialect` record.
- [ ] 8. Driver hooks in `libs/mysql-driver`.
- [ ] 9. MariaDB driver: connection, introspection and fingerprint.
- [ ] 10. MariaDB driver: execution and partial failure.
- [ ] 11. CLI and end-to-end.
- [ ] 12. Closure.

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

The messages are exported constants of `src/grammar.ts` and `src/lexer/trivia.ts`; each names
MariaDB, which `libs/mysql` never does. `src/tokens.ts` (`./tokens`) builds `trivia` and
`skipMariadbTrivia` with MySQL's `triviaCodec` and `triviaSkipper`.

## Testing

`tests/trivia.test.ts` checks the comment rules and that `/*M!` is rejected wherever a token is
read. `tests/grammar.test.ts` checks each rejection (committed, at its offset, with its message,
and refused on encode) and independence from MySQL's `grammar` and from a second
`mariadbGrammar()`.

Native item 2 (word lists) runs two checks in `tests/native.test.ts`: the name-like `WORD` set
of `INFORMATION_SCHEMA.KEYWORDS` equals `grammar.lexicon.keywords`, and the words for which
`CREATE TEMPORARY TABLE t (<word> INT)` fails equal `grammar.lexicon.reserved`.

`tests/native.test.ts` checks against a real MariaDB 12.3.4 server
([ADR 0012, Decision 2](../../docs/adr-0012-mariadb-target.md)). `tests/native/server.ts` holds the
MariaDB distribution record and uses the harness of `@uncutsql/mysql/native-testing`. The
environment selects the server:

- Unset: an embedded server, cached in `$TMPDIR/uncutsql-mariadb/12.3.4-<platform>`
  (`os.tmpdir()`). Later runs reuse that tree without network access.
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
  `mariadb-install-db --no-defaults --auth-root-authentication-method=normal`. It starts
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
instead of 27 s. The native file takes about 40 s with a cached server.
