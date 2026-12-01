# Releasing

Releases go through [Changesets](https://github.com/changesets/changesets) and three GitHub Actions workflows. Nothing is published until you decide to release.

| Workflow                                                    | Runs                                                                           | Does                                                                                                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [CI](../.github/workflows/ci.yml)                           | On pull requests and pushes to `main`                                          | `pnpm check` and `pnpm build`                                                                                                                          |
| [Prepare release](../.github/workflows/prepare-release.yml) | By hand: Actions → Prepare release → Run workflow                              | Applies the pending changesets (version bumps, changelogs) and opens or updates the **Release packages** pull request; does nothing without changesets |
| [Release](../.github/workflows/release.yml)                 | When a push to `main` changes a package's `CHANGELOG.md` (a merged release PR) | Checks, builds, publishes the new versions to npm, pushes their tags and creates their GitHub releases                                                 |

## Recording a change

A pull request that changes what users of a published package see adds a changeset: `pnpm changeset`, pick the packages and the bump, and write the entry for users (what changed and what to do), not the implementation steps. Internal changes (refactors, tests, tooling, docs for maintainers) need none. A task that delivers part of a milestone can leave the changeset to the task that closes it.

| Change                                    | Bump    |
| ----------------------------------------- | ------- |
| Bug fix, no behavior users rely on breaks | `patch` |
| New capability, compatible                | `minor` |
| Breaking change                           | `major` |

**Below 1.0, a breaking change is a minor bump.** Write `major` anyway: `pnpm release:version` turns it into `minor` for every package still at `0.x` and starts its changelog entry with **Breaking:**. A package reaches 1.0 only when you set its version yourself.

## Releasing

1. Run **Prepare release** in GitHub Actions. It opens (or updates) the **Release packages** pull request with the new versions and changelogs.
2. Review it. Run Prepare release again to include changesets merged since.
3. Merge it. **Release** runs the checks, then publishes. Approve the `release` environment if it asks.

The release pull request is opened by GitHub Actions, so CI does not run on it (GitHub does not start workflows from its own token); Release runs the full check before publishing instead.

## Unreleased packages stay private

A package that is not on npm yet is `"private": true` in its `package.json`. Changesets skips it entirely: no version bump, no publication, and its changesets wait in `.changeset/` until it becomes public. This keeps a release from publishing a package whose milestone is not finished. `pnpm check:lint` fails if a public package depends on a private one (`scripts/release/check-publishable.ts`).

## Publishing a new package

A package goes public in two steps, because npm only lets CI publish a package that exists and trusts this workflow, and that trust expires if nothing is published within 2 days.

1. **When its milestone closes**, in a pull request: remove `"private": true` from its `package.json` and add its changeset. Nothing happens on npm yet.
2. **Right before the release** (at most 2 days ahead), on npmjs.com:
   - in the `uncutsql` organization, create the package, empty;
   - in the package's Settings → Trusted publishing, add GitHub Actions with owner `cahnory`, repository `uncutsql`, workflow `release.yml` and environment `release`, and allow **npm publish** (new settings only allow staged publishing by default).
3. Run Prepare release, review and merge the release pull request.

Release checks every package before publishing any: it asks npm for a publish token with this workflow's identity. If a package does not exist on npm yet, or its trusted publisher is missing or expired, the release stops with nothing published and names the package; set it up and rerun the workflow. The check cannot see whether npm publish is allowed, so a trusted publisher left at staged publishing only still fails during the publication.

## One-time GitHub setup

- Settings → Actions → General: allow GitHub Actions to create and approve pull requests (Prepare release needs it).
- Settings → Environments: create `release`; add yourself as required reviewer to approve each publication.
- Before the first release from CI, set up the trusted publisher of each package already on npm, as in step 2 above (within 2 days of that release): `@uncutsql/cli`, `@uncutsql/codec`, `@uncutsql/core`, `@uncutsql/sqlite`, `@uncutsql/sqlite-driver` and `uncutsql`.

`uncutsql` (`libs/uncutsql`) only reserves the unscoped name: its command runs `@uncutsql/cli` when installed, and otherwise says what to install. `@uncutsql/demo` and `uncutsql-vscode` are private: the demo is not meant for npm, and the extension ships through the VS Code Marketplace.

## If a release fails

Fix the cause on `main`, then rerun the Release workflow. Versions already on npm are skipped, so a rerun publishes only what is missing.
