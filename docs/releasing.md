# Releasing

Releases go through [Changesets](https://github.com/changesets/changesets) and three GitHub Actions workflows. Nothing is published until you decide to release.

| Workflow                                                    | Runs                                                                                          | Does                                                                                                                                                                                                          |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [CI](../.github/workflows/ci.yml)                           | On pull requests, pushes to `main`, and the release pull request (started by Prepare release) | `pnpm verify` and `pnpm build`                                                                                                                                                                                |
| [Prepare release](../.github/workflows/prepare-release.yml) | By hand: Actions → Prepare release → Run workflow                                             | Applies the pending changesets (version bumps, changelogs), opens or updates the **Release packages** pull request with the npm steps it needs at the top, and runs CI on it; does nothing without changesets |
| [Release](../.github/workflows/release.yml)                 | When a push to `main` changes a package's `CHANGELOG.md` (a merged release PR)                | Checks, builds, publishes the new versions to npm and the extension's to its registries, pushes their tags and creates their GitHub releases                                                                  |

### Checks are not repeated

CI and Release skip a check when an earlier run already passed it on the same sources in the same environment. CI checks `pnpm verify` (`pnpm check`, then `pnpm test`) in parts, one job each: `pnpm check`, and the tests of each group of packages (`node scripts/test-groups.ts <group>`). Release checks `pnpm verify` at once, and skips it when CI passed every part. This is the usual case when a pull request is merged into an unchanged `main`, and for a merged release pull request. The sources are identified by the commit's tree hash, so a merge commit that leaves the files unchanged matches. The environment covers the check command, the runner image, Node, pnpm, the system libraries of the native tests and the `UNCUTSQL_*` variables. Each passing check leaves a small artifact named `check-<tree>-<environment>` that later runs look up. It expires after 30 days, and only runs of this repository count, not pull requests from forks. The build and the publication always run.

To check anyway, re-run the job: a re-run never skips. CI started by hand (Actions → CI → Run workflow) also has a **force-check** option. The logic is in [.github/actions/earlier-check](../.github/actions/earlier-check/action.yml), and the run's summary says why the check ran or which run it reused.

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
3. Merge it. **Release** runs the checks, then publishes. Approve the `release` environment if it asks. The `changeset-release/main` branch can be deleted as soon as the pull request is merged: Release publishes from `main`, and the next Prepare release recreates the branch.

## Unreleased packages stay private

A package that is not on npm yet is `"private": true` in its `package.json`. Changesets never publishes it, so a release cannot publish a package whose milestone is not finished. Changesets still versions private packages (for [the VS Code extension](#the-vs-code-extension)): a changeset naming a private package is applied at the next release, bumping its version and writing its changelog. Write it in the pull request that makes the package public. `@uncutsql/conformance` and `@uncutsql/demo` are never versioned (`ignore` in `.changeset/config.json`). `pnpm check:lint` fails if a public package depends on a private one, or if a published package lacks its license (`scripts/release/check-publishable.ts`).

## Publishing a new package

A package goes public in two steps, because npm only lets CI publish a package that exists and trusts this workflow, and that trust expires if nothing is published within 2 days.

1. **When its milestone closes**, in a pull request: remove `"private": true` from its `package.json`, make sure it has `"license": "MIT"` and a copy of the root `LICENSE` next to it (npm only packs the package's own), and add its changeset. Nothing happens on npm yet. Don't add a `CHANGELOG.md`: changesets writes it when the release pull request versions the package. Release starts on any push to `main` that changes a `CHANGELOG.md`, so a hand-made one would start it, and `pnpm check:lint` refuses a `CHANGELOG.md` at version `0.0.0`. If a release starts anyway, it refuses to publish a package still at `0.0.0`.
2. **When you release**, run Prepare release. Its pull request lists, under **Before merging**, the packages to create and the trusted publishers to set up, with a link to each package's settings and the values to enter: GitHub Actions, owner `cahnory`, repository `uncutsql`, workflow `release.yml`, environment `release`, and **npm publish** allowed (new settings only allow staged publishing by default). Do them at most 2 days before merging. Create the packages with `pnpm release:placeholders`, from your machine while logged in to npm: npm cannot create an empty package, even in an organization, so the script publishes `0.0.0-placeholder.0` of each public package missing from npm, under the `placeholder` dist-tag, with only a README pointing to the real release. npm asks for two-factor authentication in the browser; tick “skip for 5 minutes” to avoid one prompt per package. npm points `latest` at the placeholder until the release publishes the first real version.
3. Merge the release pull request.

The list comes from `pnpm release:checklist`: a package in the release is to create if it is not on npm, and to set up if none of its versions has provenance (none was published from CI).

Release checks every package before publishing any: it asks npm for a publish token with this workflow's identity. If a package does not exist on npm yet, or its trusted publisher is missing or expired, the release stops with nothing published and names the package; set it up and rerun the workflow. The check cannot see whether npm publish is allowed, so a trusted publisher left at staged publishing only still fails during the publication.

## One-time setup

On GitHub (repository Settings):

- **Actions → General → Workflow permissions**: check **Allow GitHub Actions to create and approve pull requests**. Prepare release opens the release pull request with the workflow token.
- **Environments**: create `release`. Under **Deployment branches and tags**, allow only `main`; add yourself under **Required reviewers** to approve each publication. The npm trusted publishers name this environment, so only Release jobs approved there can publish.
- **Rules → Rulesets** (optional): to keep `main` green, require the **Check and build** and **Test (…)** status checks on `main` (one Test check per group of [scripts/test-groups.ts](../scripts/test-groups.ts)). The release pull request gets it too, since Prepare release starts CI on it. Leave pull requests optional if you also push to `main` directly.

On npm: nothing in advance. The first release lists the trusted publishers to set up for the packages already on npm (`@uncutsql/cli`, `@uncutsql/codec`, `@uncutsql/core`, `@uncutsql/sqlite`, `@uncutsql/sqlite-driver`, `uncutsql`), at the top of its pull request.

`uncutsql` (`libs/uncutsql`) only reserves the unscoped name: its command runs `@uncutsql/cli` when installed, and otherwise says what to install. `@uncutsql/demo` and `uncutsql-vscode` are private: the demo is not meant for npm, and the extension ships through the VS Code Marketplace and Open VSX ([below](#the-vs-code-extension)).

## The VS Code extension

`uncutsql-vscode` (`apps/vscode`) is released with the npm packages but published to the [VS Code Marketplace](https://marketplace.visualstudio.com/) and [Open VSX](https://open-vsx.org/) (used by VS Code forks such as VSCodium and Cursor), as `uncutsql.uncutsql-vscode`. It stays `"private": true` so that it never goes to npm.

- **Versions**: add a changeset for `uncutsql-vscode` whenever users of the extension see a change, including a change in a package it bundles (`@uncutsql/cli`, `@uncutsql/core`, `@uncutsql/sqlite`): those are dev dependencies, so their changesets do not bump the extension.
- **Release**: when the extension's version is missing from a registry, Release packages it once (`vsce package`, with README links pointing at the version's tag), publishes that `.vsix` to each registry that lacks it, then pushes the tag `uncutsql-vscode@<version>` and creates its GitHub release with the `.vsix` attached. Before publishing anything, it checks that both registries accept this workflow, along with npm.
- **The release pull request** says when the extension is in the release, and lists the setup below the first time.

One-time setup, before the first release that includes the extension:

- **VS Code Marketplace**, with trusted publishing (no secret): at [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage), sign in with a Microsoft account and create the publisher `uncutsql` (the `publisher` of `apps/vscode/package.json`). On the publisher's **Trusted Publishing** page, create a policy: repository owner `cahnory`, repository `uncutsql`, workflow `release.yml`, environment `release`. The workflow then publishes with `vsce publish --oidc`.
- **Open VSX**, with a token: sign in at [open-vsx.org](https://open-vsx.org/) with GitHub, link an Eclipse account and accept the publisher agreement in your profile settings, and create an access token in **Settings → Access Tokens**. Create the namespace once with `pnpm exec ovsx create-namespace uncutsql -p <token>`, then store the token as the secret `OVSX_PAT` of the `release` environment (Settings → Environments → `release` → Environment secrets).

## The GitHub action

The action (`apps/github-action`, metadata in the root `action.yml`, [ADR 0076](adr/0076-continuous-integration.md#decision-7--distribution-from-the-root-of-this-repository-on-the-marketplace)) is versioned by changesets as `@uncutsql/github-action` and stays `"private": true`, so it never goes to npm.

- **Versions**: add a changeset for `@uncutsql/github-action` when users of the action see a change. A change in `uncutsql ci` alone reaches them through their own CLI version, not through the action.
- **Release**: when the tag `v<version>` is not on origin, Release tags the version, moves `v<major>` to it (forced push of that tag), and creates the GitHub release `v<version>` with the changelog entries.
- **Marketplace**: after Release, edit the GitHub release `v<version>` and tick **Publish this Action to the GitHub Marketplace**. The first time, GitHub asks you to accept the Marketplace Developer Agreement. The release pull request reminds you of this step.

## If a release fails

Fix the cause on `main`, then rerun the Release workflow. Versions already on npm, and extension versions already on a registry, are skipped, so a rerun publishes only what is missing.

## Troubleshooting

- **The Marketplace refuses the extension** ("no trusted publishing policy for this workflow"). The policy on the publisher's Trusted Publishing page must name exactly owner `cahnory`, repository `uncutsql`, workflow `release.yml` and environment `release`.

- **Release waits and there is no Review deployments button.** The `release` environment has **Prevent self-review** checked, and you started the run by merging the release pull request. In Settings → Environments → `release`, uncheck **Prevent self-review** (or add another reviewer), save, then open the waiting run: the button appears and the run can be approved without restarting it.
