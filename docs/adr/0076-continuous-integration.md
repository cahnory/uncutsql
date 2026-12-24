# ADR 0076 — Continuous integration: `uncutsql ci` and the GitHub action

**Accepted (2026-12-24).** The roadmap is [`docs/roadmaps/ci-integration.md`](../roadmaps/ci-integration.md).
Paths are relative to the repository root.

## Context

- **What a reviewer needs to know.** A pull request that touches the schema raises the same
  questions every time: does each schema change have a migration, does the chain still verify, is
  the generated code current, does the branch have to be rebased onto newer migrations, and does a
  migration destroy data? Answering them today means running `check`, `verify`, `diff`,
  `codegen --check` and `rebase` and reading their output.
- **Where the answers are needed.** GitHub pull requests first. GitLab merge requests and git hooks
  (`pre-push`) later. Each platform has its own way to show results: annotations, comments, notes,
  labels, job summaries, Code Quality reports.
- **What the CLI already knows.** `verify` checks the chain, the lock and the replayed schema.
  `compareGeneratedSchema` gives the diff between the schema files and the lock. `publishCodegen`
  has a check mode. `rebase` finds the longest common prefix of two chains. Each up file records
  the decisions it was generated with: the `before` and `after` schemas, renames, drops,
  type-change answers and their classification ([ADR 0042](0042-type-change-guards.md),
  [ADR 0047](0047-migrate-answer-and-expand-fill-contract.md)).

## Decision 1 — The logic lives in the CLI; platforms only adapt a report

`uncutsql ci` runs the selected checks and prints a single report. Platform integrations call it
once and only do what is specific to their platform. A GitHub action, a GitLab job and a git hook
therefore share every check, every message, the classification and the markdown rendering. A new
platform needs only an adapter, and the checks are tested once, in `libs/cli/tests/ci.test.ts`,
without any platform.

```
uncutsql ci [migrations]
  --checks check,verify,drift,codegen,rebase   (default check,verify,drift)
  --base <git revision>
  --fail-on error,warning,<situation>…|none    (default error)
  --format text|json|markdown                   (default text)
  --output <file>                               (the JSON report, in addition to stdout)
```

- `--format text` is for a terminal or a git hook, `markdown` is for a comment, a note or a
  summary, and `json` is for programs. `--output` writes the JSON next to another format, so an
  adapter gets both the markdown and the data from one run.
- The exit status is 0 when no `--fail-on` condition holds, and 1 when one does: the report is
  still printed. A usage error exits with 2 and prints no report. The threshold lives in the CLI,
  not in the adapters, so it means the same thing everywhere.

## Decision 2 — The checks

| Check     | Fails when                                                                                                            | Reuses                         |
| --------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `check`   | The schema has statements that are not modelled yet, opaque, or unmatched transaction statements                      | `checkSchema` (`check`)        |
| `verify`  | A draft is committed, or the chain, the lock or the replayed schema is wrong. A replay that stops early is a warning. | `verifyGenerated` (`verify`)   |
| `drift`   | The schema files have changes that no migration holds                                                                 | `compareGeneratedSchema`       |
| `codegen` | A generated file is missing or changed                                                                                | `publishCodegen` in check mode |
| `rebase`  | `--base` holds migrations after the common prefix that the branch does not have                                       | the prefix of `rebase`         |

A check with nothing to check is `skip` with a reason (no schema configured, no generator, no
`--base`). The checks that read files report messages located by file, and by line when the CLI's
message names one, so adapters can annotate them.

## Decision 3 — Migrations added over `--base`, classified as the generator saw them

With `--base`, the CLI reads the migrations directory as the base revision holds it
(`git archive`, bytes as committed, into a temporary directory), finds the common prefix of the
two chains, and lists the branch's migrations after it. Each one is classified:

1. **Against the schemas it recorded.** An up file's decisions line holds the `before` and
   `after` schemas the generator resolved its answers against. A replay reaches them structurally
   but not byte for byte, and `resolveMigrationDecisions` treats any difference as stale. So the
   diff is resolved against the recorded schemas when they are present. A rename is therefore a
   rename and not a removal followed by an addition. A migration without a decisions line (written
   by hand, or with no question to answer) uses the replayed schemas before and after it, and the
   raw diff.
2. **Risks** come from the resolved diff:

   | Kind                   | Level                                                                    |
   | ---------------------- | ------------------------------------------------------------------------ |
   | `table-removed`        | `destructive`; `guarded` with `drop_if_empty`; omitted if `migrate`      |
   | `column-removed`       | same as `table-removed`                                                  |
   | `type-change-may-lose` | `destructive` with `accept_loss`; `guarded` with `guard`                 |
   | `type-change-may-fail` | `guarded` with `accept_failure`; `destructive` with a fallback           |
   | `migrated`             | `notice`: the author carries the data (ADR 0047)                         |
   | `data-statement`       | `notice`: an `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE` the author wrote |

   A fallback replaces the values that do not convert, so it loses them: `destructive`.
   `guarded` means the migration refuses to run on data it would lose.

