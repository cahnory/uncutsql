# Continuous integration roadmap

## Goal and scope

Pull requests that touch the schema should answer the reviewer's questions on their own: is each
schema change in a migration, does the chain verify, is the generated code current, does the
branch need a rebase, does a migration destroy data. [ADR 0076](../adr/0076-continuous-integration.md)
puts the logic in one CLI command, `uncutsql ci`, and keeps platform integrations thin: the GitHub
action first, then git hooks and GitLab on the same report.

## Architectural invariants

1. **One command, one report.** Checks, classification, thresholds and the markdown live in the
   CLI. An adapter runs `uncutsql ci` once and only does what its platform needs.
2. **Classify as the generator saw it.** Migrations are classified with the decisions they
   recorded, against the schemas they recorded. A rename is never reported as a drop.
3. **Opt-in noise.** Without configuration, the action writes no comment and no label.
4. **The checks decide.** A platform API failure is a warning, never the job's result.
5. **No deployment in the pull request action.** `apply` belongs to a separate action.

## Milestones

| ID     | Owner         | Depends on | Deliverable                                              | Relative effort | Status  |
| ------ | ------------- | ---------- | -------------------------------------------------------- | --------------- | ------- |
| CII-01 | Docs          | —          | ADR 0076 accepted                                        | Low             | ✅ Done |
| CII-02 | cli           | CII-01     | `uncutsql ci`: checks, report, formats, `--fail-on`      | Medium          | ✅ Done |
| CII-03 | cli           | CII-02     | `--base`: migrations added, risks, situations, rebase    | Medium          | ✅ Done |
| CII-04 | github-action | CII-03     | Composite action: annotations, summary, comment, labels  | Medium          | ✅ Done |
| CII-05 | Docs          | CII-04     | CI guide (GitHub, GitLab, git hooks), changeset          | Low             | ✅ Done |
| CII-06 | release       | CII-04     | Root `action.yml`, `v<version>`/`v<major>` tags, release | Low             | ✅ Done |

## Later

- GitLab adapter: merge request note found by the marker, labels from the same mapping, a Code
  Quality report from the JSON.
- Classify enum label removals and other non-table objects.
- A deployment action (`apply`) behind a GitHub environment.
- SARIF output, if code scanning becomes useful next to annotations.
