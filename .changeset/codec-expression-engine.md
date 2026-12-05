---
"@uncutsql/codec": minor
---

`@uncutsql/codec` exports the precedence-climbing expression engine that the DuckDB and MySQL grammars used to copy: `precedenceClimbing(levels)`, its member types (`ExpressionMember`, `ExpressionMembers`, `InfixShape`, …), `tokenPositions`, `infix`, `rejectedInfix` and `rejectedOperator`. It also exports the decode and encode steps every dialect codec repeated: `attempt`, `expect`, `built`, `encodeError` and `absurd`.
