// The SQL/XML forms and `XMLTABLE` (ADR 0057 Decisions 9.1 and 9.2, PGE-07-3): every form is
// accepted by PostgreSQL and by the parser, and where PostgreSQL refuses a form the replay refuses
// it with the engine's message. Column names and types are in `query-result-cases.ts`. Registered
// by `native.test.ts`.
import assert from "node:assert/strict";

import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { acceptedRun, refusedRun } from "./special-syntax.ts";

const setup = `CREATE TABLE s (i integer, t text, x xml, k integer, n numeric);`;

/** The expressions the engine runs, each the column of a view over `s`. */
const expressions: readonly string[] = [
  "xmlelement(name foo)",
  "xmlelement(name \"foo$bar\", 'content', 'more')",
  "xmlelement(name select, 1)",
  "xmlelement(name e, xmlattributes('xyz' AS bar))",
  "xmlelement(name e, xmlattributes(t, s.i, 1 AS select, 2 AS \"A b\"), 'a', k)",
  "xmlelement(name e, xmlattributes(i AS a), t, ROW(1), x)",
  "xmlforest('abc' AS foo, 123 AS bar, 1 AS bar)",
  "xmlforest(t, i, s.k)",
  "xmlconcat(x, x, '<a/>')",
  "xmlconcat(x)",
  "xmlpi(name php)",
  "xmlpi(name php, 'echo 1;')",
  "xmlpi(name php, i)",
  "xmlroot(x, version '1.0', standalone yes)",
  "xmlroot(x, version no value)",
  "xmlroot(x, version 1)",
  "xmlroot(x, version '1.0', standalone no)",
  "xmlroot(x, version '1.0', standalone no value)",
  "xmlparse(document t)",
  "xmlparse(content t)",
  "xmlparse(document '<a/>' preserve whitespace)",
  "xmlparse(content t strip whitespace)",
  "xmlparse(document i)",
  "xmlserialize(document x AS text)",
  "xmlserialize(content x AS varchar(100))",
  "xmlserialize(document x AS character(3))",
  "xmlserialize(document x AS name)",
  "xmlserialize(document x AS text INDENT)",
  "xmlserialize(content x AS text NO INDENT)",
  "xmlexists('//town' PASSING x)",
  "xmlexists(t PASSING BY REF x)",
  "xmlexists('//a' PASSING BY VALUE x)",
  "xmlexists('//a' PASSING x BY REF)",
  "xmlexists('//a' PASSING BY VALUE x BY VALUE)",
  "x IS DOCUMENT",
  "x IS NOT DOCUMENT",
  "xmlparse(content t) IS DOCUMENT AND true",
  "xmlcomment(t)",
  "xmltext(t)",
];

