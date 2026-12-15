// The SQL/XML forms (ADR 0057 Decisions 9.1 and 9.2, PGE-07-3): their typed nodes, canonical
// encoding, `XMLTABLE` scope, refusals and data flow. Typing against PostgreSQL is in
// `query-result-cases.ts` and `native/xml.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DataFlow, ValueExpression } from "@uncutsql/core";

import { expression, query } from "../src/index.ts";
import type {
  Expression,
  Query,
  SelectCore,
  XmlSerializeCall,
  XmlTable,
  XmlTableValueColumn,
} from "../src/index.ts";
import { lastFlow } from "./fit-verdict.ts";

const full = document(expression);
const fullQuery = document(query);
const decode = (source: string): Expression => Effect.runSync(full.decode(source));
const encode = (value: Expression): string => Effect.runSync(full.encode(value));

/** decode → encode gives `expected`, which reads back to the same AST. */
const roundTrip = (source: string, expected = source): Expression => {
  const value = decode(source);
  assert.equal(encode(value), expected, source);
  assert.deepEqual(decode(expected), value, source);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, source);
  return value;
};

const refused = (source: string): string => {
  const result = Effect.runSync(Effect.result(full.decode(source)));
  assert.ok(Result.isFailure(result), `${source} should be rejected`);
  return result.failure.message;
};

const column = (name: string): Expression => ({ _tag: "ColumnReference", column: name });
const text = (value: string): Expression => ({ _tag: "StringLiteral", value });

test("XMLELEMENT with attributes and content", () => {
  assert.deepEqual(roundTrip("xmlelement(name foo)", "XMLELEMENT(NAME foo)"), {
    _tag: "XmlElementCall",
    name: "foo",
  });
  assert.deepEqual(
    roundTrip(
      "XMLELEMENT(NAME \"foo$bar\", xmlattributes(t, i AS id, 'x' AS select), 'a', k)",
      "XMLELEMENT(NAME foo$bar, XMLATTRIBUTES(t, i AS id, 'x' AS \"select\"), 'a', k)",
    ),
    {
      _tag: "XmlElementCall",
      attributes: [
        { expression: column("t") },
        { expression: column("i"), name: "id" },
        { expression: text("x"), name: "select" },
      ],
      content: [text("a"), column("k")],
      name: "foo$bar",
    },
  );
  roundTrip("XMLELEMENT(NAME e, 'a', 'b')");
  // The attributes come before the content.
  assert.match(refused("xmlelement(name e, 1, xmlattributes(t))"), /./);
  assert.match(refused("xmlelement(foo)"), /./);
});

test("XMLFOREST, XMLCONCAT and XMLPI", () => {
  assert.deepEqual(
    roundTrip("xmlforest('abc' AS foo, t, 1 AS bar)", "XMLFOREST('abc' AS foo, t, 1 AS bar)"),
    {
      _tag: "XmlForestCall",
      items: [
        { expression: text("abc"), name: "foo" },
        { expression: column("t") },
        { expression: { _tag: "NumericLiteral", value: "1" }, name: "bar" },
      ],
    },
  );
  assert.deepEqual(roundTrip("xmlconcat(x, '<b/>')", "XMLCONCAT(x, '<b/>')"), {
    _tag: "XmlConcatCall",
    arguments: [column("x"), text("<b/>")],
  });
  assert.deepEqual(roundTrip("xmlpi(name php, 'echo 1;')", "XMLPI(NAME php, 'echo 1;')"), {
    _tag: "XmlPiCall",
    content: text("echo 1;"),
    name: "php",
  });
  roundTrip("XMLPI(NAME php)");
  assert.match(refused("xmlconcat()"), /./);
  assert.match(refused("xmlforest()"), /./);
});

