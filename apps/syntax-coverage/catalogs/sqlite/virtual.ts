// CREATE VIRTUAL TABLE (https://sqlite.org/lang_createvtab.html) with the modules this build
// registers (`pragma_module_list`): fts3/fts4 (+ fts4aux, fts3tokenize), fts5 (+ fts5vocab),
// rtree (+ rtree_i32), geopoly and dbstat.
import type { Section } from "../../src/catalog.ts";
import { attached } from "./setup.ts";

const vtab = "https://sqlite.org/lang_createvtab.html";

export const virtualTables: Section = {
  items: [
    {
      form: "CREATE VIRTUAL TABLE … USING module(arguments)",
      probes: ["CREATE VIRTUAL TABLE docs USING fts5(body);"],
      reference: vtab,
      rejects: [
        "CREATE TEMP VIRTUAL TABLE q USING fts5(body);",
        "CREATE VIRTUAL TABLE q USING main.fts5(body);",
        "CREATE VIRTUAL TABLE q USING fts5(body) STRICT;",
        "CREATE VIRTUAL TABLE q USING fts5(body) WITHOUT ROWID;",
        "CREATE VIRTUAL TABLE q USING fts5(body), CHECK (1);",
        "CREATE VIRTUAL TABLE q USING fts5(body));",
        "CREATE VIRTUAL TABLE q USING fts5(a, (b);",
        "CREATE VIRTUAL TABLE q USING fts5 body;",
        "CREATE VIRTUAL TABLE q(a) USING fts5(body);",
        "CREATE OR REPLACE VIRTUAL TABLE q USING fts5(body);",
      ],
    },
    {
      form: "CREATE VIRTUAL TABLE … USING module without arguments",
      probes: ["CREATE VIRTUAL TABLE stat USING dbstat;"],
      reference: vtab,
      rejects: ["CREATE VIRTUAL TABLE q USING;", "CREATE VIRTUAL TABLE q;"],
    },
    {
      form: "CREATE VIRTUAL TABLE IF NOT EXISTS",
      probes: ["CREATE VIRTUAL TABLE IF NOT EXISTS docs2 USING fts5(body);"],
      reference: vtab,
    },
    {
      form: "CREATE VIRTUAL TABLE schema.table",
      oneDocument: true,
      probes: [
        "CREATE VIRTUAL TABLE main.docs3 USING fts5(body);",
        "CREATE VIRTUAL TABLE aux.docs4 USING fts5(body);",
      ],
      reference: vtab,
      setup: attached,
    },
    {
      form: "Module argument: key = value",
      probes: [
        "CREATE VIRTUAL TABLE kv1 USING fts5(body, tokenize = 'porter ascii');",
        "CREATE VIRTUAL TABLE kv2 USING fts5(body, prefix = 2, detail = none, columnsize = 0);",
        "CREATE VIRTUAL TABLE kv3 USING fts4(body, tokenize=porter);",
      ],
      reference: vtab,
    },
    {
      form: "Module argument: double-quoted or string token sequence",
      probes: [
        `CREATE VIRTUAL TABLE ts1 USING fts5(body, tokenize = "unicode61 remove_diacritics 2");`,
        `CREATE VIRTUAL TABLE ts2 USING fts4(body, tokenize=unicode61 "tokenchars=.");`,
        "CREATE VIRTUAL TABLE ts3 USING fts5(body, content='');",
      ],
      reference: vtab,
    },
    {
      form: "Module argument: column with type and options",
      probes: [
        "CREATE VIRTUAL TABLE ca1 USING fts5(title, body UNINDEXED);",
        "CREATE VIRTUAL TABLE ca2 USING fts4(title TEXT, body TEXT, notindexed=title);",
      ],
      reference: vtab,
    },
    {
      form: "Module argument: nested parentheses",
      probes: ["CREATE VIRTUAL TABLE np USING fts4(title VARCHAR(10), body DECIMAL(5, 2));"],
      reference: vtab,
    },
    {
      form: "Module argument: prefix operator token (+aux)",
      probes: ["CREATE VIRTUAL TABLE rt_aux USING rtree(id, x0, x1, +label TEXT);"],
      reference: "https://sqlite.org/rtree.html#auxiliary_columns",
    },
    {
      form: "fts5",
      probes: ["CREATE VIRTUAL TABLE f5 USING fts5(title, body);"],
      reference: "https://sqlite.org/fts5.html",
    },
    {
      form: "fts5vocab",
      probes: [
        "CREATE VIRTUAL TABLE f5v1 USING fts5vocab(f5, row);",
        "CREATE VIRTUAL TABLE temp.f5v2 USING fts5vocab(main, f5, col);",
        "CREATE VIRTUAL TABLE f5v3 USING fts5vocab('f5', 'instance');",
      ],
      reference: "https://sqlite.org/fts5.html#the_fts5vocab_virtual_table_module",
      setup: "CREATE VIRTUAL TABLE f5 USING fts5(body);",
    },
    {
      form: "fts4",
      probes: ["CREATE VIRTUAL TABLE f4 USING fts4(title, body);"],
      reference: "https://sqlite.org/fts3.html",
    },
    {
      form: "fts3",
      probes: [
        "CREATE VIRTUAL TABLE f3 USING fts3(title, body);",
        "CREATE VIRTUAL TABLE f3b USING fts3;",
      ],
      reference: "https://sqlite.org/fts3.html",
    },
    {
      form: "fts4aux",
      probes: [
        "CREATE VIRTUAL TABLE f4a USING fts4aux(f4);",
        "CREATE VIRTUAL TABLE temp.f4b USING fts4aux(main, f4);",
      ],
      reference: "https://sqlite.org/fts3.html#fts4aux",
      setup: "CREATE VIRTUAL TABLE f4 USING fts4(body);",
    },
    {
      form: "fts3tokenize",
      probes: [
        "CREATE VIRTUAL TABLE tok USING fts3tokenize(simple);",
        "CREATE VIRTUAL TABLE tok2 USING fts3tokenize('porter');",
      ],
      reference: "https://sqlite.org/fts3.html#querying_tokenizers",
    },
    {
      form: "rtree",
      probes: [
        "CREATE VIRTUAL TABLE rt1 USING rtree(id, minx, maxx);",
        "CREATE VIRTUAL TABLE rt2 USING rtree(id, minx, maxx, miny, maxy);",
      ],
      reference: "https://sqlite.org/rtree.html",
    },
    {
      form: "rtree_i32",
      probes: ["CREATE VIRTUAL TABLE rti USING rtree_i32(id, minx, maxx);"],
      reference: "https://sqlite.org/rtree.html#integer_valued_r_trees",
    },
    {
      form: "geopoly",
      probes: [
        "CREATE VIRTUAL TABLE gp1 USING geopoly();",
        "CREATE VIRTUAL TABLE gp2 USING geopoly(label, kind);",
      ],
      reference: "https://sqlite.org/geopoly.html",
    },
    {
      form: "dbstat",
      probes: ["CREATE VIRTUAL TABLE stat2 USING dbstat(main);"],
      reference: "https://sqlite.org/dbstat.html",
    },
    {
      form: "Full-text MATCH on a table name",
      probes: [
        "CREATE VIEW v AS SELECT title FROM f5 WHERE f5 MATCH 'word';",
        "CREATE VIEW v AS SELECT title FROM f5('word');",
      ],
      reference: "https://sqlite.org/fts5.html#full_text_query_syntax",
      setup: "CREATE VIRTUAL TABLE f5 USING fts5(title, body);",
    },
  ],
  title: "Virtual tables",
};
