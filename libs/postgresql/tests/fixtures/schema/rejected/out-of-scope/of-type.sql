-- CREATE TYPE is out of scope too: tests/create-table.test.ts checks OF on CREATE TABLE alone.
CREATE TYPE pair AS (a integer, b integer);
CREATE TABLE pairs OF pair;
