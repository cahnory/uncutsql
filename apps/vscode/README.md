# UncutSQL for VS Code

Open an UncutSQL schema in a trusted local workspace to see parser errors in Problems and declarations in Outline. Press F12 on the table or a column in a `REFERENCES` clause to jump to its declaration. Navigation reads closed files from disk and uses the current text of open files.

## Try the multipart demo

Run these commands from the repository root with VS Code 1.110 or later installed.

```sh
pnpm install
pnpm --filter uncutsql-vscode build
code --new-window --extensionDevelopmentPath="$PWD/apps/vscode" apps/demo/examples/multipart
```

Open `schema/blog/posts.uncut.sql`. In `REFERENCES users(id)`, F12 on `users` opens the table declaration in `schema/users.uncut.sql`. F12 on `id` selects the column.

The extension searches from the SQL file up to its workspace folder for the nearest CLI configuration. A configured schema file is checked individually. A configured directory includes its recursive `*.uncut.sql` files. Without a schema path, a `*.uncut.sql` file is checked on its own. A parser error appears at its UTF-16 offset. Outline and navigation use successfully parsed documents.

## Dialect selection

The language service comes from the `dialect` of that configuration. The extension imports the configured module the way the CLI does: bare packages resolve from the configuration directory, so the project's installed version is used, and relative paths, absolute paths and `file:` URLs also work. It reads only the module's `languageService` export.

- Without a configuration, or with a configuration that selects no `dialect`, the extension uses its bundled SQLite service.
- If the configured module has no `languageService` export, or cannot be loaded, the extension shows one warning per dialect selection and session and stays inactive for that project's files. It never falls back to SQLite.

Loaded services are cached until a configuration file changes. Node never reloads a module it has already imported, so after editing a relative dialect module such as `./dialect.mjs`, run **Developer: Restart Extension Host**.

In this repository, `@uncutsql/*` packages resolve to their TypeScript sources. The development command above still works because VS Code's Electron runtime (verified with Electron 43, Node 24.22) strips TypeScript types when it imports them.

## Verification

Run `pnpm --filter uncutsql-vscode check:editor` to exercise the providers with an isolated VS Code profile. The command bundles `@uncutsql/sqlite` into a self-contained stand-in package and opens a temporary multi-root workspace: a copy of the demo with the `@uncutsql/sqlite` dialect, a file without configuration, a relative dialect module and a module without a language service. It uses `code` on PATH or the executable named by `VSCODE_CLI`.

## Roadmap

Use feedback on foreign key navigation to decide whether to index references. The editor-independent service in `@uncutsql/sqlite/language-service` can also support a future LSP server.
