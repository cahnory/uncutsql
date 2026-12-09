# uncutsql

This package only reserves the `uncutsql` name. UncutSQL is published as packages under the `@uncutsql` scope; the `uncutsql` command is in [`@uncutsql/cli`](https://www.npmjs.com/package/@uncutsql/cli):

```sh
npm install --save-dev @uncutsql/cli @uncutsql/sqlite @uncutsql/sqlite-driver
npx uncutsql init
```

If you install this package anyway, its `uncutsql` command runs the one from `@uncutsql/cli` when
the project has it, and otherwise prints the commands above and exits with code 1.

Documentation: [github.com/cahnory/uncutsql](https://github.com/cahnory/uncutsql).
