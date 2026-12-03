# @uncutsql/mariadb-driver

## 0.2.1

### Patch Changes

- Updated dependencies [5a4c78e]
- Updated dependencies [59160d5]
- Updated dependencies [e7dd32d]
- Updated dependencies [2b1a582]
- Updated dependencies [9191bd6]
- Updated dependencies [520eed0]
- Updated dependencies [2b1a582]
- Updated dependencies [59160d5]
- Updated dependencies [2b1a582]
- Updated dependencies [a6c0b55]
  - @uncutsql/core@0.4.0
  - @uncutsql/mariadb@0.3.0
  - @uncutsql/mysql-driver@0.2.1

## 0.2.0

### Minor Changes

- 1feeaaf: Accept `USING BTREE` and `USING HASH` on indexes, and `SQL SECURITY` and `WITH [CASCADED | LOCAL] CHECK OPTION` on views. They are modeled, migrated and compared with the live database.

### Patch Changes

- Updated dependencies [6328dbe]
- Updated dependencies [1feeaaf]
- Updated dependencies [1feeaaf]
  - @uncutsql/core@0.3.0
  - @uncutsql/mysql-driver@0.2.0
  - @uncutsql/mariadb@0.2.0

## 0.1.1

### Patch Changes

- 741c987: The package is released under the MIT license, and now ships its LICENSE file.
- Updated dependencies [741c987]
  - @uncutsql/mysql-driver@0.1.1
  - @uncutsql/mariadb@0.1.1
  - @uncutsql/core@0.2.1

## 0.1.0

### Minor Changes

- 6b7b447: First release of MariaDB 12.3 LTS support, built on the MySQL packages: `@uncutsql/mariadb` reads and formats MariaDB schemas and writes migrations; `@uncutsql/mariadb-driver` applies and rolls back migrations on a MariaDB server. Code generation is not supported yet.

### Patch Changes

- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
- Updated dependencies [6b7b447]
  - @uncutsql/core@0.2.0
  - @uncutsql/mariadb@0.1.0
  - @uncutsql/mysql-driver@0.1.0
