// CREATE TABLE (https://sqlite.org/lang_createtable.html): the statement, column definitions,
// type names, column and table constraints, conflict clauses, foreign keys and table options.
import type { Section } from "../../src/catalog.ts";
import { attached, parent, tables } from "./setup.ts";

const create = "https://sqlite.org/lang_createtable.html";
const fk = "https://sqlite.org/foreignkeys.html";

export const createTable: Section = {
  items: [
    { form: "CREATE TABLE", probes: ["CREATE TABLE ct(a INTEGER, b TEXT);"], reference: create },
    {
      form: "CREATE TEMP / TEMPORARY TABLE",
      probes: ["CREATE TEMP TABLE tt1(a);", "CREATE TEMPORARY TABLE tt2(a);"],
      reference: create,
    },
    {
      form: "CREATE TABLE IF NOT EXISTS",
      probes: ["CREATE TABLE IF NOT EXISTS t(a);", "CREATE TEMP TABLE IF NOT EXISTS tt3(a);"],
      reference: create,
      setup: tables,
    },
    {
      form: "CREATE TABLE schema.table",
      oneDocument: true,
      probes: ["CREATE TABLE main.mt(a);", "CREATE TABLE temp.tmt(a);", "CREATE TABLE aux.at(a);"],
      reference: create,
      setup: attached,
    },
    {
      form: "CREATE TABLE … AS SELECT",
      probes: [
        "CREATE TABLE copy AS SELECT a, b FROM t;",
        "CREATE TEMP TABLE IF NOT EXISTS copy2 AS SELECT * FROM t WHERE a > 0;",
        "CREATE TABLE copy3 AS WITH c AS (SELECT 1 AS x) SELECT x FROM c;",
      ],
      reference: `${create}#createtabas`,
      setup: tables,
    },
    {
      form: "Column definition without a type",
      probes: ["CREATE TABLE notype(a, b);"],
      reference: `${create}#tablecoldef`,
    },
    {
      form: "Column definition with a type",
      probes: ["CREATE TABLE typed(a INTEGER, b TEXT, c REAL, d BLOB, e NUMERIC, f ANY);"],
      reference: `${create}#tablecoldef`,
    },
  ],
  title: "CREATE TABLE",
};

const typeName = "https://sqlite.org/syntax/type-name.html";

export const typeNames: Section = {
  items: [
    {
      form: "Type name of one word",
      probes: ["CREATE TABLE tn1(a VARCHAR, b DATETIME, c BOOLEAN, d whatever);"],
      reference: "https://sqlite.org/datatype3.html",
    },
    {
      form: "Type name of several words",
      probes: ["CREATE TABLE tn2(a UNSIGNED BIG INT, b DOUBLE PRECISION, c VARYING CHARACTER);"],
      reference: "https://sqlite.org/datatype3.html",
    },
    {
      form: "Quoted type name",
      probes: [`CREATE TABLE tn3(a "my type", b [other type]);`],
      reference: typeName,
    },
    {
      form: "Type name with one argument",
      probes: ["CREATE TABLE tn4(a VARCHAR(255), b NVARCHAR (10));"],
      reference: typeName,
    },
    {
      form: "Type name with two arguments",
      probes: ["CREATE TABLE tn5(a DECIMAL(10, 5), b NUMERIC(3,1));"],
      reference: typeName,
    },
    {
      form: "Type name with signed or real arguments",
      probes: [
        "CREATE TABLE tn6(a CHAR(+10), b DECIMAL(-1, +2));",
        "CREATE TABLE tn7(a FLOAT(1.5), b INT(0x10));",
      ],
      reference: typeName,
    },
  ],
  title: "Type names",
};

