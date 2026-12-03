---
"@uncutsql/cli": minor
---

`uncutsql generate` writes a new or changed `DECLARE EXTERNAL` into the lock only after confirmation, given by `--confirm-externals` or by answering "Do they match the database?" under `--interactive`. Otherwise it lists the externals and writes nothing. `extract` notes when the extracted schema declares externals. Breaking: `generateMigration` takes a `confirmExternals` callback (type `ConfirmExternals`, exported from the package API), and it fails with `GenerationError` when externals are new or changed and the callback is missing or returns `false`. `--confirm-externals` is a new flag.
