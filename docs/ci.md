# Continuous integration

`uncutsql ci` answers a reviewer's questions about a branch in a single report: is each schema
change in a migration, does the chain verify, is the generated code current, does the branch need
a rebase, and does a migration destroy data. GitHub, GitLab and git hooks all run this same
command. The design is in [ADR 0076](adr/0076-continuous-integration.md).

## The command

```sh
uncutsql ci                                  # check, verify, drift
uncutsql ci --base origin/main --checks check,verify,drift,codegen,rebase
uncutsql ci --base origin/main --format markdown --output report.json
```

| Check     | Fails when                                                                                        |
| --------- | ------------------------------------------------------------------------------------------------- |
| `check`   | The schema has statements that are not supported yet, opaque, or unmatched transaction statements |
| `verify`  | A draft is committed, or the chain, the lock or the replayed schema is wrong                      |
| `drift`   | The schema has changes that no migration holds: run `uncutsql generate`                           |
| `codegen` | A generated file is missing or out of date: run `uncutsql codegen`                                |
| `rebase`  | The base has migrations the branch lacks: run `uncutsql rebase`                                   |

`--checks` defaults to `check,verify,drift`. A check with nothing to check (no schema, no
generator, no `--base`) is skipped, and the report gives the reason.

### Migrations added by the branch

With `--base <revision>`, the report lists the migrations the branch adds over that revision and
their risks. Each migration is classified with the decisions it was generated with, so a column
you renamed is not reported as dropped.

| Risk                     | Level                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| table or column removed  | `destructive`; `guarded` when answered `drop_if_empty`; not listed when answered `migrate` |
| type change may lose     | `destructive` when answered `accept_loss`; `guarded` when answered `guard`                 |
| type change may fail     | `guarded` when answered `accept_failure`; `destructive` with a fallback value              |
| data carried (`migrate`) | notice                                                                                     |
| data statement           | notice: an `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE` you wrote in a draft                 |

`guarded` means the migration refuses to run on data it would lose. Statements the generator
writes itself, such as a SQLite table rebuild, are not reported.

### Situations and `--fail-on`

The report names what the branch does:

| Situation        | When                                             |
| ---------------- | ------------------------------------------------ |
| `schema-change`  | The branch adds migrations                       |
| `destructive`    | A migration has a `destructive` risk             |
| `data-migration` | A migration has a data statement or carries data |
| `codegen-stale`  | The `codegen` check failed                       |
| `needs-rebase`   | The `rebase` check failed                        |

`--fail-on` takes a comma-separated list of `error`, `warning` and situations, or `none`. The
command exits with 1 when any of them holds, and still prints the report. The default is `error`.
For example, `--fail-on error,destructive` also blocks migrations that may lose data. A usage
error exits with 2.

### Formats

- `--format text` (default): for a terminal or a git hook.
- `--format markdown`: for a pull request comment, a merge request note or a job summary. It
  starts with the `<!-- uncutsql-ci -->` marker, so an integration can find and update its
  previous comment.
- `--format json`: for programs. `--output <file>` also writes the JSON next to another format,
  so a single run gives both.

The JSON report has `version: 1`, `status`, `checks` (each with `name`, `status`, `messages`
located by `file` and `line` when known), `situations`, and with `--base`, `base` and
`migrations`. Its TypeScript types (`CiReport` and the types it uses) are exported by
`@uncutsql/cli`.

## GitHub Actions

```yaml
on: pull_request

permissions:
  contents: read
  pull-requests: write # only for comment and labels

jobs:
  uncutsql:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with:
          node-version: 24
      - run: npm ci
      - uses: cahnory/uncutsql@v0
        with:
          checks: check,verify,drift,codegen,rebase
          fail-on: error,destructive
          comment: true
          labels: |
            destructive: needs-dba-review
            data-migration: needs-dba-review
            needs-rebase: needs-rebase
```

Pin `@v0` (it moves to each 0.x release), a version such as `@v0.1.0`, or a commit SHA. The
action runs the project's own CLI (`npx --no-install uncutsql`; change it with `command`), so
install the dependencies first. It compares the branch with the pull request's base, and fetches
the base when the checkout is shallow.

| Input               | Default                     | What it does                                                          |
| ------------------- | --------------------------- | --------------------------------------------------------------------- |
| `working-directory` | `.`                         | Directory holding `uncutsql.config.json`                              |
| `command`           | `npx --no-install uncutsql` | How to run the CLI                                                    |
| `checks`            | `check,verify,drift`        | Checks to run                                                         |
| `base`              | the pull request's base     | Revision to compare with                                              |
| `fail-on`           | `error`                     | When the step fails                                                   |
| `annotations`       | `true`                      | Annotate the reported files                                           |
| `summary`           | `true`                      | Write the report to the job summary                                   |
| `comment`           | `false`                     | Keep one comment with the report on the pull request                  |
| `labels`            | (none)                      | `true` for `uncutsql:<situation>`, or one `situation: label` per line |
| `github-token`      | `github.token`              | Token for the comment and the labels                                  |

Outputs: `report` (the JSON report), `situations` (comma-separated) and `status` (`pass` or
`fail`). Use them in later steps for anything the action does not do:

```yaml
- id: uncutsql
  uses: cahnory/uncutsql@v0
  with:
    fail-on: none
- if: contains(steps.uncutsql.outputs.situations, 'destructive')
  run: echo "Ask the database team" # notify, request a reviewer…
```

The action only touches the labels named in `labels`. It removes one when its situation no longer
holds, and leaves every other label alone. Several situations may share a label, and an empty name
leaves a situation out (`codegen-stale:`). On a pull request from a fork the token is read-only:
the comment and the labels are skipped with a warning, and the checks still decide the result.

## GitLab CI

```yaml
uncutsql:
  image: node:24
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    - npm ci
    - git fetch --depth=1 origin "$CI_MERGE_REQUEST_DIFF_BASE_SHA"
    - npx uncutsql ci --base "$CI_MERGE_REQUEST_DIFF_BASE_SHA" --format markdown --output uncutsql-report.json
  artifacts:
    when: always
    paths: [uncutsql-report.json]
```

A GitLab integration (merge request note, labels, Code Quality report) is planned on the same
report.

## Git hooks

A `pre-push` hook catches a missing migration before CI does:

```sh
#!/bin/sh
# .git/hooks/pre-push, or your hook manager's equivalent
npx --no-install uncutsql ci --base origin/main --checks check,drift
```

Keep hooks fast: `codegen` and the classification of migrations take longer than `check` and
`drift`.