export const columnConstraints: Section = {
  items: [
    {
      form: "CONSTRAINT name on a column constraint",
      probes: [
        "CREATE TABLE cn(a INTEGER CONSTRAINT a_nn NOT NULL CONSTRAINT a_pos CHECK (a > 0));",
      ],
      reference: "https://sqlite.org/syntax/column-constraint.html",
    },
    {
      form: "PRIMARY KEY",
      probes: [
        "CREATE TABLE pk1(a INTEGER PRIMARY KEY);",
        "CREATE TABLE pk2(a TEXT PRIMARY KEY, b);",
      ],
      reference: `${create}#primkeyconst`,
    },
    {
      form: "PRIMARY KEY ASC / DESC",
      probes: [
        "CREATE TABLE pk3(a INTEGER PRIMARY KEY ASC);",
        "CREATE TABLE pk4(a INTEGER PRIMARY KEY DESC);",
      ],
      reference: `${create}#primkeyconst`,
    },
    {
      form: "PRIMARY KEY … AUTOINCREMENT",
      probes: [
        "CREATE TABLE pk5(a INTEGER PRIMARY KEY AUTOINCREMENT);",
        "CREATE TABLE pk6(a INTEGER PRIMARY KEY ASC ON CONFLICT REPLACE AUTOINCREMENT);",
      ],
      reference: "https://sqlite.org/autoinc.html",
    },
    {
      form: "NOT NULL",
      probes: ["CREATE TABLE nn(a NOT NULL, b TEXT NOT NULL);"],
      reference: `${create}#notnullconst`,
    },
    {
      form: "UNIQUE",
      probes: ["CREATE TABLE uq(a UNIQUE, b TEXT UNIQUE);"],
      reference: `${create}#uniqueconst`,
    },
    {
      form: "CHECK",
      probes: ["CREATE TABLE ck(a INTEGER CHECK (a > 0), b CHECK (b IN ('x', 'y')));"],
      reference: `${create}#ckconst`,
    },
    {
      form: "DEFAULT signed-number",
      probes: [
        "CREATE TABLE df1(a DEFAULT 1);",
        "CREATE TABLE df2(a DEFAULT -1, b DEFAULT +2.5);",
        "CREATE TABLE df3(a DEFAULT 0x10);",
      ],
      reference: `${create}#dfltval`,
    },
    {
      form: "DEFAULT literal-value",
      probes: [
        "CREATE TABLE df4(a DEFAULT 'x', b DEFAULT NULL);",
        "CREATE TABLE df5(a DEFAULT TRUE, b DEFAULT FALSE, c DEFAULT X'00');",
        "CREATE TABLE df6(a DEFAULT CURRENT_TIMESTAMP, b DEFAULT CURRENT_DATE, c DEFAULT CURRENT_TIME);",
      ],
      reference: `${create}#dfltval`,
    },
    {
      form: "DEFAULT (expr)",
      probes: ["CREATE TABLE df7(a DEFAULT (1 + 1), b DEFAULT (strftime('%s', 'now')));"],
      reference: `${create}#dfltval`,
    },
    {
      form: "COLLATE",
      probes: ["CREATE TABLE co(a TEXT COLLATE NOCASE, b COLLATE BINARY, c COLLATE RTRIM);"],
      reference: `${create}#collateclause`,
    },
    {
      form: "REFERENCES (column foreign key)",
      probes: [
        "CREATE TABLE cf1(pid INTEGER REFERENCES p);",
        "CREATE TABLE cf2(pid INTEGER REFERENCES p(id));",
      ],
      reference: fk,
      setup: parent,
    },
    {
      form: "GENERATED ALWAYS AS (expr)",
      probes: ["CREATE TABLE gc1(a INTEGER, b INTEGER GENERATED ALWAYS AS (a * 2));"],
      reference: "https://sqlite.org/gencol.html",
    },
    {
      form: "AS (expr) generated column shorthand",
      probes: ["CREATE TABLE gc2(a INTEGER, b AS (a * 2));"],
      reference: "https://sqlite.org/gencol.html",
    },
    {
      form: "Generated column VIRTUAL / STORED",
      probes: [
        "CREATE TABLE gc3(a INTEGER, b GENERATED ALWAYS AS (a + 1) VIRTUAL);",
        "CREATE TABLE gc4(a INTEGER, b GENERATED ALWAYS AS (a + 1) STORED);",
        "CREATE TABLE gc5(a INTEGER, b AS (a + 1) STORED);",
      ],
      reference: "https://sqlite.org/gencol.html",
    },
    {
      form: "Several constraints on one column",
      probes: [
        "CREATE TABLE mc(a INTEGER NOT NULL DEFAULT 0 UNIQUE CHECK (a >= 0) COLLATE BINARY REFERENCES p(id));",
      ],
      reference: "https://sqlite.org/syntax/column-def.html",
      setup: parent,
    },
  ],
  title: "Column constraints",
};

