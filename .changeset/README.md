# Changesets

Each file here describes one user-facing change and the packages it affects. `pnpm changeset` writes one; the release workflow turns them into version bumps and changelog entries. See [docs/releasing.md](../docs/releasing.md).

While a package is below 1.0, write `major` for a breaking change anyway: the release turns it into a minor bump and labels the entry **Breaking**.
