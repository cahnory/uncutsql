-- CREATE TYPE ... AS and CREATE TABLE ... OF parse (tests/typed-tables.test.ts); replay refuses the typed table until it is modelled.
CREATE TYPE pair AS (a integer, b integer);
CREATE TABLE pairs OF pair;