const conflict = "https://sqlite.org/lang_conflict.html";

export const conflictClauses: Section = {
  items: [
    {
      form: "ON CONFLICT ROLLBACK",
      probes: ["CREATE TABLE oc1(a UNIQUE ON CONFLICT ROLLBACK);"],
      reference: conflict,
    },
    {
      form: "ON CONFLICT ABORT",
      probes: ["CREATE TABLE oc2(a NOT NULL ON CONFLICT ABORT);"],
      reference: conflict,
    },
    {
      form: "ON CONFLICT FAIL",
      probes: ["CREATE TABLE oc3(a INTEGER PRIMARY KEY ON CONFLICT FAIL);"],
      reference: conflict,
    },
    {
      form: "ON CONFLICT IGNORE",
      probes: ["CREATE TABLE oc4(a, b, UNIQUE (a, b) ON CONFLICT IGNORE);"],
      reference: conflict,
    },
    {
      form: "ON CONFLICT REPLACE",
      probes: ["CREATE TABLE oc5(a, PRIMARY KEY (a) ON CONFLICT REPLACE);"],
      reference: conflict,
    },
  ],
  title: "Conflict clauses",
};

const tableConstraint = "https://sqlite.org/syntax/table-constraint.html";

export const tableConstraints: Section = {
  items: [
    {
      form: "PRIMARY KEY (columns)",
      probes: [
        "CREATE TABLE tp1(a, b, PRIMARY KEY (a));",
        "CREATE TABLE tp2(a, b, PRIMARY KEY (a, b));",
      ],
      reference: `${create}#primkeyconst`,
    },
    {
      form: "PRIMARY KEY with indexed columns (COLLATE / ASC / DESC)",
      probes: ["CREATE TABLE tp3(a TEXT, b, PRIMARY KEY (a COLLATE NOCASE DESC, b ASC));"],
      reference: tableConstraint,
    },
    {
      form: "UNIQUE (columns)",
      probes: [
        "CREATE TABLE tu1(a, b, UNIQUE (a, b));",
        "CREATE TABLE tu2(a, b, UNIQUE (b COLLATE NOCASE));",
      ],
      reference: `${create}#uniqueconst`,
    },
    {
      form: "CHECK (expr) table constraint",
      probes: ["CREATE TABLE tc(a, b, CHECK (a < b));"],
      reference: `${create}#ckconst`,
    },
    {
      form: "FOREIGN KEY (columns) REFERENCES",
      probes: [
        "CREATE TABLE tf1(pid, FOREIGN KEY (pid) REFERENCES p);",
        "CREATE TABLE tf2(pid, pk, FOREIGN KEY (pid, pk) REFERENCES p(id, k));",
      ],
      reference: fk,
      setup: parent,
    },
    {
      form: "CONSTRAINT name on a table constraint",
      probes: [
        "CREATE TABLE tn(a, b, CONSTRAINT pk PRIMARY KEY (a), CONSTRAINT uq UNIQUE (b), CONSTRAINT ck CHECK (a > 0), CONSTRAINT fk FOREIGN KEY (b) REFERENCES p(id));",
      ],
      reference: tableConstraint,
      setup: parent,
    },
  ],
  title: "Table constraints",
};

