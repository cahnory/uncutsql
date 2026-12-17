# Contributing to UncutSQL

This page is the entry point for working on UncutSQL itself. For using it, start with the
[README](README.md).

## Set up the workspace

Requires Node.js **24.11+** and pnpm **12.4.2** (pinned in `packageManager`). Published packages
may accept an older Node.js (their `engines.node`); CI checks them on the lowest one with
`node scripts/check-node-compat.ts`, which takes each package's range from its `package.json`.

CI runs `pnpm check` and the tests in separate jobs, the tests split into groups of packages
(`node scripts/test-groups.ts <group>`, which runs one group's tests). A new package needs nothing:
the `rest` group takes every package the others do not name. Move a package to a named group, or
add a group, when its tests make the `rest` job the slowest. Give a group shards (`shards` in that
script: `cli-1`, `cli-2`, …, each a job running its share of the test files) when one job is too
slow for its tests. `pnpm check` fails when the CI matrices do not list the groups.

```sh
pnpm install
pnpm verify       # pnpm check, then pnpm test
```

No build step is needed for development: workspace packages export their TypeScript sources,
which Node runs directly. `pnpm build` builds every library with tsdown (ESM, CommonJS and
declarations in each `dist/`), in dependency order.

| Command                                 | Purpose                                                        |
| --------------------------------------- | -------------------------------------------------------------- |
| `pnpm verify`                           | Everything CI runs: `pnpm check`, then `pnpm test`.            |
| `pnpm check`                            | Static checks: dead code, format, lint and types, in parallel. |
| `pnpm test`                             | Runtime tests of every package, native ones included.          |
| `pnpm check:types`                      | Workspace type checks, including compile-only inference tests. |
| `pnpm --filter @uncutsql/sqlite verify` | Type-check and test one package.                               |
| `pnpm fix`                              | Drop unused exports, then apply lint fixes and format.         |
| `pnpm cli --help`                       | Run the CLI from source, in the current directory.             |
| `pnpm demo:cli …`                       | Run the CLI from `apps/demo`, with its configuration.          |
| `pnpm build`                            | Build the publishable packages.                                |

### Native database tests

The dialects and drivers test against real engines:

- **SQLite**: Node's built-in `node:sqlite`. Nothing to set up.
- **PostgreSQL 18.7**: an embedded server from the `embedded-postgres` dev dependency.
  `UNCUTSQL_POSTGRES_URL` selects an external server, `UNCUTSQL_POSTGRES=off` skips the tests.
- **MySQL 8.4.13**: downloaded once (about 165 MB, `darwin-arm64` only).
  `UNCUTSQL_MYSQL_URL` selects an external server, `UNCUTSQL_MYSQL=off` skips the tests.

Native tests never skip on their own: a missing server fails the run with the remedy.

## Code conventions

- Use braces around control-flow bodies.
- Separate type-only imports and exports from runtime ones.
- Sort object properties and named imports and exports alphabetically, except the fields
  passed to `struct` and `taggedUnion`: they stay in grammar order, because that order is the
  parsing order.
- Only a package's entry points (the modules its `exports` lists) re-export; every other module
  is imported from where a name is declared. An entry point exports what users of the package
  call, plus every type those exports reach, so a consumer's declaration emit can name them
  (TS2742). A type re-exported from a dependency stays: a pnpm consumer cannot name it otherwise.
- Libraries return Effects; only application boundaries run them.
- Shipped code never throws: failures travel in Effect's error channel as tagged errors
  (`Data.TaggedError`), and third-party calls that may throw are wrapped in `Effect.try` or
  `Effect.tryPromise`. Lint (`workspace/no-throw`, on `libs/*/src` and `apps/*/src`) refuses
  `throw`, `Effect.die`/`orDie`, `Schema.*Sync` and `Effect.runSync` of an effect whose failure
  is not captured with `Effect.result`, `option` or `exit`. The only exceptions are a third-party
  API that understands nothing but a throw (a VS Code provider, a `Set` mutator, a node:test
  case) and an invariant on arguments our own code wrote or already validated (grammar and
  profile builders, migration IDs from the lock), where a failure can only be our bug. Each one disables the rule on its line and says why:
  `// oxlint-disable-next-line workspace/no-throw -- <reason>`.
- Lint (`workspace/infer-shadows-module`, same files) refuses an `infer X` whose name a
  declaration or import of the same module also uses: the bundled `.d.ts` would read that one.
- `pnpm check:lint` also enforces which workspace packages may depend on which
  (`scripts/check-codegen-boundaries.ts`): for example, a dialect never depends on its driver.

## Changes and releases

A pull request that changes what users of a published package see adds a changeset with `pnpm changeset`. Packages not on npm yet are `"private": true` until their milestone ships. Releases are prepared and published from GitHub Actions; see [docs/releasing.md](docs/releasing.md).

## Where the documentation lives

| Audience    | Location                                                                                                       | Content                                                           |
| ----------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Users       | `README.md` in the root and in each package                                                                    | Installation, usage, configuration, limits. Published to npm.     |
| Users       | [docs/codegen.md](docs/codegen.md)                                                                             | Code generation guide.                                            |
| Users       | [apps/demo/README.md](apps/demo/README.md)                                                                     | Hands-on walkthrough from this repository.                        |
| Maintainers | `DEVELOPMENT.md` beside each README                                                                            | Internals, contracts, test setup, package roadmap. Not published. |
| Maintainers | [DEVELOPMENT.md](DEVELOPMENT.md)                                                                               | Workspace-level internals: dialect boundaries, migration engine.  |
| Maintainers | [docs/architecture.md](docs/architecture.md)                                                                   | Codec contracts and implementation history.                       |
| Maintainers | [docs/releasing.md](docs/releasing.md)                                                                         | Changesets, the release workflows, publishing a new package.      |
| Maintainers | `docs/adr/*.md`                                                                                                | Architecture decision records.                                    |
| Maintainers | `docs/dialects-*.md`                                                                                           | Dialect research, audits and benchmarks.                          |
| Maintainers | [docs/roadmaps/workspace.md](docs/roadmaps/workspace.md), [docs/roadmaps/codegen.md](docs/roadmaps/codegen.md) | Milestones and sequencing.                                        |

Package `files` fields only include `dist` (and the CLI's `schemas`), so `DEVELOPMENT.md` never
ships to npm, while `README.md` always does.

When you change behavior, update both sides: the README describes what a user can rely on, and
`DEVELOPMENT.md` records how and why. A migration script format or a public contract change is
a breaking change and is recorded in the package's `DEVELOPMENT.md`.

### Package development notes

- [@uncutsql/cli](libs/cli/DEVELOPMENT.md)
- [@uncutsql/core](libs/core/DEVELOPMENT.md)
- [@uncutsql/codec](libs/codec/DEVELOPMENT.md)
- [@uncutsql/sqlite](libs/sqlite/DEVELOPMENT.md) and [@uncutsql/sqlite-driver](libs/sqlite-driver/DEVELOPMENT.md)
- [@uncutsql/postgresql](libs/postgresql/DEVELOPMENT.md) and [@uncutsql/postgresql-driver](libs/postgresql-driver/DEVELOPMENT.md)
- [@uncutsql/mysql](libs/mysql/DEVELOPMENT.md) and [@uncutsql/mysql-driver](libs/mysql-driver/DEVELOPMENT.md)
- [@uncutsql/typescript](libs/typescript/DEVELOPMENT.md), [@uncutsql/generator-kysely](libs/generator-kysely/DEVELOPMENT.md), [@uncutsql/generator-effect](libs/generator-effect/DEVELOPMENT.md) and [@uncutsql/generator-zod](libs/generator-zod/DEVELOPMENT.md)
- [@uncutsql/conformance](libs/conformance/README.md) (private test suite)
- [VS Code extension](apps/vscode/DEVELOPMENT.md)
