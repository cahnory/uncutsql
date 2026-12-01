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

## Roadmap

No codec changes are currently scheduled for the view or trigger milestones.

See the [workspace roadmap](../../docs/roadmaps/workspace.md) for cross-project sequencing.
