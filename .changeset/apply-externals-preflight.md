---
"@uncutsql/cli": major
---

`apply`, `up` and `down` tell the driver which externals each migration, or down script, relies on, so that it can check them before running anything.

Breaking: they now need a dialect when the lock declares externals; `applyGenerated` takes it as `options.dialect`.
