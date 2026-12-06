# @uncutsql/codec

## 0.3.0

### Minor Changes

- 150aefd: `@uncutsql/codec` exports the precedence-climbing expression engine that the DuckDB and MySQL grammars used to copy: `precedenceClimbing(levels)`, its member types (`ExpressionMember`, `ExpressionMembers`, `InfixShape`, …), `tokenPositions`, `infix`, `rejectedInfix` and `rejectedOperator`. It also exports the decode and encode steps every dialect codec repeated: `attempt`, `expect`, `built`, `encodeError` and `absurd`.

## 0.2.0

### Minor Changes

- a2a0d82: Run on Node.js 22.19 or later instead of 24.11. The SQLite, Cloudflare D1 and libSQL drivers still need Node.js 24.11 or later: the SQLite and D1 drivers check migration scripts with `node:sqlite` features that Node.js 22 does not have, and the libSQL driver builds on the SQLite one.

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
