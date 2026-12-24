# uncutsql GitHub action

Runs [`uncutsql ci`](../../docs/ci.md) on a pull request. It annotates the reported files, writes
the report to the job summary, and, if asked, keeps a comment and labels on the pull request.

```yaml
- uses: actions/checkout@v5
- uses: actions/setup-node@v5
  with:
    node-version: 24
- run: npm ci
- uses: cahnory/uncutsql@v0
  with:
    fail-on: error,destructive
    comment: true
    labels: true
```

Inputs, outputs and permissions are listed in the [CI guide](../../docs/ci.md#github-actions).

## Development

The action's metadata is the repository's root `action.yml` (the GitHub Marketplace lists only a
root action). It runs `src/main.ts` with the project's Node.js (22.19 or later, which strips types),
with no dependencies installed: the script uses only Node.js built-ins and `fetch`, and its imports
of `@uncutsql/cli` are type-only. Everything the platform does not need is in the CLI
([ADR 0076](../../docs/adr/0076-continuous-integration.md)). `src/github.ts` holds the pure parts,
which `tests/github.test.ts` tests. That file also checks that the root `action.yml` passes every
input, and runs `main.ts` against a SQLite project. Releases are described in
[docs/releasing.md](../../docs/releasing.md#the-github-action).
