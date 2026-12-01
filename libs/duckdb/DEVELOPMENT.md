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
- [ ] 2. DIA-14-3, native harness and probes (`@duckdb/node-api` 2.0.1-r.1).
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

## Tests

- `tests/trivia.test.ts`: whitespace, comments, nested and unclosed comment errors with their
  offsets, `#` as a token, and the empty encoding.
- `tests/package.test.ts`: the dependencies (codec, core and effect only), the devDependencies
  (conformance and tsdown only), both entry points, and the absence of a `dialect` export.

## Boundaries

`scripts/check-codegen-boundaries.ts` lists `duckdb` with `codec`, `conformance` and `core`. Its
`src/` may not import `@duckdb/*` or `duckdb`, and `conformance` stays client-free. Tests may
import the client once DIA-14-3 adds it.

## Breaking changes

None yet: the package is not published.