test("XMLROOT, XMLPARSE and XMLSERIALIZE", () => {
  assert.deepEqual(
    roundTrip(
      "xmlroot(x, version '1.0', standalone yes)",
      "XMLROOT(x, VERSION '1.0', STANDALONE YES)",
    ),
    { _tag: "XmlRootCall", standalone: "YES", version: text("1.0"), xml: column("x") },
  );
  assert.deepEqual(
    roundTrip(
      "xmlroot(x, version no value, standalone no value)",
      "XMLROOT(x, VERSION NO VALUE, STANDALONE NO VALUE)",
    ),
    { _tag: "XmlRootCall", standalone: "NO VALUE", version: "NO VALUE", xml: column("x") },
  );
  roundTrip("XMLROOT(x, VERSION '1.0', STANDALONE NO)");
  roundTrip("XMLROOT(x, VERSION '1.0')");
  assert.deepEqual(
    roundTrip(
      "xmlparse(document t preserve whitespace)",
      "XMLPARSE(DOCUMENT t PRESERVE WHITESPACE)",
    ),
    {
      _tag: "XmlParseCall",
      expression: column("t"),
      option: "DOCUMENT",
      whitespace: "PRESERVE",
    },
  );
  roundTrip("XMLPARSE(CONTENT t STRIP WHITESPACE)");
  roundTrip("XMLPARSE(CONTENT t)");
  assert.deepEqual(
    roundTrip(
      "xmlserialize(document x as varchar(10) indent)",
      "XMLSERIALIZE(DOCUMENT x AS CHARACTER VARYING(10) INDENT)",
    ),
    {
      _tag: "XmlSerializeCall",
      expression: column("x"),
      indent: true,
      option: "DOCUMENT",
      type: (decode("XMLSERIALIZE(DOCUMENT x AS varchar(10))") as XmlSerializeCall).type,
    },
  );
  assert.equal(
    (roundTrip("XMLSERIALIZE(CONTENT x AS TEXT NO INDENT)") as { indent?: boolean }).indent,
    false,
  );
  assert.match(refused("XMLSERIALIZE(DOCUMENT x AS text[])"), /./);
  assert.match(refused("XMLROOT(x, STANDALONE YES)"), /./);
});

test("XMLEXISTS and IS DOCUMENT", () => {
  for (const mechanism of ["", "BY REF ", "BY VALUE "]) {
    for (const after of ["", " BY REF", " BY VALUE"]) {
      assert.deepEqual(
        roundTrip(`xmlexists('//a' PASSING ${mechanism}x${after})`, "XMLEXISTS('//a' PASSING x)"),
        { _tag: "XmlExistsCall", passing: column("x"), path: text("//a") },
      );
    }
  }
  assert.deepEqual(roundTrip("x IS DOCUMENT"), {
    _tag: "IsDocumentExpression",
    expression: column("x"),
    negated: false,
  });
  assert.equal((roundTrip("x IS NOT DOCUMENT") as { negated?: boolean }).negated, true);
  assert.equal(encode(decode("(a || b) IS DOCUMENT")), "a || b IS DOCUMENT");
});

const table = (source: string): XmlTable =>
  (Effect.runSync(fullQuery.decode(source)).body as SelectCore).from as XmlTable;

test("XMLTABLE reads namespaces, PASSING and every column kind", () => {
  const found = table(
    `SELECT * FROM LATERAL xmltable(xmlnamespaces('u' AS e, DEFAULT 'v'), '/e:r' PASSING BY VALUE x BY REF
      COLUMNS n FOR ORDINALITY, a int PATH '@a' DEFAULT 0 NOT NULL, b text, c text NULL DEFAULT 'z' PATH 'c') AS xt (w)`,
  );
  assert.equal(found._tag, "XmlTable");
  assert.equal(found.lateral, true);
  assert.equal(found.alias, "xt");
  assert.deepEqual(found.columnAliases, ["w"]);
  assert.deepEqual(found.namespaces, [{ name: "e", uri: text("u") }, { uri: text("v") }]);
  assert.deepEqual(found.passing, column("x"));
  assert.deepEqual(
    found.columns.map((one) => one._tag),
    [
      "XmlTableOrdinalityColumn",
      "XmlTableValueColumn",
      "XmlTableValueColumn",
      "XmlTableValueColumn",
    ],
  );
  const [, a, b, c] = found.columns;
  assert.deepEqual((a as { options: unknown }).options, [
    { kind: "PATH", value: text("@a") },
    { kind: "DEFAULT", value: { _tag: "NumericLiteral", value: "0" } },
    { kind: "NOT NULL" },
  ]);
  assert.equal((b as { options?: unknown }).options, undefined);
  assert.deepEqual(
    (c as XmlTableValueColumn).options?.map((option) => option.kind),
    ["NULL", "DEFAULT", "PATH"],
  );
});

