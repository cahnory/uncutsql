# uncutsql — development

A placeholder that keeps the unscoped `uncutsql` name. Its only file is `bin/uncutsql.js`: it runs `@uncutsql/cli` when the current project has it installed (so a project with both packages always gets the real command), and otherwise prints how to install the CLI and exits with code 1.

Version 0.1.0 held a SQLite configuration preset; `uncutsql init` writes the same configuration.
