# Releasing

Releases go through [Changesets](https://github.com/changesets/changesets) and three GitHub Actions workflows. Nothing is published until you decide to release.

| Workflow                                                    | Runs                                                                                          | Does                                                                                                                                                                                                          |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [CI](../.github/workflows/ci.yml)                           | On pull requests, pushes to `main`, and the release pull request (started by Prepare release) | `pnpm check` and `pnpm build`                                                                                                                                                                                 |
| [Prepare release](../.github/workflows/prepare-release.yml) | By hand: Actions → Prepare release → Run workflow                                             | Applies the pending changesets (version bumps, changelogs), opens or updates the **Release packages** pull request with the npm steps it needs at the top, and runs CI on it; does nothing without changesets |
| [Release](../.github/workflows/release.yml)                 | When a push to `main` changes a package's `CHANGELOG.md` (a merged release PR)                | Checks, builds, publishes the new versions to npm, pushes their tags and creates their GitHub releases                                                                                                        |

## Recording a change

A pull request that changes what users of a published package see adds a changeset: `pnpm changeset`, pick the packages and the bump, and write the entry for users (what changed and what to do), not the implementation steps. Internal changes (refactors, tests, tooling, docs for maintainers) need none. A task that delivers part of a milestone can leave the changeset to the task that closes it.

| Change                                    | Bump    |
| ----------------------------------------- | ------- |
| Bug fix, no behavior users rely on breaks | `patch` |
| New capability, compatible                | `minor` |
| Breaking change                           | `major` |

**Below 1.0, a breaking change is a minor bump.** Write `major` anyway: `pnpm release:version` turns it into `minor` for every package still at `0.x` and starts its changelog entry with **Breaking:**. A package reaches 1.0 only when you set its version yourself.

## Releasing

1. Run **Prepare release** in GitHub Actions. It opens (or updates) the **Release packages** pull request with the new versions and changelogs, and starts CI on it.
2. Do the npm steps listed under **Before merging** at the top of the pull request, if any: packages to create, trusted publishers to set up, with the values to enter. Review the rest. Run Prepare release again to include changesets merged since; it rewrites the list.
3. Merge it. **Release** runs the checks, then publishes. Approve the `release` environment if it asks.

## Unreleased packages stay private

A package that is not on npm yet is `"private": true` in its `package.json`. Changesets skips it entirely: no version bump, no publication, and its changesets wait in `.changeset/` until it becomes public. This keeps a release from publishing a package whose milestone is not finished. `pnpm check:lint` fails if a public package depends on a private one (`scripts/release/check-publishable.ts`).

## Publishing a new package

A package goes public in two steps, because npm only lets CI publish a package that exists and trusts this workflow, and that trust expires if nothing is published within 2 days.

1. **When its milestone closes**, in a pull request: remove `"private": true` from its `package.json` and add its changeset. Nothing happens on npm yet.
2. **When you release**, run Prepare release. Its pull request lists, under **Before merging**, the packages to create and the trusted publishers to set up, with a link to each package's settings and the values to enter: GitHub Actions, owner `cahnory`, repository `uncutsql`, workflow `release.yml`, environment `release`, and **npm publish** allowed (new settings only allow staged publishing by default). Do them at most 2 days before merging. Create the packages with `pnpm release:placeholders`, from your machine while logged in to npm: npm cannot create an empty package, even in an organization, so the script publishes `0.0.0-placeholder.0` of each public package missing from npm, under the `placeholder` dist-tag, with only a README pointing to the real release. npm asks for two-factor authentication in the browser; tick “skip for 5 minutes” to avoid one prompt per package. npm points `latest` at the placeholder until the release publishes the first real version.
3. Merge the release pull request.

The list comes from `pnpm release:checklist`: a package in the release is to create if it is not on npm, and to set up if none of its versions has provenance (none was published from CI).

Release checks every package before publishing any: it asks npm for a publish token with this workflow's identity. If a package does not exist on npm yet, or its trusted publisher is missing or expired, the release stops with nothing published and names the package; set it up and rerun the workflow. The check cannot see whether npm publish is allowed, so a trusted publisher left at staged publishing only still fails during the publication.

## One-time setup

On GitHub (repository Settings):

- **Actions → General → Workflow permissions**: check **Allow GitHub Actions to create and approve pull requests**. Prepare release opens the release pull request with the workflow token.
- **Environments**: create `release`. Under **Deployment branches and tags**, allow only `main`; add yourself under **Required reviewers** to approve each publication. The npm trusted publishers name this environment, so only Release jobs approved there can publish.
- **Rules → Rulesets** (optional): to keep `main` green, require the **Check and build** status check on `main`. The release pull request gets it too, since Prepare release starts CI on it. Leave pull requests optional if you also push to `main` directly.

On npm: nothing in advance. The first release lists the trusted publishers to set up for the packages already on npm (`@uncutsql/cli`, `@uncutsql/codec`, `@uncutsql/core`, `@uncutsql/sqlite`, `@uncutsql/sqlite-driver`, `uncutsql`), at the top of its pull request.

`uncutsql` (`libs/uncutsql`) only reserves the unscoped name: its command runs `@uncutsql/cli` when installed, and otherwise says what to install. `@uncutsql/demo` and `uncutsql-vscode` are private: the demo is not meant for npm, and the extension ships through the VS Code Marketplace.

## If a release fails

Fix the cause on `main`, then rerun the Release workflow. Versions already on npm are skipped, so a rerun publishes only what is missing.

## Troubleshooting

- **Release waits and there is no Review deployments button.** The `release` environment has **Prevent self-review** checked, and you started the run by merging the release pull request. In Settings → Environments → `release`, uncheck **Prevent self-review** (or add another reviewer), save, then open the waiting run: the button appears and the run can be approved without restarting it.