test("XMLTABLE is encoded canonically", () => {
  for (const [source, expected] of [
    [
      "SELECT * FROM xmltable('/r/a' PASSING '<r/>' COLUMNS v int PATH '.')",
      "SELECT * FROM XMLTABLE('/r/a' PASSING '<r/>' COLUMNS v INTEGER PATH '.')",
    ],
    [
      "SELECT * FROM s, xmltable(xmlnamespaces('u' AS e, DEFAULT 'v'), '/e:r' PASSING by ref x by value COLUMNS n FOR ORDINALITY, a text PATH '@a' DEFAULT 'none' NOT NULL) xt",
      "SELECT * FROM s, XMLTABLE(XMLNAMESPACES('u' AS e, DEFAULT 'v'), '/e:r' PASSING x COLUMNS n FOR ORDINALITY, a TEXT PATH '@a' DEFAULT 'none' NOT NULL) AS xt",
    ],
  ] as const) {
    const parsed: Query = Effect.runSync(fullQuery.decode(source));
    const printed = Effect.runSync(fullQuery.encode(parsed));
    assert.equal(printed, expected);
    assert.deepEqual(Effect.runSync(fullQuery.decode(printed)), parsed);
    assert.deepEqual(JSON.parse(JSON.stringify(parsed)), parsed);
  }
  const refusal = Effect.runSync(
    Effect.result(fullQuery.decode("SELECT * FROM xmltable('/r' PASSING x)")),
  );
  assert.ok(Result.isFailure(refusal));
});

// Data flow: an XML value is opaque over its reads; a constructor of literals only is a literal
// without a domain, from which no fit is proven.
const structure = `CREATE TABLE t (id integer PRIMARY KEY, c text, d text NOT NULL, x xml);`;
const flow = (sql: string): DataFlow => lastFlow(`${structure}${sql};`);
const valueOf = (written: string, target = "c"): ValueExpression =>
  flow(`UPDATE t SET ${target} = ${written}`).assignments[0]!.value;
const unwrapped = (value: ValueExpression): ValueExpression => {
  let found = value;
  while (found._tag === "Convert") {
    found = found.value;
  }
  return found;
};

test("an XML call over columns assigns an opaque value over its reads", () => {
  for (const sql of [
    "xmlelement(name e, xmlattributes(d), d)::text",
    "xmlforest(d)::text",
    "xmlconcat(x, x)::text",
    "xmlpi(name php, d)::text",
    "xmlroot(x, version '1.0')::text",
    "xmlparse(document d)::text",
    "xmlserialize(document x as text)",
    "xmlexists('//a' PASSING x)::text",
    "(x IS DOCUMENT)::text",
  ]) {
    assert.equal(unwrapped(valueOf(sql))._tag, "Opaque", sql);
  }
});

test("a constructor of literals is a literal without a domain", () => {
  for (const sql of [
    "xmlelement(name e, 'a', 1)::text",
    "xmlconcat('<a/>', '<b/>')::text",
    "xmlpi(name php, 'x')::text",
    "xmlparse(document '<a/>')::text",
    "xmlroot('<a/>', version '1.0', standalone yes)::text",
    "xmlserialize(document '<a/>' as text)",
  ]) {
    const found = unwrapped(valueOf(sql));
    assert.equal(found._tag, "Literal", sql);
    assert.equal((found as { domain?: unknown }).domain, undefined, sql);
  }
});

test("IS DOCUMENT is an opaque condition over its reads", () => {
  const shape = flow("DELETE FROM t WHERE x IS DOCUMENT").rows.shape;
  assert.equal(shape._tag, "Filtered");
  assert.deepEqual((shape as Extract<typeof shape, { _tag: "Filtered" }>).condition, {
    _tag: "OpaqueCondition",
    reads: [{ column: "x", table: { name: "t", schema: "public" } }],
  });
});
