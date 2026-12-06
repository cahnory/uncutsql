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
and it refuses non-associative chains instead of using `left` limits.

`src/steps.ts` holds the decode and encode steps every dialect codec uses: `attempt` (an
uncommitted failure gives `undefined`), `expect` (a failure is committed), `built` (a read with
one source node), `encodeError` and `absurd`.

## Roadmap

No codec changes are currently scheduled for the view or trigger milestones.

See the [workspace roadmap](../../docs/roadmaps/workspace.md) for cross-project sequencing.
