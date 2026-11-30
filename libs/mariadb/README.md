# @uncutsql/mariadb

The MariaDB dialect for [UncutSQL](../../README.md). It will read MariaDB schema files and write
the migrations that take a database from one schema to the next. It targets **MariaDB 12.3 LTS**,
tested against MariaDB 12.3.4.

> [!NOTE]
> This package is not usable yet. Its grammar, model, migrations and driver are not supported
> yet; they arrive in the coming releases, built on [@uncutsql/mysql](../mysql/README.md). It is
> not published on npm.

Until then, `uncutsql init` does not offer it, and there is no MariaDB driver.
