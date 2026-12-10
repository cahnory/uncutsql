# @uncutsql/codec — development notes

> Maintainer notes: implementation details, contracts, tests and roadmap.
> For installation and usage, see the [README](README.md).

Bidirectional codecs with Effect errors, services, source maps and observability.

See the [workspace README](../../DEVELOPMENT.md) for API examples and supported syntax.

```sh
pnpm --filter @uncutsql/codec check
pnpm --filter @uncutsql/codec build
```

`memoizeByPrecedence(build)` returns a function that builds one codec per
precedence and then reuses it, for precedence-climbing grammars. Each call creates
its own memo: create it inside the factory that assembles the grammar, never at
module level, so every assembly owns its codecs.

`precedenceClimbing(levels)` (`src/expression.ts`) is the expression engine that DuckDB and MySQL
bind to their precedence tables: a member record keyed by node tag, primary forms tried in key
order (each kept out of positions tighter than its `admitted` level), and infix continuations
whose `left`/`level`/`result` shape turns a misgrouped operand into a committed error asking
for parentheses. Levels count up from 0 (primary) to `levels.loosest`. The module also holds the
member types, `tokenPositions`, `infix`, `rejectedInfix` and `rejectedOperator`.
PostgreSQL keeps its own engine: its levels run the other way, it has a restricted `b_expr` mode,
and it refuses non-associative chains instead of using `left` limits. SQLite keeps its own too.
All three find the next operator with `firstContinuation`, which remembers which continuation
applied first at the last position (or that none did): a level that returns because the operator
is too loose for it hands the same position to the enclosing level, which then resumes from that
answer instead of trying every continuation again. A continuation's `match` must therefore depend
only on the source and the position after the left operand; the left node may only go into the
node its step builds.

`src/steps.ts` holds the decode and encode steps every dialect codec uses: `attempt` (an
uncommitted failure gives `undefined`), `expect` (a failure is committed), `built` (a read with
one source node), `encodeError` and `absurd`. It also holds `TriviaStep` and `fromTriviaStep`: a
dialect writes its trivia once as a plain step, which its `lexeme` calls directly (it runs before
every token attempt) and its trivia codec is built from.

## Refusals

`Codec.refuse` is optional: the error `decode` certainly fails with at a position, found without
decoding, or `undefined` when the codec may succeed or cannot tell. It exists because most decode
calls are token attempts that fail, each through several wrapper layers. The contract is strict:
when `refuse` returns an error, `decode` at the same cursor must fail with an equal error (same
offset, expected forms and commitment).

- Leaves write one check and get both halves from `guarded(refuse, codec)`: `literal`,
  `exactToken`, `keywordToken` (`src/tokens.ts`) and the dialects' first-token checks. A leaf
  whose whole decode is a synchronous scan uses `scanned(scan, encode)` instead: the scan's error
  is both its failure and its refusal.
- Combinators that keep a member's first failure unchanged forward its refusal: `transform`,
  `transformEffect`, `located`, `tuple` (its first element), `lazy`, `lexemeOf` (after its own
  trivia and unsupported-start checks) and `commit` (marking it committed). `alternatives` and
  `taggedUnion` refuse only when every member does.
- `alternatives`, `optional`, `repeat` and `attempt` call `decodeOrRefuse`: a refused member is not
  decoded, but its error is merged as if it had been, so messages do not change.

A codec without `refuse` is always decoded. `tests/refusals.test.ts` checks that skipping
refused members decodes and fails exactly like trying them.

Expression primaries refuse too. An expression member may carry `refuse`, and `firstPrimary`, which
the three engines share, tries the primary forms in order with the same skipping. A form whose
decode starts by decoding a codec at the same cursor, failing with its error unchanged, takes that
codec's refusal with `...refusalOf(codec)`. Forms that turn a failure into their own message
(PostgreSQL's `firstOf` forms, `TypedLiteral`, `SpecialSyntax`) write a refusal that mirrors it.
`refusalConformance` in `@uncutsql/conformance` checks every SQLite and PostgreSQL primary form:
each one refuses, and where it refuses its decoder fails with the same offset, message and
commitment.

`ParseError` builds `expected` on first read: a merge at one offset keeps its two errors, and
nearly every merged error is discarded unread.

## Roadmap

No codec changes are currently scheduled for the view or trigger milestones.

See the [workspace roadmap](../../docs/roadmaps/workspace.md) for cross-project sequencing.
