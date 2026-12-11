# @uncutsql/codec

## 0.4.0

### Minor Changes

- c526f6d: Parsing is faster: a 200-table SQLite schema parses in half the time, and PostgreSQL schemas in about 20–35% less. Errors and their messages are unchanged.

  `@uncutsql/codec` adds what made it faster, for grammars built on it:

  - `Codec.refuse`, the error a codec's decode certainly fails with at a position, found without decoding. `alternatives`, `optional`, `repeat` and `attempt` skip a member that refuses and still report its error. `guarded(refuse, codec)` builds a token from one check.
  - `lexemeOf`, `keywordToken` and `exactToken`, the token leaves of a dialect, and `TriviaStep` with `fromTriviaStep` to write trivia once.
  - `firstContinuation` and `continuationScans`, for an expression engine that reuses its last operator scan at the same position.

- 45a120c: Expressions parse faster: about 20% on SQLite schemas and up to 18% on PostgreSQL ones. Errors and their messages are unchanged.

  `@uncutsql/codec` lets expression forms refuse like other codecs: an `ExpressionMember` may carry `refuse`, and `firstPrimary` tries primary forms in order, skipping those that refuse while still reporting their errors. `refusalOf(codec)` passes a codec's refusal to a form that starts with it, and `scanned(scan, encode)` builds a token from one synchronous scan.

## 0.3.0

### Minor Changes

- 150aefd: `@uncutsql/codec` exports the precedence-climbing expression engine that the DuckDB and MySQL grammars used to copy: `precedenceClimbing(levels)`, its member types (`ExpressionMember`, `ExpressionMembers`, `InfixShape`, …), `tokenPositions`, `infix`, `rejectedInfix` and `rejectedOperator`. It also exports the decode and encode steps every dialect codec repeated: `attempt`, `expect`, `built`, `encodeError` and `absurd`.

## 0.2.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
