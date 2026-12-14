-- CREATE TYPE ... AS is out of scope, so the file is rejected there; CREATE TABLE ... OF parses (tests/typed-tables.test.ts) and replay refuses it.
CREATE TYPE pair AS (a integer, b integer);
CREATE TABLE pairs OF pair;