3. **The author's data statements only.** The generator writes data statements of its own (a
   SQLite table rebuild, guards). The CLI renders the migration again from its decisions, replays
   it, and removes those statements, compared by their encoding and once each. What remains was
   written by the author, through a draft.

Enum label removals and other non-table objects are listed as changes but not classified yet.

## Decision 4 — Situations: named facts for labels and thresholds

The report names what a pull request does: `schema-change` (it adds migrations), `destructive` (a
`destructive` risk), `data-migration` (an authored data statement or a `migrate` answer),
`codegen-stale` (the `codegen` check failed) and `needs-rebase` (the `rebase` check failed).
Situations are the only vocabulary adapters map to labels, and `--fail-on` accepts them next to
`error` and `warning`. The list is short on purpose and grows only when a need comes up. There are
no free-form rules ("label X when table `users` changes"): those read the JSON report in a step of
their own.

## Decision 5 — The GitHub action

The composite action's metadata is the repository's root `action.yml`, so workflows use
`cahnory/uncutsql@v0`. Its script lives in `apps/github-action` (a private workspace package) and
has no dependencies: the project's Node.js (≥ 22.18, which strips types) runs it. It runs
`uncutsql ci --format markdown --output <report.json>` once, through the project's own CLI
(`npx --no-install uncutsql` by default, so the project's dialect plugins resolve), then:

- **Base**: the `base` input, or the pull request's base SHA, fetched with `--depth=1` when a
  shallow checkout lacks it.
- **Annotations** (on by default): one workflow command per message, with the file relative to the
  repository root.
- **Job summary** (on by default): the markdown. It needs no permission and adds no noise to the
  pull request.
- **Comment** (opt-in): a single comment, found again by the `<!-- uncutsql-ci -->` marker the
  markdown starts with, and updated in place.
- **Labels** (opt-in): `labels: true` uses `uncutsql:<situation>`. A mapping (`situation: label`
  per line) uses the team's own names, and an empty label leaves a situation out. Several
  situations may share a label. The action removes only the labels of its mapping, and only when
  their situation is gone. GitHub creates a missing label when it is added.
- **Outputs**: `report` (JSON), `situations`, `status`.

The step's result is the CLI's exit status. A GitHub API failure (a fork's read-only token, a
missing `pull-requests: write`) is a warning: the checks decide the result, not the comment.

A deployment action (`apply`) will be a separate action, in a subdirectory: it needs database
credentials, an environment with approval and a different trigger, so it must not be one flag away
from a pull request job.

## Decision 7 — Distribution: from the root of this repository, on the Marketplace

GitHub's Marketplace requirements (checked on 2026-12-24 in
[Publishing actions in GitHub Marketplace](https://docs.github.com/en/actions/sharing-automations/creating-actions/publishing-actions-in-github-marketplace))
ask for a public repository with "a single action metadata file (`action.yml` or `action.yaml`)
at the root". Other files are allowed, and actions in subfolders "will not be automatically listed
in the marketplace". A dedicated repository is therefore not needed: the root `action.yml` is the
action's metadata. GitHub recommends one repository per action for packaging, but does not require
it.

- **Versions** come from changesets, like the other packages (`@uncutsql/github-action`, which
  stays private). Release tags a new version `v<version>`, moves `v<major>` to it, and creates the
  GitHub release (`scripts/release/github-action.ts`). These tags do not collide with the
  packages' `<name>@<version>` tags. The action is 0.x like the packages, so workflows pin `@v0`,
  or a version or SHA.
- **Marketplace listing** is done by hand: tick **Publish this Action to the GitHub Marketplace**
  on the release. The first listing also asks the owner to accept the Marketplace Developer
  Agreement. Release pull requests remind the owner of this step.

## Decision 6 — Git hooks and GitLab use the same command

- A git hook runs `uncutsql ci --base origin/main --checks check,drift` (fast: no codegen) and
  reads the text format.
- A GitLab job runs `uncutsql ci --base "$CI_MERGE_REQUEST_DIFF_BASE_SHA" --format markdown
  --output report.json`. A GitLab adapter (merge request note, labels, Code Quality report from
  the JSON) is planned and needs no CLI change.

## Open questions

1. **SARIF** for code scanning, in addition to annotations: not needed while annotations cover
   the checks' messages.
