/**
 * The internal parse-spy/count seam of the PD-27 MySQL completion performance slice. This module is
 * deliberately NOT package-exported: it is absent from package.json `exports` and
 * `publishConfig.exports`, from the tsdown entries and `customExports`, and from src/index.ts, so
 * neither the package root nor the `@uncutsql/mysql/language-service` subpath module namespace can
 * reach it — that subpath maps to src/language-service.ts, whose only export is the service. The
 * pure tests import it by relative source path, as they do the other internal modules.
 *
 * `current` is a test listener, not a parse cache: it fires on every actual parser invocation
 * (`hit: false`) — `analyze`'s included, which never caches — and on every serve of the
 * invocation-local parse frame (`hit: true`), so tests count parses, cache hits and their order.
 * Tests reset it after each case so no listener leaks across cases; left `undefined` outside
 * tests, where the notification is a no-op.
 */
export const completionParseSpy: {
  current: ((event: { readonly hit: boolean; readonly text: string }) => void) | undefined;
} = { current: undefined };