export const foreignKeyClauses: Section = {
  items: [
    {
      form: "ON DELETE / ON UPDATE SET NULL",
      probes: [
        "CREATE TABLE fa1(pid REFERENCES p(id) ON DELETE SET NULL);",
        "CREATE TABLE fa2(pid REFERENCES p(id) ON UPDATE SET NULL);",
      ],
      reference: `${fk}#fk_actions`,
      setup: parent,
    },
    {
      form: "ON DELETE / ON UPDATE SET DEFAULT",
      probes: [
        "CREATE TABLE fa3(pid REFERENCES p(id) ON DELETE SET DEFAULT);",
        "CREATE TABLE fa4(pid REFERENCES p(id) ON UPDATE SET DEFAULT);",
      ],
      reference: `${fk}#fk_actions`,
      setup: parent,
    },
    {
      form: "ON DELETE / ON UPDATE CASCADE",
      probes: [
        "CREATE TABLE fa5(pid REFERENCES p(id) ON DELETE CASCADE);",
        "CREATE TABLE fa6(pid REFERENCES p(id) ON UPDATE CASCADE);",
      ],
      reference: `${fk}#fk_actions`,
      setup: parent,
    },
    {
      form: "ON DELETE / ON UPDATE RESTRICT",
      probes: [
        "CREATE TABLE fa7(pid REFERENCES p(id) ON DELETE RESTRICT);",
        "CREATE TABLE fa8(pid REFERENCES p(id) ON UPDATE RESTRICT);",
      ],
      reference: `${fk}#fk_actions`,
      setup: parent,
    },
    {
      form: "ON DELETE / ON UPDATE NO ACTION",
      probes: [
        "CREATE TABLE fa9(pid REFERENCES p(id) ON DELETE NO ACTION);",
        "CREATE TABLE fa10(pid REFERENCES p(id) ON UPDATE NO ACTION);",
      ],
      reference: `${fk}#fk_actions`,
      setup: parent,
    },
    {
      form: "Both ON DELETE and ON UPDATE",
      probes: [
        "CREATE TABLE fa11(pid REFERENCES p(id) ON DELETE CASCADE ON UPDATE SET NULL);",
        "CREATE TABLE fa12(pid, FOREIGN KEY (pid) REFERENCES p(id) ON UPDATE RESTRICT ON DELETE NO ACTION);",
      ],
      reference: `${fk}#fk_actions`,
      setup: parent,
    },
    {
      form: "MATCH name",
      probes: [
        "CREATE TABLE fm(pid REFERENCES p(id) MATCH FULL);",
        "CREATE TABLE fm2(pid REFERENCES p(id) MATCH SIMPLE ON DELETE CASCADE);",
      ],
      reference: "https://sqlite.org/syntax/foreign-key-clause.html",
      setup: parent,
    },
    {
      form: "DEFERRABLE INITIALLY DEFERRED / IMMEDIATE",
      probes: [
        "CREATE TABLE fd1(pid REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED);",
        "CREATE TABLE fd2(pid REFERENCES p(id) DEFERRABLE INITIALLY IMMEDIATE);",
        "CREATE TABLE fd3(pid REFERENCES p(id) DEFERRABLE);",
      ],
      reference: `${fk}#fk_deferred`,
      setup: parent,
    },
    {
      form: "NOT DEFERRABLE [INITIALLY …]",
      probes: [
        "CREATE TABLE fd4(pid REFERENCES p(id) NOT DEFERRABLE);",
        "CREATE TABLE fd5(pid REFERENCES p(id) NOT DEFERRABLE INITIALLY DEFERRED);",
        "CREATE TABLE fd6(pid, FOREIGN KEY (pid) REFERENCES p(id) ON DELETE CASCADE NOT DEFERRABLE INITIALLY IMMEDIATE);",
      ],
      reference: `${fk}#fk_deferred`,
      setup: parent,
    },
  ],
  title: "Foreign key clauses",
};

export const tableOptions: Section = {
  items: [
    {
      form: "CREATE TABLE … WITHOUT ROWID",
      probes: ["CREATE TABLE wr(a PRIMARY KEY, b) WITHOUT ROWID;"],
      reference: "https://sqlite.org/withoutrowid.html",
    },
    {
      form: "CREATE TABLE … STRICT",
      probes: ["CREATE TABLE st(a INTEGER, b TEXT, c ANY) STRICT;"],
      reference: "https://sqlite.org/stricttables.html",
    },
    {
      form: "Several table options",
      probes: [
        "CREATE TABLE so1(a INTEGER PRIMARY KEY, b TEXT) STRICT, WITHOUT ROWID;",
        "CREATE TABLE so2(a INTEGER PRIMARY KEY, b TEXT) WITHOUT ROWID, STRICT;",
      ],
      reference: "https://sqlite.org/syntax/table-options.html",
      rejects: [
        "CREATE TABLE q(a PRIMARY KEY) WITHOUT ROWID STRICT;",
        "CREATE TABLE q(a INTEGER) STRICT,;",
      ],
    },
  ],
  title: "Table options",
};
