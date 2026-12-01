# @uncutsql/duckdb — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Bidirectional DuckDB schema syntax codecs, built on `@uncutsql/codec` and Effect.

**Scope.** The schema subset of DuckDB 2.0.1, as decided in
[ADR 0013](../../docs/adr-0013-duckdb-schema-subset.md). This package has no database-driver
dependency and no `dialect` record yet. Its `.` entry point exports nothing; `./tokens` exports
the trivia.

## Progress at a glance

**Checked means implemented within the stated limits, not complete DuckDB conformance.**
The checklist follows the DIA-14 slices of [ADR 0013, Decision 10](../../docs/adr-0013-duckdb-schema-subset.md).

- [x] 1. DIA-14-2, package scaffold and trivia: whitespace, `--` line comments (`#` is not a
      comment) and `/* */` block comments. A `/*` inside a block comment and an unclosed `/*` are
      committed errors. Type-check cost is in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-duckdb-schema-subset).
- [x] 2. DIA-14-3, native harness and probes (`@duckdb/node-api` 2.0.1-r.1): native item 1 and
      probes P1–P6, P13 and P15 run in-process. Results are in
      [docs/dialects-poc.md](../../docs/dialects-poc.md#dia-14-3-native-harness-and-probes).
- [ ] 3. DIA-14-4, lexical layer: bare and quoted names, keywords, strings, numbers and operators.
- [ ] 4. DIA-14-5, type names, nested types included.
- [ ] 5. DIA-14-6, expressions.
- [ ] 6. DIA-14-7, `CREATE SCHEMA`, `CREATE TABLE` and the schema document; grammar conformance.
- [ ] 7. DIA-14-8, model: namespaces, tables, constraints and nested data types.
- [ ] 8. DIA-14-9, indexes.
- [ ] 9. DIA-14-10, views.
- [ ] 10. DIA-14-11, closure of the schema subset.

The lowering and the driver (DIA-14-12) and semantic resolution (DIA-14-13) are follow-up ADRs
and are not on this checklist.

## Trivia

`skipDuckdbTrivia(source, offset)` returns the offset of the first character that is not trivia.
`trivia` is the codec that fails committed at a block comment it cannot skip; it encodes to `""`.

- **Whitespace:** space, tab, line feed, carriage return, vertical tab and form feed.
- **Line comments:** `--` runs to the end of the line, including at the end of input. The line
  end itself is left for the whitespace rule.
- **Block comments:** `/* … */` do not nest. An opening `/*` inside a block comment is rejected
  with `nested block comments are not supported`, even when the outer comment is closed.
- **Unclosed comments:** rejected with the expected text `"*/"`.
- **Positions:** both committed errors are reported at the offset of the outer `/*`, the comment
  the skipper could not consume.

## Testing

- `tests/trivia.test.ts`: whitespace, comments, nested and unclosed comment errors with their
  offsets, `#` as a token, and the empty encoding.
- `tests/package.test.ts`: the dependencies (codec, core and effect only), the devDependencies
  (conformance, tsdown and the exact `@duckdb/node-api` pin), the entry points, and the absence
  of a `dialect` export.
- `tests/native.test.ts`: native item 1 (`version()` is `v2.0.1`, `preserve_identifier_case` is
  `preserve_case`, `enable_legacy_parser` is false or absent), a check that instances are not
  shared, probes P1–P6, P13 and P15 (`tests/native/probes.ts`), and the configuration paths.

**Native engine** (`tests/native/engine.ts`, unpublished export `./native-testing`). DuckDB
2.0.1 runs in-process through the `@duckdb/node-api` `2.0.1-r.1` devDependency. Its native
library comes from the platform's `@duckdb/node-bindings-<os>-<cpu>` optional dependency, about
63 MB, pinned by `pnpm-lock.yaml`. After `pnpm install` the tests run offline, with no server,
container or download.

- `withInstance(body)` opens a fresh `:memory:` instance with `autoinstall_known_extensions` and
  `autoload_known_extensions` set to `false`, and closes it afterward. Two checks never share an
  instance, and no check loads or downloads an extension.
- `UNCUTSQL_DUCKDB` unset or empty runs the native tests. `UNCUTSQL_DUCKDB=off` skips them with
  the reason "UNCUTSQL_DUCKDB=off: native DuckDB tests are disabled (unset it to run them)". Any
  other value is a configuration error. The runner and release checks never set `off`.
- If the bindings cannot load, for example when the optional platform dependency is missing,
  every native test fails. The error says to reinstall with the optional dependency or to set
  `UNCUTSQL_DUCKDB=off`. Native tests never skip on their own.
- **Changing the pin:** update `@duckdb/node-api` and `pinnedVersion` together, re-run the
  probes, and record the results in `docs/dialects-poc.md`.

## Boundaries

`scripts/check-codegen-boundaries.ts` lists `duckdb` with `codec`, `conformance` and `core`. Its
`src/` may not import `@duckdb/*` or `duckdb`, and `conformance` stays client-free. Only
`tests/` imports `@duckdb/node-api`.

## Breaking changes

None yet: the package is not published.
