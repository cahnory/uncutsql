---
"uncutsql-vscode": patch
---

The extension starts again: it bundled the UMD build of `jsonc-parser`, which loads `./impl/*` files the bundle does not have, and now bundles its ESM build.