/** The queries the engine runs, each the body of a view. */
const selects: readonly string[] = [
  ...expressions.map((one) => `SELECT ${one} AS c FROM s`),
  "SELECT xmlagg(x), xmlagg(x ORDER BY i) AS ordered FROM s",
  "SELECT * FROM XMLTABLE('/r/a' PASSING '<r><a>1</a></r>' COLUMNS v int PATH '.')",
  "SELECT * FROM xmltable('/r/a' PASSING BY REF '<r/>' COLUMNS v text)",
  "SELECT * FROM xmltable('/r/a' PASSING BY VALUE '<r/>' BY VALUE COLUMNS v text)",
  "SELECT xt.* FROM s, xmltable('/r' PASSING x COLUMNS v text) AS xt",
  "SELECT * FROM s, LATERAL xmltable('/r' PASSING x COLUMNS v text) xt (w)",
  "SELECT * FROM s JOIN xmltable('/r' PASSING x COLUMNS v text) AS xt ON true",
  "SELECT * FROM s LEFT JOIN LATERAL xmltable('/r' PASSING s.x COLUMNS v text) AS xt ON xt.v = s.t",
  "SELECT * FROM XMLTABLE(XMLNAMESPACES('http://e.x' AS e), '/e:r' PASSING '<r xmlns=\"http://e.x\"/>' COLUMNS v text PATH '@a')",
  "SELECT * FROM xmltable(xmlnamespaces('http://e.x' AS e, 'http://f.x' AS f), '/e:r' PASSING '<r/>' COLUMNS v text)",
  // `DEFAULT` namespaces are refused when the table runs, not when it is analyzed.
  "SELECT * FROM xmltable(xmlnamespaces(DEFAULT 'u'), '/r' PASSING '<r/>' COLUMNS a int)",
  "SELECT * FROM xmltable(xmlnamespaces(1 AS e), '/r' PASSING '<r/>' COLUMNS v text)",
  "SELECT * FROM xmltable('/r/a' PASSING '<r/>' COLUMNS n FOR ORDINALITY, v text PATH '.')",
  "SELECT * FROM xmltable('/r/a' PASSING '<r/>' COLUMNS v text PATH '@b' DEFAULT 'none')",
  "SELECT * FROM xmltable('/r/a' PASSING '<r/>' COLUMNS v text DEFAULT 'none' PATH '@b')",
  "SELECT * FROM xmltable('/r/a' PASSING '<r/>' COLUMNS v text PATH '.' NOT NULL, w text PATH '.' NULL, z text NOT NULL DEFAULT 'a' || 'b' PATH 'z')",
  "SELECT * FROM s, xmltable('/r' PASSING '<r/>' COLUMNS v integer DEFAULT i PATH t)",
  "SELECT * FROM xmltable('/r' PASSING '<r/>' COLUMNS a int[], b numeric(5, 2), c xml, d bytea, e timestamp with time zone, f character varying(3), h int PATH 1)",
  "SELECT * FROM xmltable(1 PASSING '<r/>' COLUMNS v int)",
  "SELECT * FROM xmltable('/r' PASSING '<r/>' COLUMNS v int) AS xt (p)",
  "SELECT * FROM xmltable('/r' PASSING '<r/>' COLUMNS \"nested\" int, path text, columns text)",
];

const accepted: readonly string[] = selects.map((select, at) => `CREATE VIEW v${at} AS ${select}`);

const refusedInView = (
  select: string,
  code: string,
  message: string,
): readonly [sql: string, code: string, message: string] => [
  `CREATE VIEW v AS ${select}`,
  code,
  message,
];

const table = (columns: string, passing = "'<r/>'"): string =>
  `SELECT * FROM xmltable('/r' PASSING ${passing} COLUMNS ${columns})`;

/** Forms the engine refuses: the statement, its SQLSTATE and its message. */
const refused: readonly (readonly [sql: string, code: string, message: string])[] = [
  refusedInView(
    "SELECT xmlforest(1)",
    "42601",
    "unnamed XML element value must be a column reference",
  ),
  refusedInView(
    "SELECT xmlforest(sum(i)) FROM s",
    "42601",
    "unnamed XML element value must be a column reference",
  ),
  refusedInView(
    "SELECT xmlelement(name e, xmlattributes(1))",
    "42601",
    "unnamed XML attribute value must be a column reference",
  ),
  refusedInView(
    "SELECT xmlelement(name e, xmlattributes(1 AS a, 2 AS a))",
    "42601",
    'XML attribute name "a" appears more than once',
  ),
  refusedInView(
    "SELECT xmlelement(name e, xmlattributes(t, s.t)) FROM s",
    "42601",
    'XML attribute name "t" appears more than once',
  ),
  refusedInView(
    "SELECT xmlconcat(t) FROM s",
    "42804",
    "argument of XMLCONCAT must be type xml, not type text",
  ),
  refusedInView(
    "SELECT xmlroot(t, version '1.0') FROM s",
    "42804",
    "argument of XMLROOT must be type xml, not type text",
  ),
  refusedInView(
    "SELECT xmlserialize(document t AS text) FROM s",
    "42804",
    "argument of XMLSERIALIZE must be type xml, not type text",
  ),
  refusedInView(
    "SELECT xmlserialize(document x AS int) FROM s",
    "42846",
    "cannot cast XMLSERIALIZE result to integer",
  ),
  refusedInView(
    "SELECT xmlserialize(document x AS bytea) FROM s",
    "42846",
    "cannot cast XMLSERIALIZE result to bytea",
  ),
  refusedInView(
    "SELECT xmlserialize(document x AS xml) FROM s",
    "42846",
    "cannot cast XMLSERIALIZE result to xml",
  ),
  refusedInView(
    'SELECT xmlserialize(document x AS "char") FROM s',
    "42846",
    'cannot cast XMLSERIALIZE result to "char"',
  ),
  refusedInView(
    "SELECT xmlexists(1 PASSING x) FROM s",
    "42883",
    "function pg_catalog.xmlexists(integer, xml) does not exist",
  ),
  refusedInView(
    "SELECT xmlexists('//a' PASSING t) FROM s",
    "42883",
    "function pg_catalog.xmlexists(unknown, text) does not exist",
  ),
  refusedInView(
    "SELECT t IS DOCUMENT FROM s",
    "42804",
    "argument of IS DOCUMENT must be type xml, not type text",
  ),
  refusedInView(
    "SELECT 1 IS NOT DOCUMENT",
    "42804",
    "argument of IS DOCUMENT must be type xml, not type integer",
  ),
  refusedInView(
    table("v int", "1"),
    "42804",
    "argument of XMLTABLE must be type xml, not type integer",
  ),
  refusedInView(
    "SELECT * FROM s, xmltable('/r' PASSING t COLUMNS v int)",
    "42804",
    "argument of XMLTABLE must be type xml, not type text",
  ),
  refusedInView(table("a int, a text"), "42601", 'column name "a" is not unique'),
  refusedInView(
    table("a FOR ORDINALITY, b FOR ORDINALITY"),
    "42601",
    "only one FOR ORDINALITY column is allowed",
  ),
  refusedInView(
    table("a int PATH 'x' PATH 'y'"),
    "42601",
    "only one PATH value per column is allowed",
  ),
  refusedInView(table("a int DEFAULT 1 DEFAULT 2"), "42601", "only one DEFAULT value is allowed"),
  refusedInView(
    table("a int NULL NOT NULL"),
    "42601",
    'conflicting or redundant NULL / NOT NULL declarations for column "a"',
  ),
  refusedInView(
    table("a int NOT NULL NOT NULL"),
    "42601",
    'conflicting or redundant NULL / NOT NULL declarations for column "a"',
  ),
  refusedInView(table("a int foo 'x'"), "42601", 'unrecognized column option "foo"'),
  refusedInView(
    table("a int DEFAULT 'x' || 'y'"),
    "42804",
    "argument of XMLTABLE must be type integer, not type text",
  ),
  refusedInView(
    table("a int PATH 'x' DEFAULT sum(1)"),
    "42803",
    "aggregate functions are not allowed in functions in FROM",
  ),
  refusedInView(
    "SELECT * FROM xmltable(xmlnamespaces('u' AS e, 'v' AS e), '/r' PASSING '<r/>' COLUMNS a int)",
    "42601",
    'namespace name "e" is not unique',
  ),
  refusedInView(
    "SELECT * FROM xmltable(xmlnamespaces(DEFAULT 'u', DEFAULT 'v'), '/r' PASSING '<r/>' COLUMNS a int)",
    "42601",
    "only one default namespace is allowed",
  ),
  refusedInView(
    "SELECT * FROM xmltable('/r' PASSING '<r/>' COLUMNS a int) AS xt (p, q)",
    "42P10",
    "XMLTABLE function has 1 columns available but 2 columns specified",
  ),
  refusedInView(
    `${table("a text")}, xmltable('/r' PASSING '<r/>' COLUMNS b text)`,
    "42712",
    'table name "xmltable" specified more than once',
  ),
  [
    "CREATE VIEW v AS SELECT * FROM xmltable('/r' PASSING '<r/>' COLUMNS a int) AS xt FOR UPDATE OF xt",
    "0A000",
    "FOR UPDATE cannot be applied to a table function",
  ],
];

export const xmlTests = (native: Native, server: NativeServer): void => {
  native("XML forms run on PostgreSQL and replay", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(await acceptedRun(client, setup, accepted), []);
    }),
  );

  native("XML forms are refused as PostgreSQL refuses them", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(await refusedRun(client, setup, refused), []);
    }),
  );
};
