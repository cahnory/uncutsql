// PostgreSQL 18 object kinds outside relations: routines, aggregates, operators, casts, collations,
// conversions, languages, transforms, access methods, text search, triggers, rules, policies,
// extensions, foreign data, publications, subscriptions, statistics, roles, databases,
// tablespaces, privileges, comments and security labels. Forms follow each command's Synopsis in
// https://www.postgresql.org/docs/18/sql-commands.html.
import type { Item, Section } from "../../src/catalog.ts";

const doc = (page: string, anchor?: string) =>
  `https://www.postgresql.org/docs/18/sql-${page}.html${anchor === undefined ? "" : `#${anchor}`}`;

const item = (
  form: string,
  reference: string,
  probes: readonly string[],
  extra: Omit<Item, "form" | "reference" | "probes"> = {},
): Item => ({ form, probes, reference, ...extra });

/** Cluster-wide roles: created by a setup, dropped by the cleanup. */
const roles = (...names: readonly string[]) => ({
  cleanup: names.map((name) => `DROP ROLE IF EXISTS ${name}`).join("; "),
  setup: names.map((name) => `CREATE ROLE ${name}`).join("; "),
});

const owner = roles("cov_obj_owner");
const superOwner = {
  cleanup: "DROP ROLE IF EXISTS cov_obj_super",
  setup: "CREATE ROLE cov_obj_super SUPERUSER",
};
const join = (...parts: readonly (string | undefined)[]) =>
  parts.filter((part) => part !== undefined && part !== "").join(";\n");

// ---------------------------------------------------------------------------------------------
// Functions

const fn = doc("createfunction");
const transforms = join(
  "CREATE FUNCTION obj_from_sql(internal) RETURNS internal LANGUAGE internal IMMUTABLE STRICT AS 'int4recv'",
  "CREATE FUNCTION obj_to_sql(internal) RETURNS int LANGUAGE internal IMMUTABLE STRICT AS 'int4recv'",
  "CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql(internal), TO SQL WITH FUNCTION obj_to_sql(internal))",
);

const createFunction: Section = {
  items: [
    item(
      "CREATE FUNCTION",
      fn,
      [
        "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql AS 'SELECT 1'",
        "CREATE FUNCTION public.obj_f() RETURNS int LANGUAGE sql AS 'SELECT 1'",
      ],
      {
        rejects: [
          "CREATE FUNCTION select() RETURNS int LANGUAGE sql AS 'SELECT 1'",
          "CREATE FUNCTION obj_f RETURNS int LANGUAGE sql AS 'SELECT 1'",
          "CREATE FUNCTION obj_f(a int,) RETURNS int LANGUAGE sql AS 'SELECT 1'",
          "CREATE FUNCTION obj_f() LANGUAGE sql AS 'SELECT 1' RETURNS int",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql AS 'SELECT 1' LANGUAGE sql",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql LANGUAGE plpgsql AS 'SELECT 1'",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql AS 'SELECT 1' AS 'SELECT 2'",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql IMMUTABLE STABLE AS 'SELECT 1'",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql STRICT CALLED ON NULL INPUT AS 'SELECT 1'",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql SECURITY DEFINER SECURITY INVOKER AS 'SELECT 1'",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql PARALLEL SAFE PARALLEL UNSAFE AS 'SELECT 1'",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql COST 1 COST 2 AS 'SELECT 1'",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql SECURITY AS 'SELECT 1'",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql COST AS 'SELECT 1'",
          "CREATE FUNCTION obj_f() RETURNS TABLE () LANGUAGE sql AS 'SELECT 1'",
          "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1 END",
        ],
      },
    ),
    item(
      "CREATE OR REPLACE FUNCTION",
      fn,
      ["CREATE OR REPLACE FUNCTION obj_f() RETURNS int LANGUAGE sql AS 'SELECT 1'"],
      {
        rejects: [
          "CREATE OR REPLACE OR REPLACE FUNCTION obj_f() RETURNS int LANGUAGE sql AS 'SELECT 1'",
          "CREATE OR FUNCTION obj_f() RETURNS int LANGUAGE sql AS 'SELECT 1'",
        ],
      },
    ),
    item("CREATE FUNCTION … ( argtype [, ...] )", fn, [
      "CREATE FUNCTION obj_f(int) RETURNS int LANGUAGE sql AS 'SELECT $1'",
      "CREATE FUNCTION obj_f(int, text) RETURNS int LANGUAGE sql AS 'SELECT $1'",
    ]),
    item("CREATE FUNCTION … ( argname argtype )", fn, [
      "CREATE FUNCTION obj_f(a int) RETURNS int LANGUAGE sql AS 'SELECT a'",
    ]),
    item("CREATE FUNCTION … ( argmode … )", fn, [
      "CREATE FUNCTION obj_f(IN a int) RETURNS int LANGUAGE sql AS 'SELECT a'",
      "CREATE FUNCTION obj_f(IN int) RETURNS int LANGUAGE sql AS 'SELECT $1'",
      "CREATE FUNCTION obj_f(OUT a int) LANGUAGE sql AS 'SELECT 1'",
      "CREATE FUNCTION obj_f(INOUT a int) LANGUAGE sql AS 'SELECT a'",
      "CREATE FUNCTION obj_f(VARIADIC a int[]) RETURNS int LANGUAGE sql AS 'SELECT 1'",
    ]),
    item("CREATE FUNCTION … ( argtype { DEFAULT | = } default_expr )", fn, [
      "CREATE FUNCTION obj_f(a int DEFAULT 1) RETURNS int LANGUAGE sql AS 'SELECT a'",
      "CREATE FUNCTION obj_f(a int = 1) RETURNS int LANGUAGE sql AS 'SELECT a'",
    ]),
    item(
      "CREATE FUNCTION … argtype / rettype table_name.column_name%TYPE",
      fn,
      [
        "CREATE FUNCTION obj_f(a obj_typed.a%TYPE) RETURNS obj_typed.a%TYPE LANGUAGE sql AS 'SELECT a'",
      ],
      { setup: "CREATE TABLE obj_typed (a int)" },
    ),
    item("CREATE FUNCTION … RETURNS SETOF rettype", fn, [
      "CREATE FUNCTION obj_f() RETURNS SETOF int LANGUAGE sql AS 'SELECT 1'",
    ]),
    item("CREATE FUNCTION … RETURNS TABLE ( column_name column_type [, ...] )", fn, [
      "CREATE FUNCTION obj_f() RETURNS TABLE (a int) LANGUAGE sql AS 'SELECT 1'",
      "CREATE FUNCTION obj_f() RETURNS TABLE (a int, b text) LANGUAGE sql AS $$SELECT 1, 'b'$$",
    ]),
    item("CREATE FUNCTION … without RETURNS (OUT parameters)", fn, [
      "CREATE FUNCTION obj_f(OUT a int, OUT b int) LANGUAGE sql AS 'SELECT 1, 2'",
    ]),
    item(
      "CREATE FUNCTION … LANGUAGE lang_name",
      fn,
      [
        "CREATE FUNCTION obj_f() RETURNS int LANGUAGE plpgsql AS 'BEGIN RETURN 1; END'",
        "CREATE FUNCTION obj_f() RETURNS int LANGUAGE 'sql' AS 'SELECT 1'",
      ],
      { note: "The docs allow the language name as a string literal for backward compatibility." },
    ),
    item(
      "CREATE FUNCTION … TRANSFORM { FOR TYPE type_name } [, ...]",
      fn,
      [
        "CREATE FUNCTION obj_f() RETURNS int LANGUAGE plpgsql TRANSFORM FOR TYPE int AS 'BEGIN RETURN 1; END'",
        "CREATE FUNCTION obj_f() RETURNS int LANGUAGE plpgsql TRANSFORM FOR TYPE int, FOR TYPE bigint AS 'BEGIN RETURN 1; END'",
      ],
      {
        setup: join(
          transforms,
          "CREATE FUNCTION obj_from_sql8(internal) RETURNS internal LANGUAGE internal IMMUTABLE STRICT AS 'int8recv'",
          "CREATE FUNCTION obj_to_sql8(internal) RETURNS bigint LANGUAGE internal IMMUTABLE STRICT AS 'int8recv'",
          "CREATE TRANSFORM FOR bigint LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql8(internal), TO SQL WITH FUNCTION obj_to_sql8(internal))",
        ),
      },
    ),
    item("CREATE FUNCTION … WINDOW", fn, [
      "CREATE FUNCTION obj_f() RETURNS bigint LANGUAGE internal WINDOW AS 'window_row_number'",
    ]),
    item("CREATE FUNCTION … { IMMUTABLE | STABLE | VOLATILE }", fn, [
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT 1'",
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql STABLE AS 'SELECT 1'",
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql VOLATILE AS 'SELECT 1'",
    ]),
    item("CREATE FUNCTION … [ NOT ] LEAKPROOF", fn, [
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql LEAKPROOF AS 'SELECT 1'",
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql NOT LEAKPROOF AS 'SELECT 1'",
    ]),
    item("CREATE FUNCTION … { CALLED ON NULL INPUT | RETURNS NULL ON NULL INPUT | STRICT }", fn, [
      "CREATE FUNCTION obj_f(int) RETURNS int LANGUAGE sql CALLED ON NULL INPUT AS 'SELECT 1'",
      "CREATE FUNCTION obj_f(int) RETURNS int LANGUAGE sql RETURNS NULL ON NULL INPUT AS 'SELECT 1'",
      "CREATE FUNCTION obj_f(int) RETURNS int LANGUAGE sql STRICT AS 'SELECT 1'",
    ]),
    item("CREATE FUNCTION … [ EXTERNAL ] SECURITY { INVOKER | DEFINER }", fn, [
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql SECURITY INVOKER AS 'SELECT 1'",
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'",
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql EXTERNAL SECURITY INVOKER AS 'SELECT 1'",
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql EXTERNAL SECURITY DEFINER AS 'SELECT 1'",
    ]),
    item("CREATE FUNCTION … PARALLEL { UNSAFE | RESTRICTED | SAFE }", fn, [
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql PARALLEL UNSAFE AS 'SELECT 1'",
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql PARALLEL RESTRICTED AS 'SELECT 1'",
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql PARALLEL SAFE AS 'SELECT 1'",
    ]),
    item("CREATE FUNCTION … COST execution_cost", fn, [
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql COST 10 AS 'SELECT 1'",
    ]),
    item("CREATE FUNCTION … ROWS result_rows", fn, [
      "CREATE FUNCTION obj_f() RETURNS SETOF int LANGUAGE sql ROWS 10 AS 'SELECT 1'",
    ]),
    item("CREATE FUNCTION … SUPPORT support_function", fn, [
      "CREATE FUNCTION obj_f(text, text) RETURNS boolean LANGUAGE sql SUPPORT textlike_support AS 'SELECT true'",
    ]),
    item(
      "CREATE FUNCTION … SET configuration_parameter { TO value | = value | FROM CURRENT }",
      fn,
      [
        "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql SET work_mem TO '4MB' AS 'SELECT 1'",
        "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql SET work_mem = '4MB' AS 'SELECT 1'",
        "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql SET work_mem FROM CURRENT AS 'SELECT 1'",
      ],
    ),
    item("CREATE FUNCTION … AS 'definition'", fn, [
      "CREATE FUNCTION obj_f() RETURNS int AS 'SELECT 1' LANGUAGE sql",
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql AS $$SELECT 1$$",
    ]),
    item("CREATE FUNCTION … AS 'obj_file', 'link_symbol'", fn, [
      "CREATE FUNCTION obj_f(text) RETURNS text LANGUAGE c STRICT AS '$libdir/dblink', 'dblink_connect'",
    ]),
    item("CREATE FUNCTION … sql_body RETURN expression", fn, [
      "CREATE FUNCTION obj_f(a int) RETURNS int LANGUAGE sql RETURN a + 1",
      "CREATE FUNCTION obj_f(a int) RETURNS int RETURN a + 1",
    ]),
    item("CREATE FUNCTION … sql_body BEGIN ATOMIC … END", fn, [
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END",
      "CREATE FUNCTION obj_f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT 2; END",
      "CREATE FUNCTION obj_f() RETURNS void LANGUAGE sql BEGIN ATOMIC END",
    ]),
    item("CREATE FUNCTION … options in any order", fn, [
      "CREATE FUNCTION obj_f() RETURNS int IMMUTABLE STRICT PARALLEL SAFE COST 1 LANGUAGE sql AS 'SELECT 1'",
    ]),
  ],
  title: "CREATE FUNCTION",
};

// ---------------------------------------------------------------------------------------------
// Procedures

const proc = doc("createprocedure");

const createProcedure: Section = {
  items: [
    item(
      "CREATE PROCEDURE",
      proc,
      [
        "CREATE PROCEDURE obj_p() LANGUAGE sql AS 'SELECT 1'",
        "CREATE PROCEDURE public.obj_p() LANGUAGE sql AS 'SELECT 1'",
      ],
      {
        rejects: [
          "CREATE PROCEDURE obj_p() RETURNS int LANGUAGE sql AS 'SELECT 1'",
          "CREATE PROCEDURE select() LANGUAGE sql AS 'SELECT 1'",
          "CREATE PROCEDURE obj_p LANGUAGE sql AS 'SELECT 1'",
          "CREATE PROCEDURE obj_p(a int,) LANGUAGE sql AS 'SELECT 1'",
          "CREATE PROCEDURE obj_p() LANGUAGE sql LANGUAGE sql AS 'SELECT 1'",
          "CREATE PROCEDURE obj_p() LANGUAGE sql AS 'SELECT 1' AS 'SELECT 2'",
          "CREATE PROCEDURE obj_p() LANGUAGE sql SECURITY DEFINER SECURITY INVOKER AS 'SELECT 1'",
          "CREATE OR REPLACE OR REPLACE PROCEDURE obj_p() LANGUAGE sql AS 'SELECT 1'",
          "CREATE PROCEDURE obj_p() LANGUAGE sql BEGIN ATOMIC SELECT 1 END",
        ],
      },
    ),
    item("CREATE OR REPLACE PROCEDURE", proc, [
      "CREATE OR REPLACE PROCEDURE obj_p() LANGUAGE sql AS 'SELECT 1'",
    ]),
    item("CREATE PROCEDURE … ( [ argmode ] [ argname ] argtype )", proc, [
      "CREATE PROCEDURE obj_p(int) LANGUAGE sql AS 'SELECT 1'",
      "CREATE PROCEDURE obj_p(a int, b text) LANGUAGE sql AS 'SELECT 1'",
      "CREATE PROCEDURE obj_p(IN a int) LANGUAGE sql AS 'SELECT 1'",
      "CREATE PROCEDURE obj_p(OUT a int) LANGUAGE sql AS 'SELECT 1'",
      "CREATE PROCEDURE obj_p(INOUT a int) LANGUAGE sql AS 'SELECT 1'",
      "CREATE PROCEDURE obj_p(VARIADIC a int[]) LANGUAGE sql AS 'SELECT 1'",
    ]),
    item("CREATE PROCEDURE … ( argtype { DEFAULT | = } default_expr )", proc, [
      "CREATE PROCEDURE obj_p(a int DEFAULT 1) LANGUAGE sql AS 'SELECT 1'",
      "CREATE PROCEDURE obj_p(a int = 1) LANGUAGE sql AS 'SELECT 1'",
    ]),
    item(
      "CREATE PROCEDURE … TRANSFORM { FOR TYPE type_name } [, ...]",
      proc,
      ["CREATE PROCEDURE obj_p() LANGUAGE plpgsql TRANSFORM FOR TYPE int AS 'BEGIN END'"],
      { setup: transforms },
    ),
    item("CREATE PROCEDURE … [ EXTERNAL ] SECURITY { INVOKER | DEFINER }", proc, [
      "CREATE PROCEDURE obj_p() LANGUAGE sql SECURITY INVOKER AS 'SELECT 1'",
      "CREATE PROCEDURE obj_p() LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'",
      "CREATE PROCEDURE obj_p() LANGUAGE sql EXTERNAL SECURITY INVOKER AS 'SELECT 1'",
      "CREATE PROCEDURE obj_p() LANGUAGE sql EXTERNAL SECURITY DEFINER AS 'SELECT 1'",
    ]),
    item(
      "CREATE PROCEDURE … SET configuration_parameter { TO value | = value | FROM CURRENT }",
      proc,
      [
        "CREATE PROCEDURE obj_p() LANGUAGE sql SET work_mem TO '4MB' AS 'SELECT 1'",
        "CREATE PROCEDURE obj_p() LANGUAGE sql SET work_mem = '4MB' AS 'SELECT 1'",
        "CREATE PROCEDURE obj_p() LANGUAGE sql SET work_mem FROM CURRENT AS 'SELECT 1'",
      ],
    ),
    item("CREATE PROCEDURE … AS 'definition'", proc, [
      "CREATE PROCEDURE obj_p() AS 'SELECT 1' LANGUAGE sql",
      "CREATE PROCEDURE obj_p() LANGUAGE plpgsql AS $$BEGIN END$$",
    ]),
    item("CREATE PROCEDURE … AS 'obj_file', 'link_symbol'", proc, [
      "CREATE PROCEDURE obj_p(text) LANGUAGE c AS '$libdir/dblink', 'dblink_connect'",
    ]),
    item("CREATE PROCEDURE … sql_body BEGIN ATOMIC … END", proc, [
      "CREATE PROCEDURE obj_p() LANGUAGE sql BEGIN ATOMIC SELECT 1; END",
      "CREATE PROCEDURE obj_p() BEGIN ATOMIC SELECT 1; SELECT 2; END",
    ]),
  ],
  title: "CREATE PROCEDURE",
};

// ---------------------------------------------------------------------------------------------
// ALTER / DROP FUNCTION, PROCEDURE, ROUTINE

const altFn = doc("alterfunction");
const fnSetup = "CREATE FUNCTION obj_fn(a int) RETURNS int LANGUAGE sql AS 'SELECT a'";
const srfSetup = "CREATE FUNCTION obj_srf() RETURNS SETOF int LANGUAGE sql AS 'SELECT 1'";
const extSetup = "CREATE EXTENSION fuzzystrmatch";

const alterFunction: Section = {
  items: [
    item(
      "ALTER FUNCTION name [ ( [ [ argmode ] [ argname ] argtype [, ...] ] ) ]",
      altFn,
      [
        "ALTER FUNCTION obj_fn IMMUTABLE",
        "ALTER FUNCTION obj_fn(int) IMMUTABLE",
        "ALTER FUNCTION obj_fn(a int) IMMUTABLE",
        "ALTER FUNCTION obj_fn(IN a int) IMMUTABLE",
        "ALTER FUNCTION public.obj_fn(IN int) IMMUTABLE",
        "ALTER FUNCTION obj_f0() IMMUTABLE",
      ],
      {
        rejects: [
          "ALTER FUNCTION obj_fn(int)",
          "ALTER FUNCTION select(int) IMMUTABLE",
          "ALTER FUNCTION obj_fn(int,) IMMUTABLE",
          "ALTER FUNCTION obj_fn(int) IMMUTABLE STABLE",
          "ALTER FUNCTION obj_fn(int) STRICT CALLED ON NULL INPUT",
          "ALTER FUNCTION obj_fn(int) SECURITY DEFINER SECURITY INVOKER",
          "ALTER FUNCTION obj_fn(int) PARALLEL SAFE PARALLEL RESTRICTED",
          "ALTER FUNCTION obj_fn(int) COST 1 COST 2",
          "ALTER FUNCTION obj_fn(int) LANGUAGE sql",
          "ALTER FUNCTION obj_fn(int) AS 'SELECT 1'",
          "ALTER FUNCTION obj_fn(int) RETURNS int",
          "ALTER FUNCTION obj_fn(int) WINDOW",
          "ALTER FUNCTION obj_fn(int) IMMUTABLE RESTRICT RESTRICT",
        ],
        setup: join(fnSetup, "CREATE FUNCTION obj_f0() RETURNS int LANGUAGE sql AS 'SELECT 1'"),
      },
    ),
    item(
      "ALTER FUNCTION … { CALLED ON NULL INPUT | RETURNS NULL ON NULL INPUT | STRICT }",
      altFn,
      [
        "ALTER FUNCTION obj_fn(int) CALLED ON NULL INPUT",
        "ALTER FUNCTION obj_fn(int) RETURNS NULL ON NULL INPUT",
        "ALTER FUNCTION obj_fn(int) STRICT",
      ],
      { setup: fnSetup },
    ),
    item(
      "ALTER FUNCTION … { IMMUTABLE | STABLE | VOLATILE }",
      altFn,
      ["ALTER FUNCTION obj_fn(int) STABLE", "ALTER FUNCTION obj_fn(int) VOLATILE"],
      { setup: fnSetup },
    ),
    item(
      "ALTER FUNCTION … [ NOT ] LEAKPROOF",
      altFn,
      ["ALTER FUNCTION obj_fn(int) LEAKPROOF", "ALTER FUNCTION obj_fn(int) NOT LEAKPROOF"],
      { setup: fnSetup },
    ),
    item(
      "ALTER FUNCTION … [ EXTERNAL ] SECURITY { INVOKER | DEFINER }",
      altFn,
      [
        "ALTER FUNCTION obj_fn(int) SECURITY INVOKER",
        "ALTER FUNCTION obj_fn(int) SECURITY DEFINER",
        "ALTER FUNCTION obj_fn(int) EXTERNAL SECURITY INVOKER",
        "ALTER FUNCTION obj_fn(int) EXTERNAL SECURITY DEFINER",
      ],
      { setup: fnSetup },
    ),
    item(
      "ALTER FUNCTION … PARALLEL { UNSAFE | RESTRICTED | SAFE }",
      altFn,
      [
        "ALTER FUNCTION obj_fn(int) PARALLEL UNSAFE",
        "ALTER FUNCTION obj_fn(int) PARALLEL RESTRICTED",
        "ALTER FUNCTION obj_fn(int) PARALLEL SAFE",
      ],
      { setup: fnSetup },
    ),
    item("ALTER FUNCTION … COST execution_cost", altFn, ["ALTER FUNCTION obj_fn(int) COST 5"], {
      setup: fnSetup,
    }),
    item("ALTER FUNCTION … ROWS result_rows", altFn, ["ALTER FUNCTION obj_srf() ROWS 5"], {
      setup: srfSetup,
    }),
    item(
      "ALTER FUNCTION … SUPPORT support_function",
      altFn,
      ["ALTER FUNCTION obj_like(text, text) SUPPORT textlike_support"],
      {
        setup: "CREATE FUNCTION obj_like(text, text) RETURNS boolean LANGUAGE sql AS 'SELECT true'",
      },
    ),
    item(
      "ALTER FUNCTION … SET configuration_parameter { TO | = } { value | DEFAULT }",
      altFn,
      [
        "ALTER FUNCTION obj_fn(int) SET work_mem TO '4MB'",
        "ALTER FUNCTION obj_fn(int) SET work_mem = '4MB'",
        "ALTER FUNCTION obj_fn(int) SET work_mem TO DEFAULT",
        "ALTER FUNCTION obj_fn(int) SET work_mem = DEFAULT",
      ],
      { setup: fnSetup },
    ),
    item(
      "ALTER FUNCTION … SET configuration_parameter FROM CURRENT",
      altFn,
      ["ALTER FUNCTION obj_fn(int) SET work_mem FROM CURRENT"],
      { setup: fnSetup },
    ),
    item(
      "ALTER FUNCTION … RESET { configuration_parameter | ALL }",
      altFn,
      ["ALTER FUNCTION obj_fn(int) RESET work_mem", "ALTER FUNCTION obj_fn(int) RESET ALL"],
      { setup: fnSetup },
    ),
    item(
      "ALTER FUNCTION … action [ ... ] [ RESTRICT ]",
      altFn,
      [
        "ALTER FUNCTION obj_fn(int) IMMUTABLE STRICT COST 2",
        "ALTER FUNCTION obj_fn(int) IMMUTABLE RESTRICT",
      ],
      { setup: fnSetup },
    ),
    item("ALTER FUNCTION … RENAME TO", altFn, ["ALTER FUNCTION obj_fn(int) RENAME TO obj_fn2"], {
      setup: fnSetup,
    }),
    item(
      "ALTER FUNCTION … OWNER TO { new_owner | CURRENT_ROLE | CURRENT_USER | SESSION_USER }",
      altFn,
      [
        "ALTER FUNCTION obj_fn(int) OWNER TO cov_obj_owner",
        "ALTER FUNCTION obj_fn(int) OWNER TO CURRENT_ROLE",
        "ALTER FUNCTION obj_fn(int) OWNER TO CURRENT_USER",
        "ALTER FUNCTION obj_fn(int) OWNER TO SESSION_USER",
      ],
      { cleanup: owner.cleanup, setup: join(fnSetup, owner.setup) },
    ),
    item("ALTER FUNCTION … SET SCHEMA", altFn, ["ALTER FUNCTION obj_fn(int) SET SCHEMA obj_s"], {
      setup: join(fnSetup, "CREATE SCHEMA obj_s"),
    }),
    item(
      "ALTER FUNCTION … [ NO ] DEPENDS ON EXTENSION",
      altFn,
      [
        "ALTER FUNCTION obj_fn(int) DEPENDS ON EXTENSION fuzzystrmatch",
        "ALTER FUNCTION obj_fn(int) NO DEPENDS ON EXTENSION fuzzystrmatch",
      ],
      { setup: join(fnSetup, extSetup) },
    ),
    item(
      "DROP FUNCTION",
      doc("dropfunction"),
      [
        "DROP FUNCTION obj_fn",
        "DROP FUNCTION obj_fn(int)",
        "DROP FUNCTION obj_fn(IN a int)",
        "DROP FUNCTION IF EXISTS obj_fn(int)",
        "DROP FUNCTION obj_fn(int), obj_f0()",
        "DROP FUNCTION obj_fn(int) CASCADE",
        "DROP FUNCTION obj_fn(int) RESTRICT",
      ],
      { setup: join(fnSetup, "CREATE FUNCTION obj_f0() RETURNS int LANGUAGE sql AS 'SELECT 1'") },
    ),
  ],
  title: "ALTER FUNCTION",
};

const altProc = doc("alterprocedure");
const procSetup = "CREATE PROCEDURE obj_pr(a int) LANGUAGE sql AS 'SELECT 1'";

const alterProcedure: Section = {
  items: [
    item(
      "ALTER PROCEDURE name [ ( [ [ argmode ] [ argname ] argtype [, ...] ] ) ]",
      altProc,
      [
        "ALTER PROCEDURE obj_pr SECURITY DEFINER",
        "ALTER PROCEDURE obj_pr(int) SECURITY DEFINER",
        "ALTER PROCEDURE obj_pr(IN a int) SECURITY DEFINER",
      ],
      {
        rejects: [
          "ALTER PROCEDURE obj_pr(int)",
          "ALTER PROCEDURE select(int) SECURITY DEFINER",
          "ALTER PROCEDURE obj_pr(int,) SECURITY DEFINER",
          "ALTER PROCEDURE obj_pr(int) SECURITY DEFINER SECURITY INVOKER",
          "ALTER PROCEDURE obj_pr(int) SECURITY",
          "ALTER PROCEDURE obj_pr(int) LANGUAGE sql",
          "ALTER PROCEDURE obj_pr(int) AS 'SELECT 1'",
          "ALTER PROCEDURE obj_pr(int) RETURNS int",
          "ALTER PROCEDURE obj_pr(int) SECURITY DEFINER RESTRICT RESTRICT",
        ],
        setup: procSetup,
      },
    ),
    item(
      "ALTER PROCEDURE … [ EXTERNAL ] SECURITY { INVOKER | DEFINER }",
      altProc,
      [
        "ALTER PROCEDURE obj_pr(int) SECURITY INVOKER",
        "ALTER PROCEDURE obj_pr(int) EXTERNAL SECURITY INVOKER",
        "ALTER PROCEDURE obj_pr(int) EXTERNAL SECURITY DEFINER",
      ],
      { setup: procSetup },
    ),
    item(
      "ALTER PROCEDURE … SET configuration_parameter { TO | = } { value | DEFAULT }",
      altProc,
      [
        "ALTER PROCEDURE obj_pr(int) SET work_mem TO '4MB'",
        "ALTER PROCEDURE obj_pr(int) SET work_mem = DEFAULT",
      ],
      { setup: procSetup },
    ),
    item(
      "ALTER PROCEDURE … SET configuration_parameter FROM CURRENT",
      altProc,
      ["ALTER PROCEDURE obj_pr(int) SET work_mem FROM CURRENT"],
      { setup: procSetup },
    ),
    item(
      "ALTER PROCEDURE … RESET { configuration_parameter | ALL }",
      altProc,
      ["ALTER PROCEDURE obj_pr(int) RESET work_mem", "ALTER PROCEDURE obj_pr(int) RESET ALL"],
      { setup: procSetup },
    ),
    item(
      "ALTER PROCEDURE … action [ ... ] [ RESTRICT ]",
      altProc,
      ["ALTER PROCEDURE obj_pr(int) SECURITY DEFINER RESET ALL RESTRICT"],
      { setup: procSetup },
    ),
    item(
      "ALTER PROCEDURE … RENAME TO",
      altProc,
      ["ALTER PROCEDURE obj_pr(int) RENAME TO obj_pr2"],
      {
        setup: procSetup,
      },
    ),
    item(
      "ALTER PROCEDURE … OWNER TO",
      altProc,
      [
        "ALTER PROCEDURE obj_pr(int) OWNER TO cov_obj_owner",
        "ALTER PROCEDURE obj_pr(int) OWNER TO CURRENT_USER",
      ],
      { cleanup: owner.cleanup, setup: join(procSetup, owner.setup) },
    ),
    item(
      "ALTER PROCEDURE … SET SCHEMA",
      altProc,
      ["ALTER PROCEDURE obj_pr(int) SET SCHEMA obj_s"],
      {
        setup: join(procSetup, "CREATE SCHEMA obj_s"),
      },
    ),
    item(
      "ALTER PROCEDURE … [ NO ] DEPENDS ON EXTENSION",
      altProc,
      [
        "ALTER PROCEDURE obj_pr(int) DEPENDS ON EXTENSION fuzzystrmatch",
        "ALTER PROCEDURE obj_pr(int) NO DEPENDS ON EXTENSION fuzzystrmatch",
      ],
      { setup: join(procSetup, extSetup) },
    ),
    item(
      "DROP PROCEDURE",
      doc("dropprocedure"),
      [
        "DROP PROCEDURE obj_pr",
        "DROP PROCEDURE obj_pr(int)",
        "DROP PROCEDURE IF EXISTS obj_pr(IN a int)",
        "DROP PROCEDURE obj_pr(int), obj_pr0()",
        "DROP PROCEDURE obj_pr(int) CASCADE",
        "DROP PROCEDURE obj_pr(int) RESTRICT",
      ],
      { setup: join(procSetup, "CREATE PROCEDURE obj_pr0() LANGUAGE sql AS 'SELECT 1'") },
    ),
  ],
  title: "ALTER PROCEDURE",
};

const altRoutine = doc("alterroutine");

const alterRoutine: Section = {
  items: [
    item(
      "ALTER ROUTINE name [ ( [ [ argmode ] [ argname ] argtype [, ...] ] ) ] action",
      altRoutine,
      [
        "ALTER ROUTINE obj_fn IMMUTABLE",
        "ALTER ROUTINE obj_fn(int) STABLE",
        "ALTER ROUTINE obj_fn(IN a int) VOLATILE",
        "ALTER ROUTINE obj_fn(int) LEAKPROOF",
        "ALTER ROUTINE obj_fn(int) NOT LEAKPROOF",
        "ALTER ROUTINE obj_fn(int) SECURITY DEFINER",
        "ALTER ROUTINE obj_fn(int) EXTERNAL SECURITY INVOKER",
        "ALTER ROUTINE obj_fn(int) PARALLEL SAFE",
        "ALTER ROUTINE obj_fn(int) COST 3",
        "ALTER ROUTINE obj_srf() ROWS 3",
        "ALTER ROUTINE obj_fn(int) SET work_mem TO '4MB'",
        "ALTER ROUTINE obj_fn(int) SET work_mem = DEFAULT",
        "ALTER ROUTINE obj_fn(int) SET work_mem FROM CURRENT",
        "ALTER ROUTINE obj_fn(int) RESET work_mem",
        "ALTER ROUTINE obj_fn(int) RESET ALL",
        "ALTER ROUTINE obj_fn(int) IMMUTABLE PARALLEL SAFE RESTRICT",
      ],
      {
        rejects: [
          "ALTER ROUTINE obj_fn(int)",
          "ALTER ROUTINE select(int) IMMUTABLE",
          "ALTER ROUTINE obj_fn(int,) IMMUTABLE",
          "ALTER ROUTINE obj_fn(int) IMMUTABLE VOLATILE",
          "ALTER ROUTINE obj_fn(int) SECURITY DEFINER SECURITY INVOKER",
          "ALTER ROUTINE obj_fn(int) COST 1 COST 2",
          "ALTER ROUTINE obj_fn(int) LANGUAGE sql",
          "ALTER ROUTINE obj_fn(int) AS 'SELECT 1'",
          "ALTER ROUTINE obj_fn(int) RETURNS int",
          "ALTER ROUTINE obj_fn(int) RENAME obj_fn3",
        ],
        setup: join(fnSetup, srfSetup),
      },
    ),
    item(
      "ALTER ROUTINE … RENAME TO",
      altRoutine,
      [
        "ALTER ROUTINE obj_fn(int) RENAME TO obj_fn3",
        "ALTER ROUTINE obj_pr(int) RENAME TO obj_pr3",
      ],
      { setup: join(fnSetup, procSetup) },
    ),
    item(
      "ALTER ROUTINE … OWNER TO",
      altRoutine,
      [
        "ALTER ROUTINE obj_fn(int) OWNER TO cov_obj_owner",
        "ALTER ROUTINE obj_fn(int) OWNER TO SESSION_USER",
      ],
      { cleanup: owner.cleanup, setup: join(fnSetup, owner.setup) },
    ),
    item("ALTER ROUTINE … SET SCHEMA", altRoutine, ["ALTER ROUTINE obj_fn(int) SET SCHEMA obj_s"], {
      setup: join(fnSetup, "CREATE SCHEMA obj_s"),
    }),
    item(
      "ALTER ROUTINE … [ NO ] DEPENDS ON EXTENSION",
      altRoutine,
      [
        "ALTER ROUTINE obj_fn(int) DEPENDS ON EXTENSION fuzzystrmatch",
        "ALTER ROUTINE obj_fn(int) NO DEPENDS ON EXTENSION fuzzystrmatch",
      ],
      { setup: join(fnSetup, extSetup) },
    ),
    item(
      "DROP ROUTINE",
      doc("droproutine"),
      [
        "DROP ROUTINE obj_fn",
        "DROP ROUTINE obj_fn(int)",
        "DROP ROUTINE IF EXISTS obj_fn(IN a int)",
        "DROP ROUTINE obj_fn(int), obj_pr(int)",
        "DROP ROUTINE obj_fn(int) CASCADE",
        "DROP ROUTINE obj_fn(int) RESTRICT",
      ],
      { setup: join(fnSetup, procSetup) },
    ),
  ],
  title: "ALTER ROUTINE",
};

// ---------------------------------------------------------------------------------------------
// Aggregates

const agg = doc("createaggregate");
const aggFinal = "CREATE FUNCTION obj_final(int) RETURNS int LANGUAGE sql AS 'SELECT $1'";
const aggFinalExtra =
  "CREATE FUNCTION obj_final_x(int, int) RETURNS int LANGUAGE sql AS 'SELECT $1'";
const moving = "MSFUNC = int4pl, MINVFUNC = int4mi, MSTYPE = int";

const createAggregate: Section = {
  items: [
    item(
      "CREATE AGGREGATE name ( arg_data_type ) ( SFUNC, STYPE )",
      agg,
      [
        "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int)",
        "CREATE AGGREGATE public.obj_agg(int) (SFUNC = int4pl, STYPE = int)",
        "CREATE AGGREGATE obj_agg(a int) (SFUNC = int4pl, STYPE = int)",
        "CREATE AGGREGATE obj_agg(IN a int) (SFUNC = int4pl, STYPE = int)",
      ],
      {
        rejects: [
          "CREATE AGGREGATE obj_agg(int) ()",
          "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int,)",
          "CREATE AGGREGATE obj_agg(int) SFUNC = int4pl, STYPE = int",
          "CREATE AGGREGATE obj_agg(int) (SFUNC int4pl, STYPE int)",
          "CREATE AGGREGATE obj_agg() (SFUNC = int4pl, STYPE = int)",
          "CREATE AGGREGATE obj_agg(int,) (SFUNC = int4pl, STYPE = int)",
          "CREATE AGGREGATE select(int) (SFUNC = int4pl, STYPE = int)",
          "CREATE AGGREGATE obj_agg (int) (SFUNC = int4pl, STYPE = int) (SFUNC = int4pl)",
          "CREATE OR REPLACE OR REPLACE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int)",
        ],
      },
    ),
    item("CREATE OR REPLACE AGGREGATE", agg, [
      "CREATE OR REPLACE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int)",
    ]),
    item("CREATE AGGREGATE … ( * )", agg, [
      "CREATE AGGREGATE obj_agg(*) (SFUNC = int8inc, STYPE = int8, INITCOND = '0')",
    ]),
    item("CREATE AGGREGATE … SSPACE = state_data_size", agg, [
      "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, SSPACE = 4)",
    ]),
    item(
      "CREATE AGGREGATE … FINALFUNC = ffunc",
      agg,
      ["CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, FINALFUNC = obj_final)"],
      { setup: aggFinal },
    ),
    item(
      "CREATE AGGREGATE … FINALFUNC_EXTRA",
      agg,
      [
        "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, FINALFUNC = obj_final_x, FINALFUNC_EXTRA)",
      ],
      { setup: aggFinalExtra },
    ),
    item(
      "CREATE AGGREGATE … FINALFUNC_MODIFY = { READ_ONLY | SHAREABLE | READ_WRITE }",
      agg,
      [
        "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, FINALFUNC = obj_final, FINALFUNC_MODIFY = READ_ONLY)",
        "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, FINALFUNC = obj_final, FINALFUNC_MODIFY = SHAREABLE)",
        "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, FINALFUNC = obj_final, FINALFUNC_MODIFY = READ_WRITE)",
      ],
      { setup: aggFinal },
    ),
    item("CREATE AGGREGATE … COMBINEFUNC = combinefunc", agg, [
      "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, COMBINEFUNC = int4pl)",
    ]),
    item("CREATE AGGREGATE … SERIALFUNC = serialfunc, DESERIALFUNC = deserialfunc", agg, [
      "CREATE AGGREGATE obj_agg(int8) (SFUNC = int8_avg_accum, STYPE = internal, FINALFUNC = numeric_poly_avg, COMBINEFUNC = int8_avg_combine, SERIALFUNC = int8_avg_serialize, DESERIALFUNC = int8_avg_deserialize)",
    ]),
    item("CREATE AGGREGATE … INITCOND = initial_condition", agg, [
      "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, INITCOND = '0')",
    ]),
    item("CREATE AGGREGATE … MSFUNC, MINVFUNC, MSTYPE (moving aggregate)", agg, [
      `CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, ${moving})`,
    ]),
    item("CREATE AGGREGATE … MSSPACE = mstate_data_size", agg, [
      `CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, ${moving}, MSSPACE = 4)`,
    ]),
    item(
      "CREATE AGGREGATE … MFINALFUNC = mffunc",
      agg,
      [
        `CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, ${moving}, MFINALFUNC = obj_final)`,
      ],
      { setup: aggFinal },
    ),
    item(
      "CREATE AGGREGATE … MFINALFUNC_EXTRA",
      agg,
      [
        `CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, ${moving}, MFINALFUNC = obj_final_x, MFINALFUNC_EXTRA)`,
      ],
      { setup: aggFinalExtra },
    ),
    item(
      "CREATE AGGREGATE … MFINALFUNC_MODIFY = { READ_ONLY | SHAREABLE | READ_WRITE }",
      agg,
      [
        `CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, ${moving}, MFINALFUNC = obj_final, MFINALFUNC_MODIFY = READ_ONLY)`,
        `CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, ${moving}, MFINALFUNC = obj_final, MFINALFUNC_MODIFY = SHAREABLE)`,
        `CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, ${moving}, MFINALFUNC = obj_final, MFINALFUNC_MODIFY = READ_WRITE)`,
      ],
      { setup: aggFinal },
    ),
    item("CREATE AGGREGATE … MINITCOND = minitial_condition", agg, [
      `CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, ${moving}, MINITCOND = '0')`,
    ]),
    item("CREATE AGGREGATE … SORTOP = sort_operator", agg, [
      "CREATE AGGREGATE obj_agg(int) (SFUNC = int4larger, STYPE = int, SORTOP = >)",
    ]),
    item("CREATE AGGREGATE … PARALLEL = { SAFE | RESTRICTED | UNSAFE }", agg, [
      "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, PARALLEL = SAFE)",
      "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, PARALLEL = RESTRICTED)",
      "CREATE AGGREGATE obj_agg(int) (SFUNC = int4pl, STYPE = int, PARALLEL = UNSAFE)",
    ]),
    item("CREATE AGGREGATE … ( [ args ] ORDER BY args ) (ordered-set)", agg, [
      "CREATE AGGREGATE obj_agg(float8 ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA)",
      "CREATE AGGREGATE obj_agg(ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = mode_final, FINALFUNC_EXTRA)",
      "CREATE AGGREGATE obj_agg(IN f float8 ORDER BY IN v anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA, FINALFUNC_MODIFY = SHAREABLE, PARALLEL = SAFE)",
    ]),
    item("CREATE AGGREGATE … HYPOTHETICAL", agg, [
      `CREATE AGGREGATE obj_agg(VARIADIC "any" ORDER BY VARIADIC "any") (SFUNC = ordered_set_transition_multi, STYPE = internal, FINALFUNC = rank_final, FINALFUNC_EXTRA, HYPOTHETICAL)`,
    ]),
    item("CREATE AGGREGATE name ( BASETYPE = base_type, … ) (old syntax)", agg, [
      "CREATE AGGREGATE obj_agg (BASETYPE = int, SFUNC = int4pl, STYPE = int)",
      "CREATE AGGREGATE obj_agg (BASETYPE = int, SFUNC = int4pl, STYPE = int, INITCOND = '0', SORTOP = >)",
    ]),
  ],
  title: "CREATE AGGREGATE",
};

const altAgg = doc("alteraggregate");
const aggSetup = join(
  "CREATE AGGREGATE obj_ag(int) (SFUNC = int4pl, STYPE = int)",
  "CREATE AGGREGATE obj_ag_star(*) (SFUNC = int8inc, STYPE = int8, INITCOND = '0')",
  "CREATE AGGREGATE obj_ag_os(float8 ORDER BY anyelement) (SFUNC = ordered_set_transition, STYPE = internal, FINALFUNC = percentile_disc_final, FINALFUNC_EXTRA)",
);

const alterAggregate: Section = {
  items: [
    item(
      "ALTER AGGREGATE … ( aggregate_signature )",
      altAgg,
      [
        "ALTER AGGREGATE obj_ag(int) RENAME TO obj_ag2",
        "ALTER AGGREGATE obj_ag(IN a int) RENAME TO obj_ag3",
        "ALTER AGGREGATE obj_ag_star(*) RENAME TO obj_ag_star2",
        "ALTER AGGREGATE obj_ag_os(float8 ORDER BY anyelement) RENAME TO obj_ag_os2",
      ],
      {
        rejects: [
          "ALTER AGGREGATE obj_ag RENAME TO obj_ag2",
          "ALTER AGGREGATE obj_ag() RENAME TO obj_ag2",
          "ALTER AGGREGATE obj_ag(int,) RENAME TO obj_ag2",
          "ALTER AGGREGATE obj_ag(int)",
          "ALTER AGGREGATE obj_ag(int) RENAME obj_ag2",
          "ALTER AGGREGATE obj_ag(int) OWNER cov_obj_owner",
          "ALTER AGGREGATE obj_ag(int) SET SCHEMA",
          "ALTER AGGREGATE obj_ag(int) RENAME TO select",
          "ALTER AGGREGATE select(int) RENAME TO obj_ag2",
          "DROP AGGREGATE obj_ag",
          "DROP AGGREGATE obj_ag(int),",
          "DROP AGGREGATE IF EXISTS",
        ],
        setup: aggSetup,
      },
    ),
    item(
      "ALTER AGGREGATE … OWNER TO",
      altAgg,
      [
        "ALTER AGGREGATE obj_ag(int) OWNER TO cov_obj_owner",
        "ALTER AGGREGATE obj_ag(int) OWNER TO CURRENT_ROLE",
      ],
      { cleanup: owner.cleanup, setup: join(aggSetup, owner.setup) },
    ),
    item("ALTER AGGREGATE … SET SCHEMA", altAgg, ["ALTER AGGREGATE obj_ag(int) SET SCHEMA obj_s"], {
      setup: join(aggSetup, "CREATE SCHEMA obj_s"),
    }),
    item(
      "DROP AGGREGATE",
      doc("dropaggregate"),
      [
        "DROP AGGREGATE obj_ag(int)",
        "DROP AGGREGATE IF EXISTS obj_ag(int)",
        "DROP AGGREGATE obj_ag_star(*)",
        "DROP AGGREGATE obj_ag_os(float8 ORDER BY anyelement)",
        "DROP AGGREGATE obj_ag(int), obj_ag_star(*)",
        "DROP AGGREGATE obj_ag(int) CASCADE",
        "DROP AGGREGATE obj_ag(int) RESTRICT",
      ],
      { setup: aggSetup },
    ),
  ],
  title: "ALTER AGGREGATE",
};

// ---------------------------------------------------------------------------------------------
// Operators

const op = doc("createoperator");
const opSetup = join(
  "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)",
  "CREATE OPERATOR !== (FUNCTION = int4ne, LEFTARG = int, RIGHTARG = int)",
  "CREATE OPERATOR !!! (FUNCTION = int4um, RIGHTARG = int)",
);

const operators: Section = {
  items: [
    item(
      "CREATE OPERATOR name ( { FUNCTION | PROCEDURE } = function_name, … )",
      op,
      [
        "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)",
        "CREATE OPERATOR === (PROCEDURE = int4eq, LEFTARG = int, RIGHTARG = int)",
        "CREATE OPERATOR public.=== (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)",
      ],
      {
        rejects: [
          "CREATE OPERATOR === ()",
          "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int,)",
          "CREATE OPERATOR === FUNCTION = int4eq",
          "CREATE OPERATOR === (FUNCTION int4eq, LEFTARG = int)",
          "CREATE OPERATOR select (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)",
          "CREATE OPERATOR IF NOT EXISTS === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)",
          "CREATE OR REPLACE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)",
        ],
      },
    ),
    item("CREATE OPERATOR … RIGHTARG only (prefix operator)", op, [
      "CREATE OPERATOR !!! (FUNCTION = int4um, RIGHTARG = int)",
    ]),
    item("CREATE OPERATOR … COMMUTATOR = com_op", op, [
      "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int, COMMUTATOR = ===)",
      "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int, COMMUTATOR = OPERATOR(public.===))",
    ]),
    item("CREATE OPERATOR … NEGATOR = neg_op", op, [
      "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int, NEGATOR = !==)",
    ]),
    item("CREATE OPERATOR … RESTRICT = res_proc", op, [
      "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int, RESTRICT = eqsel)",
    ]),
    item("CREATE OPERATOR … JOIN = join_proc", op, [
      "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int, JOIN = eqjoinsel)",
    ]),
    item("CREATE OPERATOR … HASHES", op, [
      "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int, HASHES)",
    ]),
    item("CREATE OPERATOR … MERGES", op, [
      "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int, MERGES)",
    ]),
    item(
      "ALTER OPERATOR … OWNER TO",
      doc("alteroperator"),
      [
        "ALTER OPERATOR ===(int, int) OWNER TO cov_obj_owner",
        "ALTER OPERATOR ===(int, int) OWNER TO CURRENT_USER",
        "ALTER OPERATOR !!!(NONE, int) OWNER TO SESSION_USER",
      ],
      { cleanup: owner.cleanup, setup: join(opSetup, owner.setup) },
    ),
    item(
      "ALTER OPERATOR … SET SCHEMA",
      doc("alteroperator"),
      [
        "ALTER OPERATOR ===(int, int) SET SCHEMA obj_s",
        "ALTER OPERATOR public.===(int, int) SET SCHEMA obj_s",
      ],
      { setup: join(opSetup, "CREATE SCHEMA obj_s") },
    ),
    item(
      "ALTER OPERATOR … SET ( option [, ...] )",
      doc("alteroperator"),
      [
        "ALTER OPERATOR ===(int, int) SET (RESTRICT = eqsel)",
        "ALTER OPERATOR ===(int, int) SET (RESTRICT = NONE)",
        "ALTER OPERATOR ===(int, int) SET (JOIN = eqjoinsel)",
        "ALTER OPERATOR ===(int, int) SET (JOIN = NONE)",
        "ALTER OPERATOR ===(int, int) SET (COMMUTATOR = ===)",
        "ALTER OPERATOR ===(int, int) SET (NEGATOR = !==)",
        "ALTER OPERATOR ===(int, int) SET (HASHES)",
        "ALTER OPERATOR ===(int, int) SET (MERGES)",
        "ALTER OPERATOR ===(int, int) SET (RESTRICT = eqsel, JOIN = eqjoinsel)",
      ],
      {
        rejects: [
          "ALTER OPERATOR ===(int, int) SET ()",
          "ALTER OPERATOR ===(int, int) SET (RESTRICT = eqsel,)",
          "ALTER OPERATOR ===(int, int) SET RESTRICT = eqsel",
          "ALTER OPERATOR ===(int, int) SET (RESTRICT eqsel)",
        ],
        setup: opSetup,
      },
    ),
    item(
      "DROP OPERATOR",
      doc("dropoperator"),
      [
        "DROP OPERATOR ===(int, int)",
        "DROP OPERATOR IF EXISTS ===(int, int)",
        "DROP OPERATOR !!!(NONE, int)",
        "DROP OPERATOR ===(int, int), !==(int, int)",
        "DROP OPERATOR ===(int, int) CASCADE",
        "DROP OPERATOR ===(int, int) RESTRICT",
      ],
      {
        rejects: [
          "DROP OPERATOR ===(int, NONE)",
          "DROP OPERATOR ===(int)",
          "DROP OPERATOR ===()",
          "DROP OPERATOR ===(int, int),",
          "DROP OPERATOR ===(int, int) CASCADE RESTRICT",
          "DROP OPERATOR select(int, int)",
          "DROP OPERATOR ===",
        ],
        setup: opSetup,
      },
    ),
  ],
  title: "OPERATOR",
};

// ---------------------------------------------------------------------------------------------
// Operator classes and families

const opc = doc("createopclass");
const altOpf = doc("alteropfamily");
const opcSetup = "CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS OPERATOR 1 <";
const opfSetup = "CREATE OPERATOR FAMILY obj_opf USING btree";

const operatorClasses: Section = {
  items: [
    item(
      "CREATE OPERATOR CLASS … OPERATOR strategy_number operator_name",
      opc,
      [
        "CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS OPERATOR 1 <",
        "CREATE OPERATOR CLASS public.obj_opc FOR TYPE int USING btree AS OPERATOR 1 <, OPERATOR 5 >",
      ],
      {
        rejects: [
          "CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree",
          "CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS",
          "CREATE OPERATOR CLASS obj_opc USING btree AS OPERATOR 1 <",
          "CREATE OPERATOR CLASS obj_opc FOR TYPE int AS OPERATOR 1 <",
          "CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS OPERATOR 1 <,",
          "CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS OPERATOR <",
          "CREATE OPERATOR CLASS select FOR TYPE int USING btree AS OPERATOR 1 <",
          "CREATE OPERATOR CLASS obj_opc FOR int USING btree AS OPERATOR 1 <",
        ],
      },
    ),
    item(
      "CREATE OPERATOR CLASS … DEFAULT",
      opc,
      [
        "CREATE OPERATOR CLASS obj_opc DEFAULT FOR TYPE point USING btree AS FUNCTION 1 obj_pcmp(point, point)",
      ],
      {
        setup:
          "CREATE FUNCTION obj_pcmp(point, point) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT 0'",
      },
    ),
    item(
      "CREATE OPERATOR CLASS … FAMILY family_name",
      opc,
      ["CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree FAMILY obj_opf AS OPERATOR 1 <"],
      { setup: opfSetup },
    ),
    item("CREATE OPERATOR CLASS … OPERATOR … ( op_type, op_type )", opc, [
      "CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS OPERATOR 1 < (int, int)",
    ]),
    item("CREATE OPERATOR CLASS … OPERATOR … FOR SEARCH | FOR ORDER BY sort_family_name", opc, [
      "CREATE OPERATOR CLASS obj_opc FOR TYPE point USING gist AS OPERATOR 1 << FOR SEARCH",
      "CREATE OPERATOR CLASS obj_opc FOR TYPE point USING gist AS OPERATOR 15 <-> (point, point) FOR ORDER BY float_ops",
    ]),
    item(
      "CREATE OPERATOR CLASS … FUNCTION support_number [ ( op_type [, op_type ] ) ] function_name ( argument_type [, ...] )",
      opc,
      [
        "CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS FUNCTION 1 btint4cmp(int, int)",
        "CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS FUNCTION 1 (int, int) btint4cmp(int, int)",
        "CREATE OPERATOR CLASS obj_opc FOR TYPE int USING btree AS FUNCTION 1 (int) btint4cmp(int, int)",
      ],
    ),
    item("CREATE OPERATOR CLASS … STORAGE storage_type", opc, [
      "CREATE OPERATOR CLASS obj_opc FOR TYPE point USING gist AS STORAGE box",
    ]),
    item(
      "ALTER OPERATOR CLASS … RENAME TO",
      doc("alteropclass"),
      ["ALTER OPERATOR CLASS obj_opc USING btree RENAME TO obj_opc2"],
      { setup: opcSetup },
    ),
    item(
      "ALTER OPERATOR CLASS … OWNER TO",
      doc("alteropclass"),
      [
        "ALTER OPERATOR CLASS obj_opc USING btree OWNER TO cov_obj_owner",
        "ALTER OPERATOR CLASS obj_opc USING btree OWNER TO CURRENT_USER",
      ],
      { cleanup: owner.cleanup, setup: join(opcSetup, owner.setup) },
    ),
    item(
      "ALTER OPERATOR CLASS … SET SCHEMA",
      doc("alteropclass"),
      ["ALTER OPERATOR CLASS obj_opc USING btree SET SCHEMA obj_s"],
      { setup: join(opcSetup, "CREATE SCHEMA obj_s") },
    ),
    item(
      "DROP OPERATOR CLASS",
      doc("dropopclass"),
      [
        "DROP OPERATOR CLASS obj_opc USING btree",
        "DROP OPERATOR CLASS IF EXISTS obj_opc USING btree",
        "DROP OPERATOR CLASS obj_opc USING btree CASCADE",
        "DROP OPERATOR CLASS obj_opc USING btree RESTRICT",
      ],
      {
        rejects: [
          "DROP OPERATOR CLASS obj_opc",
          "DROP OPERATOR CLASS obj_opc USING",
          "DROP OPERATOR CLASS USING btree",
          "DROP OPERATOR CLASS obj_opc USING btree CASCADE RESTRICT",
          "DROP OPERATOR CLASS obj_opc, obj_opc2 USING btree",
        ],
        setup: opcSetup,
      },
    ),
    item("CREATE OPERATOR FAMILY", doc("createopfamily"), [
      "CREATE OPERATOR FAMILY obj_opf USING btree",
      "CREATE OPERATOR FAMILY public.obj_opf USING hash",
    ]),
    item(
      "ALTER OPERATOR FAMILY … ADD OPERATOR strategy_number operator_name ( op_type, op_type )",
      altOpf,
      [
        "ALTER OPERATOR FAMILY obj_opf USING btree ADD OPERATOR 1 < (int, int)",
        "ALTER OPERATOR FAMILY obj_opf USING btree ADD OPERATOR 1 < (int, int), OPERATOR 5 > (int, int)",
      ],
      { setup: opfSetup },
    ),
    item(
      "ALTER OPERATOR FAMILY … ADD OPERATOR … FOR SEARCH | FOR ORDER BY sort_family_name",
      altOpf,
      [
        "ALTER OPERATOR FAMILY obj_opf USING gist ADD OPERATOR 1 << (point, point) FOR SEARCH",
        "ALTER OPERATOR FAMILY obj_opf USING gist ADD OPERATOR 15 <-> (point, point) FOR ORDER BY float_ops",
      ],
      { setup: "CREATE OPERATOR FAMILY obj_opf USING gist" },
    ),
    item(
      "ALTER OPERATOR FAMILY … ADD FUNCTION support_number [ ( op_type [, op_type ] ) ] function_name [ ( argument_type [, ...] ) ]",
      altOpf,
      [
        "ALTER OPERATOR FAMILY obj_opf USING btree ADD FUNCTION 1 (int, int) btint4cmp(int, int)",
        "ALTER OPERATOR FAMILY obj_opf USING btree ADD FUNCTION 1 (int, int) btint4cmp",
        "ALTER OPERATOR FAMILY obj_opf USING btree ADD FUNCTION 1 btint4cmp(int, int)",
      ],
      { setup: opfSetup },
    ),
    item(
      "ALTER OPERATOR FAMILY … DROP { OPERATOR | FUNCTION } … ( op_type [, op_type ] )",
      altOpf,
      [
        "ALTER OPERATOR FAMILY obj_opf USING btree DROP OPERATOR 1 (int, int)",
        "ALTER OPERATOR FAMILY obj_opf USING btree DROP OPERATOR 1 (int)",
        "ALTER OPERATOR FAMILY obj_opf USING btree DROP FUNCTION 1 (int, int)",
        "ALTER OPERATOR FAMILY obj_opf USING btree DROP OPERATOR 1 (int, int), FUNCTION 1 (int, int)",
      ],
      {
        setup: join(
          opfSetup,
          "ALTER OPERATOR FAMILY obj_opf USING btree ADD OPERATOR 1 < (int, int), FUNCTION 1 (int, int) btint4cmp(int, int)",
        ),
      },
    ),
    item(
      "ALTER OPERATOR FAMILY … RENAME TO",
      altOpf,
      ["ALTER OPERATOR FAMILY obj_opf USING btree RENAME TO obj_opf2"],
      { setup: opfSetup },
    ),
    item(
      "ALTER OPERATOR FAMILY … OWNER TO",
      altOpf,
      [
        "ALTER OPERATOR FAMILY obj_opf USING btree OWNER TO cov_obj_owner",
        "ALTER OPERATOR FAMILY obj_opf USING btree OWNER TO SESSION_USER",
      ],
      { cleanup: owner.cleanup, setup: join(opfSetup, owner.setup) },
    ),
    item(
      "ALTER OPERATOR FAMILY … SET SCHEMA",
      altOpf,
      ["ALTER OPERATOR FAMILY obj_opf USING btree SET SCHEMA obj_s"],
      { setup: join(opfSetup, "CREATE SCHEMA obj_s") },
    ),
    item(
      "DROP OPERATOR FAMILY",
      doc("dropopfamily"),
      [
        "DROP OPERATOR FAMILY obj_opf USING btree",
        "DROP OPERATOR FAMILY IF EXISTS obj_opf USING btree",
        "DROP OPERATOR FAMILY obj_opf USING btree CASCADE",
        "DROP OPERATOR FAMILY obj_opf USING btree RESTRICT",
      ],
      {
        rejects: [
          "DROP OPERATOR FAMILY obj_opf",
          "DROP OPERATOR FAMILY obj_opf USING btree CASCADE RESTRICT",
          "DROP OPERATOR FAMILY obj_opf USING btree,",
          "CREATE OPERATOR FAMILY obj_opf",
          "CREATE OPERATOR FAMILY select USING btree",
        ],
        setup: opfSetup,
      },
    ),
  ],
  title: "OPERATOR CLASS and OPERATOR FAMILY",
};

// ---------------------------------------------------------------------------------------------
// Casts

const cast = doc("createcast");
const castTypes = join(
  "CREATE TYPE obj_enum AS ENUM ('a')",
  "CREATE TYPE obj_int4",
  "CREATE FUNCTION obj_int4_in(cstring) RETURNS obj_int4 LANGUAGE internal IMMUTABLE STRICT AS 'int4in'",
  "CREATE FUNCTION obj_int4_out(obj_int4) RETURNS cstring LANGUAGE internal IMMUTABLE STRICT AS 'int4out'",
  "CREATE TYPE obj_int4 (INPUT = obj_int4_in, OUTPUT = obj_int4_out, LIKE = int4)",
  "CREATE FUNCTION obj_enum_int(obj_enum) RETURNS int LANGUAGE sql AS 'SELECT 1'",
);

const casts: Section = {
  items: [
    item(
      "CREATE CAST … WITH FUNCTION function_name [ ( argument_type [, ...] ) ]",
      cast,
      [
        "CREATE CAST (obj_enum AS int) WITH FUNCTION obj_enum_int(obj_enum)",
        "CREATE CAST (obj_enum AS int) WITH FUNCTION obj_enum_int",
      ],
      { setup: castTypes },
    ),
    item(
      "CREATE CAST … WITHOUT FUNCTION",
      cast,
      ["CREATE CAST (obj_int4 AS int) WITHOUT FUNCTION"],
      {
        setup: castTypes,
      },
    ),
    item("CREATE CAST … WITH INOUT", cast, ["CREATE CAST (obj_enum AS int) WITH INOUT"], {
      rejects: [
        "CREATE CAST (obj_enum AS int)",
        "CREATE CAST (obj_enum AS int) WITH FUNCTION obj_enum_int(obj_enum) WITHOUT FUNCTION",
        "CREATE CAST (obj_enum AS int) WITH FUNCTION obj_enum_int(obj_enum) WITH INOUT",
        "CREATE CAST (obj_enum AS int) WITH FUNCTION",
        "CREATE CAST (obj_enum AS int) WITHOUT INOUT",
        "CREATE CAST (obj_enum int) WITH INOUT",
        "CREATE CAST (obj_enum AS) WITH INOUT",
        "CREATE CAST obj_enum AS int WITH INOUT",
        "CREATE CAST (obj_enum AS int, text) WITH INOUT",
        "CREATE CAST IF NOT EXISTS (obj_enum AS int) WITH INOUT",
        "CREATE OR REPLACE CAST (obj_enum AS int) WITH INOUT",
      ],
      setup: castTypes,
    }),
    item(
      "CREATE CAST … AS ASSIGNMENT | AS IMPLICIT",
      cast,
      [
        "CREATE CAST (obj_enum AS int) WITH FUNCTION obj_enum_int(obj_enum) AS ASSIGNMENT",
        "CREATE CAST (obj_enum AS int) WITH FUNCTION obj_enum_int(obj_enum) AS IMPLICIT",
        "CREATE CAST (obj_int4 AS int) WITHOUT FUNCTION AS IMPLICIT",
        "CREATE CAST (obj_enum AS int) WITH INOUT AS ASSIGNMENT",
      ],
      {
        rejects: [
          "CREATE CAST (obj_enum AS int) WITH FUNCTION obj_enum_int(obj_enum) AS ASSIGNMENT AS IMPLICIT",
          "CREATE CAST (obj_enum AS int) WITH FUNCTION obj_enum_int(obj_enum) AS IMPLICIT AS IMPLICIT",
          "CREATE CAST (obj_enum AS int) WITH INOUT AS EXPLICIT",
          "CREATE CAST (obj_enum AS int) WITH INOUT AS",
          "CREATE CAST (obj_enum AS int) WITH INOUT ASSIGNMENT",
          "CREATE CAST (obj_enum AS int) AS IMPLICIT WITH INOUT",
          "CREATE CAST (obj_int4 AS int) WITHOUT FUNCTION AS ASSIGNMENT AS IMPLICIT",
        ],
        setup: castTypes,
      },
    ),
    item(
      "DROP CAST",
      doc("dropcast"),
      [
        "DROP CAST (obj_enum AS int)",
        "DROP CAST IF EXISTS (obj_enum AS int)",
        "DROP CAST (obj_enum AS int) CASCADE",
        "DROP CAST (obj_enum AS int) RESTRICT",
      ],
      {
        rejects: [
          "DROP CAST obj_enum AS int",
          "DROP CAST (obj_enum, int)",
          "DROP CAST (obj_enum AS int) CASCADE RESTRICT",
          "DROP CAST (obj_enum AS int),",
          "DROP CAST (obj_enum AS int), (int AS text)",
          "DROP CAST (obj_enum AS)",
        ],
        setup: join(castTypes, "CREATE CAST (obj_enum AS int) WITH INOUT"),
      },
    ),
  ],
  title: "CAST",
};

// ---------------------------------------------------------------------------------------------
// Collations

const coll = doc("createcollation");
const collSetup = `CREATE COLLATION obj_coll FROM "C"`;

const collations: Section = {
  items: [
    item(
      "CREATE COLLATION name ( LOCALE = locale )",
      coll,
      [
        "CREATE COLLATION obj_coll (LOCALE = 'C')",
        "CREATE COLLATION public.obj_coll (LOCALE = 'C')",
      ],
      {
        rejects: [
          "CREATE COLLATION obj_coll ()",
          "CREATE COLLATION obj_coll (LOCALE = 'C',)",
          "CREATE COLLATION obj_coll (LOCALE 'C')",
          "CREATE COLLATION obj_coll LOCALE = 'C'",
          "CREATE COLLATION obj_coll",
        ],
      },
    ),
    item("CREATE COLLATION IF NOT EXISTS", coll, [
      "CREATE COLLATION IF NOT EXISTS obj_coll (LOCALE = 'C')",
      `CREATE COLLATION IF NOT EXISTS obj_coll FROM "C"`,
    ]),
    item("CREATE COLLATION … LC_COLLATE = lc_collate, LC_CTYPE = lc_ctype", coll, [
      "CREATE COLLATION obj_coll (LC_COLLATE = 'C', LC_CTYPE = 'C')",
    ]),
    item("CREATE COLLATION … PROVIDER = provider", coll, [
      "CREATE COLLATION obj_coll (PROVIDER = icu, LOCALE = 'und')",
      "CREATE COLLATION obj_coll (PROVIDER = libc, LOCALE = 'C')",
      "CREATE COLLATION obj_coll (PROVIDER = builtin, LOCALE = 'C.UTF-8')",
    ]),
    item("CREATE COLLATION … DETERMINISTIC = boolean", coll, [
      "CREATE COLLATION obj_coll (PROVIDER = icu, LOCALE = 'und-u-ks-level2', DETERMINISTIC = false)",
    ]),
    item("CREATE COLLATION … RULES = rules", coll, [
      "CREATE COLLATION obj_coll (PROVIDER = icu, LOCALE = 'und', RULES = '&a < g')",
    ]),
    item("CREATE COLLATION … VERSION = version", coll, [
      "CREATE COLLATION obj_coll (PROVIDER = icu, LOCALE = 'und', VERSION = '1')",
    ]),
    item(
      "CREATE COLLATION … FROM existing_collation",
      coll,
      [`CREATE COLLATION obj_coll FROM "C"`, `CREATE COLLATION obj_coll FROM pg_catalog."POSIX"`],
      {
        rejects: [
          `CREATE COLLATION obj_coll FROM`,
          `CREATE COLLATION obj_coll FROM "C" (LOCALE = 'C')`,
          `CREATE COLLATION obj_coll FROM "C", "POSIX"`,
          `CREATE COLLATION IF NOT EXISTS FROM "C"`,
        ],
      },
    ),
    item(
      "ALTER COLLATION … REFRESH VERSION",
      doc("altercollation"),
      ["ALTER COLLATION obj_coll REFRESH VERSION"],
      {
        rejects: ["ALTER COLLATION obj_coll REFRESH", "ALTER COLLATION obj_coll VERSION"],
        setup: "CREATE COLLATION obj_coll (PROVIDER = icu, LOCALE = 'und')",
      },
    ),
    item(
      "ALTER COLLATION … RENAME TO",
      doc("altercollation"),
      ["ALTER COLLATION obj_coll RENAME TO obj_coll2"],
      {
        rejects: [
          "ALTER COLLATION obj_coll RENAME obj_coll2",
          "ALTER COLLATION obj_coll RENAME TO",
          "ALTER COLLATION obj_coll RENAME TO obj_coll2, obj_coll3",
        ],
        setup: collSetup,
      },
    ),
    item(
      "ALTER COLLATION … OWNER TO",
      doc("altercollation"),
      [
        "ALTER COLLATION obj_coll OWNER TO cov_obj_owner",
        "ALTER COLLATION obj_coll OWNER TO CURRENT_ROLE",
      ],
      { cleanup: owner.cleanup, setup: join(collSetup, owner.setup) },
    ),
    item(
      "ALTER COLLATION … SET SCHEMA",
      doc("altercollation"),
      ["ALTER COLLATION obj_coll SET SCHEMA obj_s"],
      {
        setup: join(collSetup, "CREATE SCHEMA obj_s"),
      },
    ),
    item(
      "DROP COLLATION",
      doc("dropcollation"),
      [
        "DROP COLLATION obj_coll",
        "DROP COLLATION IF EXISTS obj_coll",
        "DROP COLLATION obj_coll CASCADE",
        "DROP COLLATION obj_coll RESTRICT",
      ],
      {
        rejects: [
          "DROP COLLATION",
          "DROP COLLATION obj_coll,",
          "DROP COLLATION obj_coll CASCADE RESTRICT",
          "DROP COLLATION IF obj_coll",
        ],
        setup: collSetup,
      },
    ),
  ],
  title: "COLLATION",
};

// ---------------------------------------------------------------------------------------------
// Conversions

const convSetup = "CREATE CONVERSION obj_conv FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8";

const conversions: Section = {
  items: [
    item(
      "CREATE CONVERSION",
      doc("createconversion"),
      [
        "CREATE CONVERSION obj_conv FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8",
        "CREATE CONVERSION public.obj_conv FOR 'LATIN1' TO 'UTF8' FROM pg_catalog.iso8859_1_to_utf8",
      ],
      {
        rejects: [
          "CREATE CONVERSION obj_conv FOR 'LATIN1' TO 'UTF8'",
          "CREATE CONVERSION obj_conv TO 'UTF8' FROM iso8859_1_to_utf8",
          "CREATE CONVERSION obj_conv FOR 'LATIN1' FROM iso8859_1_to_utf8",
          "CREATE CONVERSION obj_conv FOR LATIN1 TO UTF8 FROM iso8859_1_to_utf8",
          "CREATE CONVERSION obj_conv FOR 'LATIN1' TO 'UTF8' FROM",
          "CREATE CONVERSION obj_conv FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8,",
          "CREATE CONVERSION select FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8",
          "CREATE CONVERSION obj_conv FROM iso8859_1_to_utf8 FOR 'LATIN1' TO 'UTF8'",
          "CREATE CONVERSION IF NOT EXISTS obj_conv FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8",
          "CREATE OR REPLACE CONVERSION obj_conv FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8",
        ],
      },
    ),
    item("CREATE DEFAULT CONVERSION", doc("createconversion"), [
      "CREATE DEFAULT CONVERSION obj_conv FOR 'LATIN1' TO 'UTF8' FROM iso8859_1_to_utf8",
    ]),
    item(
      "ALTER CONVERSION … RENAME TO",
      doc("alterconversion"),
      ["ALTER CONVERSION obj_conv RENAME TO obj_conv2"],
      {
        setup: convSetup,
      },
    ),
    item(
      "ALTER CONVERSION … OWNER TO",
      doc("alterconversion"),
      [
        "ALTER CONVERSION obj_conv OWNER TO cov_obj_owner",
        "ALTER CONVERSION obj_conv OWNER TO CURRENT_USER",
      ],
      { cleanup: owner.cleanup, setup: join(convSetup, owner.setup) },
    ),
    item(
      "ALTER CONVERSION … SET SCHEMA",
      doc("alterconversion"),
      ["ALTER CONVERSION obj_conv SET SCHEMA obj_s"],
      {
        setup: join(convSetup, "CREATE SCHEMA obj_s"),
      },
    ),
    item(
      "DROP CONVERSION",
      doc("dropconversion"),
      [
        "DROP CONVERSION obj_conv",
        "DROP CONVERSION IF EXISTS obj_conv",
        "DROP CONVERSION obj_conv CASCADE",
        "DROP CONVERSION obj_conv RESTRICT",
      ],
      {
        rejects: [
          "DROP CONVERSION obj_conv CASCADE RESTRICT",
          "DROP CONVERSION",
          "DROP CONVERSION obj_conv,",
          "DROP DEFAULT CONVERSION obj_conv",
        ],
        setup: convSetup,
      },
    ),
  ],
  title: "CONVERSION",
};

// ---------------------------------------------------------------------------------------------
// Languages

const lang = doc("createlanguage");
const langSetup = "CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler";

const languages: Section = {
  items: [
    item(
      "CREATE LANGUAGE … HANDLER call_handler",
      lang,
      [
        "CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler",
        "CREATE LANGUAGE obj_lang HANDLER pg_catalog.plpgsql_call_handler",
      ],
      {
        rejects: [
          "CREATE LANGUAGE obj_lang HANDLER",
          "CREATE LANGUAGE obj_lang INLINE plpgsql_inline_handler",
          "CREATE LANGUAGE obj_lang VALIDATOR plpgsql_validator",
          "CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler INLINE",
          "CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler VALIDATOR",
          "CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler VALIDATOR plpgsql_validator INLINE plpgsql_inline_handler",
          "CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler HANDLER plpgsql_call_handler",
          "CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler,",
          "CREATE LANGUAGE select HANDLER plpgsql_call_handler",
          "CREATE TRUSTED OR REPLACE LANGUAGE obj_lang HANDLER plpgsql_call_handler",
          "CREATE LANGUAGE IF NOT EXISTS obj_lang HANDLER plpgsql_call_handler",
        ],
      },
    ),
    item("CREATE LANGUAGE … INLINE inline_handler", lang, [
      "CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler INLINE plpgsql_inline_handler",
    ]),
    item("CREATE LANGUAGE … VALIDATOR valfunction", lang, [
      "CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler VALIDATOR plpgsql_validator",
      "CREATE LANGUAGE obj_lang HANDLER plpgsql_call_handler INLINE plpgsql_inline_handler VALIDATOR plpgsql_validator",
    ]),
    item("CREATE [ OR REPLACE ] [ TRUSTED ] [ PROCEDURAL ] LANGUAGE", lang, [
      "CREATE OR REPLACE LANGUAGE obj_lang HANDLER plpgsql_call_handler",
      "CREATE TRUSTED LANGUAGE obj_lang HANDLER plpgsql_call_handler",
      "CREATE PROCEDURAL LANGUAGE obj_lang HANDLER plpgsql_call_handler",
      "CREATE OR REPLACE TRUSTED PROCEDURAL LANGUAGE obj_lang HANDLER plpgsql_call_handler",
    ]),
    item("CREATE LANGUAGE name (without HANDLER)", lang, ["CREATE LANGUAGE plpgsql"], {
      setup: "DROP EXTENSION plpgsql",
    }),
    item(
      "ALTER [ PROCEDURAL ] LANGUAGE … RENAME TO",
      doc("alterlanguage"),
      [
        "ALTER LANGUAGE obj_lang RENAME TO obj_lang2",
        "ALTER PROCEDURAL LANGUAGE obj_lang RENAME TO obj_lang2",
      ],
      { setup: langSetup },
    ),
    item(
      "ALTER [ PROCEDURAL ] LANGUAGE … OWNER TO",
      doc("alterlanguage"),
      [
        "ALTER LANGUAGE obj_lang OWNER TO cov_obj_owner",
        "ALTER PROCEDURAL LANGUAGE obj_lang OWNER TO CURRENT_USER",
      ],
      { cleanup: owner.cleanup, setup: join(langSetup, owner.setup) },
    ),
    item(
      "DROP [ PROCEDURAL ] LANGUAGE",
      doc("droplanguage"),
      [
        "DROP LANGUAGE obj_lang",
        "DROP PROCEDURAL LANGUAGE obj_lang",
        "DROP LANGUAGE IF EXISTS obj_lang",
        "DROP LANGUAGE obj_lang CASCADE",
        "DROP LANGUAGE obj_lang RESTRICT",
      ],
      {
        rejects: [
          "DROP LANGUAGE obj_lang CASCADE RESTRICT",
          "DROP LANGUAGE",
          "DROP PROCEDURAL obj_lang",
          "DROP LANGUAGE obj_lang,",
          "DROP TRUSTED LANGUAGE obj_lang",
        ],
        setup: langSetup,
      },
    ),
  ],
  title: "LANGUAGE",
};

// ---------------------------------------------------------------------------------------------
// Transforms

const transformFunctions = join(
  "CREATE FUNCTION obj_from_sql(internal) RETURNS internal LANGUAGE internal IMMUTABLE STRICT AS 'int4recv'",
  "CREATE FUNCTION obj_to_sql(internal) RETURNS int LANGUAGE internal IMMUTABLE STRICT AS 'int4recv'",
);

const transformsSection: Section = {
  items: [
    item(
      "CREATE TRANSFORM FOR type_name LANGUAGE lang_name ( FROM SQL WITH FUNCTION …, TO SQL WITH FUNCTION … )",
      doc("createtransform"),
      [
        "CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql(internal), TO SQL WITH FUNCTION obj_to_sql(internal))",
        "CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql, TO SQL WITH FUNCTION obj_to_sql)",
      ],
      {
        rejects: [
          "CREATE TRANSFORM FOR int LANGUAGE plpgsql ()",
          "CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql(internal),)",
          "CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL obj_from_sql(internal))",
          "CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITHOUT FUNCTION)",
          "CREATE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION)",
          "CREATE TRANSFORM FOR int LANGUAGE plpgsql FROM SQL WITH FUNCTION obj_from_sql(internal)",
          "CREATE TRANSFORM FOR int (FROM SQL WITH FUNCTION obj_from_sql(internal))",
          "CREATE TRANSFORM int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql(internal))",
          "CREATE TRANSFORM FOR int LANGUAGE (FROM SQL WITH FUNCTION obj_from_sql(internal))",
          "CREATE TRANSFORM IF NOT EXISTS FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql(internal))",
        ],
        setup: transformFunctions,
      },
    ),
    item(
      "CREATE OR REPLACE TRANSFORM",
      doc("createtransform"),
      [
        "CREATE OR REPLACE TRANSFORM FOR int LANGUAGE plpgsql (FROM SQL WITH FUNCTION obj_from_sql(internal), TO SQL WITH FUNCTION obj_to_sql(internal))",
      ],
      { setup: transformFunctions },
    ),
    item(
      "DROP TRANSFORM",
      doc("droptransform"),
      [
        "DROP TRANSFORM FOR int LANGUAGE plpgsql",
        "DROP TRANSFORM IF EXISTS FOR int LANGUAGE plpgsql",
        "DROP TRANSFORM FOR int LANGUAGE plpgsql CASCADE",
        "DROP TRANSFORM FOR int LANGUAGE plpgsql RESTRICT",
      ],
      {
        rejects: [
          "DROP TRANSFORM FOR int plpgsql",
          "DROP TRANSFORM int LANGUAGE plpgsql",
          "DROP TRANSFORM FOR int",
          "DROP TRANSFORM FOR int LANGUAGE",
          "DROP TRANSFORM FOR int LANGUAGE plpgsql CASCADE RESTRICT",
          "DROP TRANSFORM FOR int LANGUAGE plpgsql,",
        ],
        setup: transforms,
      },
    ),
  ],
  title: "TRANSFORM",
};

// ---------------------------------------------------------------------------------------------
// Access methods

const accessMethods: Section = {
  items: [
    item(
      "CREATE ACCESS METHOD … TYPE INDEX",
      doc("create-access-method"),
      ["CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER bthandler"],
      {
        rejects: [
          "CREATE ACCESS METHOD obj_am HANDLER bthandler",
          "CREATE ACCESS METHOD obj_am TYPE INDEX",
          "CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER",
          "CREATE ACCESS METHOD obj_am TYPE FUNCTION HANDLER bthandler",
          "CREATE ACCESS METHOD obj_am TYPE INDEX, TABLE HANDLER bthandler",
          "CREATE ACCESS METHOD obj_am TYPE HANDLER bthandler",
          "CREATE ACCESS METHOD obj_am HANDLER bthandler TYPE INDEX",
          "CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER bthandler,",
          "CREATE ACCESS METHOD select TYPE INDEX HANDLER bthandler",
          "CREATE ACCESS METHOD IF NOT EXISTS obj_am TYPE INDEX HANDLER bthandler",
          "CREATE OR REPLACE ACCESS METHOD obj_am TYPE INDEX HANDLER bthandler",
        ],
      },
    ),
    item("CREATE ACCESS METHOD … TYPE TABLE", doc("create-access-method"), [
      "CREATE ACCESS METHOD obj_am TYPE TABLE HANDLER heap_tableam_handler",
    ]),
    item(
      "DROP ACCESS METHOD",
      doc("drop-access-method"),
      [
        "DROP ACCESS METHOD obj_am",
        "DROP ACCESS METHOD IF EXISTS obj_am",
        "DROP ACCESS METHOD obj_am CASCADE",
        "DROP ACCESS METHOD obj_am RESTRICT",
      ],
      {
        rejects: [
          "DROP ACCESS METHOD obj_am CASCADE RESTRICT",
          "DROP ACCESS METHOD",
          "DROP ACCESS METHOD obj_am,",
          "DROP ACCESS METHOD public.obj_am",
        ],
        setup: "CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER bthandler",
      },
    ),
  ],
  title: "ACCESS METHOD",
};

// ---------------------------------------------------------------------------------------------
// Text search

const tsConfig = "CREATE TEXT SEARCH CONFIGURATION obj_cfg (PARSER = default)";
const tsDict = "CREATE TEXT SEARCH DICTIONARY obj_dict (TEMPLATE = simple)";
const tsParser =
  "CREATE TEXT SEARCH PARSER obj_prs (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)";
const tsTemplate = "CREATE TEXT SEARCH TEMPLATE obj_tmpl (LEXIZE = dsimple_lexize)";
const altCfg = doc("altertsconfig");

const textSearch: Section = {
  items: [
    item(
      "CREATE TEXT SEARCH CONFIGURATION … ( PARSER = parser_name )",
      doc("createtsconfig"),
      [
        "CREATE TEXT SEARCH CONFIGURATION obj_cfg (PARSER = default)",
        "CREATE TEXT SEARCH CONFIGURATION public.obj_cfg (PARSER = pg_catalog.default)",
      ],
      {
        rejects: [
          "CREATE TEXT SEARCH CONFIGURATION obj_cfg",
          "CREATE TEXT SEARCH CONFIGURATION obj_cfg ()",
          "CREATE TEXT SEARCH CONFIGURATION obj_cfg (PARSER = default,)",
          "CREATE TEXT SEARCH CONFIGURATION obj_cfg PARSER = default",
          "CREATE TEXT SEARCH CONFIGURATION obj_cfg (PARSER default)",
          "CREATE TEXT SEARCH CONFIGURATION obj_cfg (OPTION = default)",
          "CREATE TEXT SEARCH CONFIGURATION select (PARSER = default)",
          "CREATE TEXT SEARCH CONFIGURATION IF NOT EXISTS obj_cfg (PARSER = default)",
        ],
      },
    ),
    item("CREATE TEXT SEARCH CONFIGURATION … ( COPY = source_config )", doc("createtsconfig"), [
      "CREATE TEXT SEARCH CONFIGURATION obj_cfg (COPY = english)",
    ]),
    item(
      "ALTER TEXT SEARCH CONFIGURATION … ADD MAPPING FOR token_type [, ...] WITH dictionary_name [, ...]",
      altCfg,
      [
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR word WITH simple",
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR word, asciiword WITH english_stem, simple",
      ],
      {
        rejects: [
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR word",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR word WITH",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING WITH simple",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR WITH simple",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR word, WITH simple",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR word WITH simple,",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR word WITH select",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING IF NOT EXISTS FOR word WITH simple",
        ],
        setup: tsConfig,
      },
    ),
    item(
      "ALTER TEXT SEARCH CONFIGURATION … ALTER MAPPING FOR token_type [, ...] WITH dictionary_name [, ...]",
      altCfg,
      [
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg ALTER MAPPING FOR word WITH simple",
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg ALTER MAPPING FOR word, asciiword WITH english_stem, simple",
      ],
      {
        rejects: [
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ALTER MAPPING FOR word",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ALTER MAPPING WITH simple",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ALTER MAPPING REPLACE simple",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ALTER MAPPING REPLACE WITH english_stem",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ALTER MAPPING FOR word REPLACE simple WITH english_stem, simple",
        ],
        setup: join(
          tsConfig,
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR word, asciiword WITH simple",
        ),
      },
    ),
    item(
      "ALTER TEXT SEARCH CONFIGURATION … ALTER MAPPING [ FOR token_type [, ...] ] REPLACE old_dictionary WITH new_dictionary",
      altCfg,
      [
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg ALTER MAPPING REPLACE simple WITH english_stem",
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg ALTER MAPPING FOR word REPLACE simple WITH english_stem",
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg ALTER MAPPING FOR word, asciiword REPLACE simple WITH english_stem",
      ],
      {
        setup: join(
          tsConfig,
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR word, asciiword WITH simple",
        ),
      },
    ),
    item(
      "ALTER TEXT SEARCH CONFIGURATION … DROP MAPPING [ IF EXISTS ] FOR token_type [, ...]",
      altCfg,
      [
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg DROP MAPPING FOR word",
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg DROP MAPPING IF EXISTS FOR word, asciiword",
      ],
      {
        rejects: [
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg DROP MAPPING",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg DROP MAPPING FOR",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg DROP MAPPING FOR word,",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg DROP MAPPING FOR word WITH simple",
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg DROP MAPPING FOR IF EXISTS word",
        ],
        setup: join(
          tsConfig,
          "ALTER TEXT SEARCH CONFIGURATION obj_cfg ADD MAPPING FOR word, asciiword WITH simple",
        ),
      },
    ),
    item(
      "ALTER TEXT SEARCH CONFIGURATION … RENAME TO",
      altCfg,
      ["ALTER TEXT SEARCH CONFIGURATION obj_cfg RENAME TO obj_cfg2"],
      { setup: tsConfig },
    ),
    item(
      "ALTER TEXT SEARCH CONFIGURATION … OWNER TO",
      altCfg,
      [
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg OWNER TO cov_obj_owner",
        "ALTER TEXT SEARCH CONFIGURATION obj_cfg OWNER TO CURRENT_USER",
      ],
      { cleanup: owner.cleanup, setup: join(tsConfig, owner.setup) },
    ),
    item(
      "ALTER TEXT SEARCH CONFIGURATION … SET SCHEMA",
      altCfg,
      ["ALTER TEXT SEARCH CONFIGURATION obj_cfg SET SCHEMA obj_s"],
      { setup: join(tsConfig, "CREATE SCHEMA obj_s") },
    ),
    item(
      "DROP TEXT SEARCH CONFIGURATION",
      doc("droptsconfig"),
      [
        "DROP TEXT SEARCH CONFIGURATION obj_cfg",
        "DROP TEXT SEARCH CONFIGURATION IF EXISTS obj_cfg",
        "DROP TEXT SEARCH CONFIGURATION obj_cfg CASCADE",
        "DROP TEXT SEARCH CONFIGURATION obj_cfg RESTRICT",
      ],
      { setup: tsConfig },
    ),
    item(
      "CREATE TEXT SEARCH DICTIONARY",
      doc("createtsdictionary"),
      [
        "CREATE TEXT SEARCH DICTIONARY obj_dict (TEMPLATE = simple)",
        "CREATE TEXT SEARCH DICTIONARY public.obj_dict (TEMPLATE = pg_catalog.simple)",
        "CREATE TEXT SEARCH DICTIONARY obj_dict (TEMPLATE = simple, STOPWORDS = english)",
        "CREATE TEXT SEARCH DICTIONARY obj_dict (TEMPLATE = simple, STOPWORDS = english, ACCEPT = false)",
      ],
      {
        rejects: [
          "CREATE TEXT SEARCH DICTIONARY obj_dict",
          "CREATE TEXT SEARCH DICTIONARY obj_dict ()",
          "CREATE TEXT SEARCH DICTIONARY obj_dict (TEMPLATE = simple,)",
          "CREATE TEXT SEARCH DICTIONARY obj_dict TEMPLATE = simple",
          "CREATE TEXT SEARCH DICTIONARY obj_dict (TEMPLATE simple)",
          "CREATE TEXT SEARCH DICTIONARY select (TEMPLATE = simple)",
        ],
      },
    ),
    item(
      "ALTER TEXT SEARCH DICTIONARY … ( option [ = value ] [, ...] )",
      doc("altertsdictionary"),
      [
        "ALTER TEXT SEARCH DICTIONARY obj_dict (STOPWORDS = english)",
        "ALTER TEXT SEARCH DICTIONARY obj_dict (STOPWORDS = english, ACCEPT = false)",
        "ALTER TEXT SEARCH DICTIONARY obj_dict (STOPWORDS)",
      ],
      { setup: tsDict },
    ),
    item(
      "ALTER TEXT SEARCH DICTIONARY … RENAME TO",
      doc("altertsdictionary"),
      ["ALTER TEXT SEARCH DICTIONARY obj_dict RENAME TO obj_dict2"],
      { setup: tsDict },
    ),
    item(
      "ALTER TEXT SEARCH DICTIONARY … OWNER TO",
      doc("altertsdictionary"),
      [
        "ALTER TEXT SEARCH DICTIONARY obj_dict OWNER TO cov_obj_owner",
        "ALTER TEXT SEARCH DICTIONARY obj_dict OWNER TO SESSION_USER",
      ],
      { cleanup: owner.cleanup, setup: join(tsDict, owner.setup) },
    ),
    item(
      "ALTER TEXT SEARCH DICTIONARY … SET SCHEMA",
      doc("altertsdictionary"),
      ["ALTER TEXT SEARCH DICTIONARY obj_dict SET SCHEMA obj_s"],
      { setup: join(tsDict, "CREATE SCHEMA obj_s") },
    ),
    item(
      "DROP TEXT SEARCH DICTIONARY",
      doc("droptsdictionary"),
      [
        "DROP TEXT SEARCH DICTIONARY obj_dict",
        "DROP TEXT SEARCH DICTIONARY IF EXISTS obj_dict",
        "DROP TEXT SEARCH DICTIONARY obj_dict CASCADE",
        "DROP TEXT SEARCH DICTIONARY obj_dict RESTRICT",
      ],
      { setup: tsDict },
    ),
    item(
      "CREATE TEXT SEARCH PARSER",
      doc("createtsparser"),
      [
        "CREATE TEXT SEARCH PARSER obj_prs (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)",
        "CREATE TEXT SEARCH PARSER public.obj_prs (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype, HEADLINE = prsd_headline)",
      ],
      {
        rejects: [
          "CREATE TEXT SEARCH PARSER obj_prs",
          "CREATE TEXT SEARCH PARSER obj_prs ()",
          "CREATE TEXT SEARCH PARSER obj_prs (START = prsd_start,)",
          "CREATE TEXT SEARCH PARSER obj_prs (START = prsd_start, FOO = prsd_end)",
          "CREATE TEXT SEARCH PARSER obj_prs (START prsd_start)",
          "CREATE TEXT SEARCH PARSER select (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype)",
        ],
      },
    ),
    item(
      "ALTER TEXT SEARCH PARSER … RENAME TO",
      doc("altertsparser"),
      ["ALTER TEXT SEARCH PARSER obj_prs RENAME TO obj_prs2"],
      { setup: tsParser },
    ),
    item(
      "ALTER TEXT SEARCH PARSER … SET SCHEMA",
      doc("altertsparser"),
      ["ALTER TEXT SEARCH PARSER obj_prs SET SCHEMA obj_s"],
      { setup: join(tsParser, "CREATE SCHEMA obj_s") },
    ),
    item(
      "DROP TEXT SEARCH PARSER",
      doc("droptsparser"),
      [
        "DROP TEXT SEARCH PARSER obj_prs",
        "DROP TEXT SEARCH PARSER IF EXISTS obj_prs",
        "DROP TEXT SEARCH PARSER obj_prs CASCADE",
        "DROP TEXT SEARCH PARSER obj_prs RESTRICT",
      ],
      { setup: tsParser },
    ),
    item(
      "CREATE TEXT SEARCH TEMPLATE",
      doc("createtstemplate"),
      [
        "CREATE TEXT SEARCH TEMPLATE obj_tmpl (LEXIZE = dsimple_lexize)",
        "CREATE TEXT SEARCH TEMPLATE public.obj_tmpl (INIT = dsimple_init, LEXIZE = dsimple_lexize)",
      ],
      {
        rejects: [
          "CREATE TEXT SEARCH TEMPLATE obj_tmpl",
          "CREATE TEXT SEARCH TEMPLATE obj_tmpl ()",
          "CREATE TEXT SEARCH TEMPLATE obj_tmpl (LEXIZE = dsimple_lexize,)",
          "CREATE TEXT SEARCH TEMPLATE obj_tmpl (LEXIZE = dsimple_lexize, FOO = dsimple_init)",
          "CREATE TEXT SEARCH TEMPLATE obj_tmpl LEXIZE = dsimple_lexize",
          "CREATE TEXT SEARCH TEMPLATE select (LEXIZE = dsimple_lexize)",
        ],
      },
    ),
    item(
      "ALTER TEXT SEARCH TEMPLATE … RENAME TO",
      doc("altertstemplate"),
      ["ALTER TEXT SEARCH TEMPLATE obj_tmpl RENAME TO obj_tmpl2"],
      { setup: tsTemplate },
    ),
    item(
      "ALTER TEXT SEARCH TEMPLATE … SET SCHEMA",
      doc("altertstemplate"),
      ["ALTER TEXT SEARCH TEMPLATE obj_tmpl SET SCHEMA obj_s"],
      { setup: join(tsTemplate, "CREATE SCHEMA obj_s") },
    ),
    item(
      "DROP TEXT SEARCH TEMPLATE",
      doc("droptstemplate"),
      [
        "DROP TEXT SEARCH TEMPLATE obj_tmpl",
        "DROP TEXT SEARCH TEMPLATE IF EXISTS obj_tmpl",
        "DROP TEXT SEARCH TEMPLATE obj_tmpl CASCADE",
        "DROP TEXT SEARCH TEMPLATE obj_tmpl RESTRICT",
      ],
      { setup: tsTemplate },
    ),
  ],
  title: "TEXT SEARCH",
};

// ---------------------------------------------------------------------------------------------
// Triggers

const trg = doc("createtrigger");
const trgFunction =
  "CREATE FUNCTION obj_trg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'";
const trgSetup = join("CREATE TABLE obj_tab (a int, b int)", trgFunction);
const trgExisting = join(
  trgSetup,
  "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
);

const triggers: Section = {
  items: [
    item(
      "CREATE TRIGGER … { BEFORE | AFTER | INSTEAD OF }",
      trg,
      [
        "CREATE TRIGGER obj_trig BEFORE INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig INSTEAD OF INSERT ON obj_view FOR EACH ROW EXECUTE FUNCTION obj_trg()",
      ],
      {
        rejects: [
          "CREATE TRIGGER select AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig FOR EACH ROW AFTER INSERT ON obj_tab EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig AFTER ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig AFTER INSERT OR ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig AFTER UPDATE OF ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig AFTER INSERT OF a ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig AFTER INSERT FOR EACH ROW ON obj_tab EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW",
          "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab EXECUTE obj_trg()",
          "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg",
          "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab WHEN true EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab EXECUTE FUNCTION obj_trg() FOR EACH ROW",
          "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW WHEN (true) FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab DEFERRABLE FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg(,)",
          "CREATE OR REPLACE OR REPLACE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab REFERENCING NEW TABLE FOR EACH STATEMENT EXECUTE FUNCTION obj_trg()",
          "DROP TRIGGER obj_trig",
          "DROP TRIGGER obj_trig ON obj_tab,",
          "DROP TRIGGER obj_trig, obj_trig2 ON obj_tab",
          "ALTER TRIGGER obj_trig ON obj_tab RENAME obj_trig2",
          "ALTER TRIGGER obj_trig RENAME TO obj_trig2",
        ],
        setup: join(trgSetup, "CREATE VIEW obj_view AS SELECT 1 AS a"),
      },
    ),
    item(
      "CREATE TRIGGER … ON table_name (without FOR EACH)",
      trg,
      [
        "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig AFTER INSERT ON public.obj_tab EXECUTE FUNCTION public.obj_trg()",
      ],
      { setup: trgSetup },
    ),
    item(
      "CREATE TRIGGER … event: INSERT | UPDATE [ OF column_name [, ...] ] | DELETE | TRUNCATE",
      trg,
      [
        "CREATE TRIGGER obj_trig BEFORE UPDATE ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig BEFORE UPDATE OF a ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig BEFORE UPDATE OF a, b ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig BEFORE DELETE ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig BEFORE TRUNCATE ON obj_tab FOR EACH STATEMENT EXECUTE FUNCTION obj_trg()",
      ],
      { setup: trgSetup },
    ),
    item(
      "CREATE TRIGGER … event [ OR ... ]",
      trg,
      [
        "CREATE TRIGGER obj_trig AFTER INSERT OR UPDATE ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig AFTER INSERT OR UPDATE OF a OR DELETE OR TRUNCATE ON obj_tab EXECUTE FUNCTION obj_trg()",
      ],
      { setup: trgSetup },
    ),
    item(
      "CREATE OR REPLACE TRIGGER",
      trg,
      [
        "CREATE OR REPLACE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
      ],
      { setup: trgSetup },
    ),
    item(
      "CREATE CONSTRAINT TRIGGER",
      trg,
      [
        "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
      ],
      {
        note: "CREATE OR REPLACE CONSTRAINT TRIGGER parses but the engine refuses it.",
        rejects: [
          "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH STATEMENT EXECUTE FUNCTION obj_trg()",
          "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab EXECUTE FUNCTION obj_trg()",
          "CREATE CONSTRAINT TRIGGER obj_trig BEFORE INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE CONSTRAINT TRIGGER obj_trig INSTEAD OF INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg()",
          "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab FOR ROW EXECUTE FUNCTION obj_trg()",
          "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW DEFERRABLE EXECUTE FUNCTION obj_trg()",
          "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab INITIALLY FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        ],
        setup: trgSetup,
      },
    ),
    item(
      "CREATE CONSTRAINT TRIGGER … FROM referenced_table_name",
      trg,
      [
        "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab FROM obj_ref FOR EACH ROW EXECUTE FUNCTION obj_trg()",
      ],
      { setup: join(trgSetup, "CREATE TABLE obj_ref (a int)") },
    ),
    item(
      "CREATE CONSTRAINT TRIGGER … [ NOT DEFERRABLE | [ DEFERRABLE ] [ INITIALLY IMMEDIATE | INITIALLY DEFERRED ] ]",
      trg,
      [
        "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab NOT DEFERRABLE FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab DEFERRABLE FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        "CREATE CONSTRAINT TRIGGER obj_trig AFTER INSERT ON obj_tab FROM obj_ref DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION obj_trg()",
      ],
      { setup: join(trgSetup, "CREATE TABLE obj_ref (a int)") },
    ),
    item(
      "CREATE TRIGGER … REFERENCING { { OLD | NEW } TABLE [ AS ] transition_relation_name } [ ... ]",
      trg,
      [
        "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab REFERENCING NEW TABLE AS obj_new FOR EACH STATEMENT EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig AFTER DELETE ON obj_tab REFERENCING OLD TABLE obj_old FOR EACH STATEMENT EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig AFTER UPDATE ON obj_tab REFERENCING OLD TABLE AS obj_old NEW TABLE AS obj_new FOR EACH ROW EXECUTE FUNCTION obj_trg()",
      ],
      { setup: trgSetup },
    ),
    item(
      "CREATE TRIGGER … FOR [ EACH ] { ROW | STATEMENT }",
      trg,
      [
        "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR ROW EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH STATEMENT EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR STATEMENT EXECUTE FUNCTION obj_trg()",
      ],
      { setup: trgSetup },
    ),
    item(
      "CREATE TRIGGER … WHEN ( condition )",
      trg,
      [
        "CREATE TRIGGER obj_trig BEFORE UPDATE ON obj_tab FOR EACH ROW WHEN (OLD.a IS DISTINCT FROM NEW.a) EXECUTE FUNCTION obj_trg()",
        "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab WHEN (true) EXECUTE FUNCTION obj_trg()",
      ],
      { setup: trgSetup },
    ),
    item(
      "CREATE TRIGGER … EXECUTE { FUNCTION | PROCEDURE } function_name ( arguments )",
      trg,
      [
        "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE PROCEDURE obj_trg()",
        "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg('x', 1)",
        "CREATE TRIGGER obj_trig AFTER INSERT ON obj_tab FOR EACH ROW EXECUTE FUNCTION obj_trg(obj_word, 1.5)",
      ],
      { setup: trgSetup },
    ),
    item(
      "ALTER TRIGGER … ON table_name RENAME TO",
      doc("altertrigger"),
      [
        "ALTER TRIGGER obj_trig ON obj_tab RENAME TO obj_trig2",
        "ALTER TRIGGER obj_trig ON public.obj_tab RENAME TO obj_trig3",
      ],
      { setup: trgExisting },
    ),
    item(
      "ALTER TRIGGER … ON table_name [ NO ] DEPENDS ON EXTENSION",
      doc("altertrigger"),
      [
        "ALTER TRIGGER obj_trig ON obj_tab DEPENDS ON EXTENSION fuzzystrmatch",
        "ALTER TRIGGER obj_trig ON obj_tab NO DEPENDS ON EXTENSION fuzzystrmatch",
      ],
      { setup: join(trgExisting, extSetup) },
    ),
    item(
      "DROP TRIGGER",
      doc("droptrigger"),
      [
        "DROP TRIGGER obj_trig ON obj_tab",
        "DROP TRIGGER IF EXISTS obj_trig ON obj_tab",
        "DROP TRIGGER obj_trig ON public.obj_tab CASCADE",
        "DROP TRIGGER obj_trig ON obj_tab RESTRICT",
      ],
      { setup: trgExisting },
    ),
  ],
  title: "TRIGGER",
};

// ---------------------------------------------------------------------------------------------
// Event triggers

const evt = doc("createeventtrigger");
const evtFunction =
  "CREATE FUNCTION obj_evt() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END'";
const evtExisting = join(
  evtFunction,
  "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start EXECUTE FUNCTION obj_evt()",
);

const eventTriggers: Section = {
  items: [
    item(
      "CREATE EVENT TRIGGER … ON event",
      evt,
      [
        "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start EXECUTE FUNCTION obj_evt()",
        "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_end EXECUTE FUNCTION obj_evt()",
        "CREATE EVENT TRIGGER obj_evt_trg ON sql_drop EXECUTE FUNCTION obj_evt()",
        "CREATE EVENT TRIGGER obj_evt_trg ON table_rewrite EXECUTE FUNCTION obj_evt()",
        "CREATE EVENT TRIGGER obj_evt_trg ON login EXECUTE FUNCTION obj_evt()",
      ],
      {
        rejects: [
          "CREATE EVENT TRIGGER obj_evt_trg ON unknown_event EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start1 EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON 'ddl_command_start' EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER select ON ddl_command_start EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER from ON ddl_command_start EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start EXECUTE FUNCTION obj_evt",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start EXECUTE obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start, ddl_command_end EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start EXECUTE FUNCTION obj_evt() WHEN TAG IN ('CREATE TABLE')",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start FOR EACH ROW EXECUTE FUNCTION obj_evt()",
          "CREATE OR REPLACE EVENT TRIGGER obj_evt_trg ON ddl_command_start EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER IF NOT EXISTS obj_evt_trg ON ddl_command_start EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start EXECUTE FUNCTION obj_evt(1)",
        ],
        setup: evtFunction,
      },
    ),
    item(
      "CREATE EVENT TRIGGER … WHEN filter_variable IN ( filter_value [, ...] )",
      evt,
      [
        "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start WHEN TAG IN ('CREATE TABLE') EXECUTE FUNCTION obj_evt()",
        "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_end WHEN tag IN ('CREATE TABLE', 'DROP TABLE') EXECUTE FUNCTION obj_evt()",
      ],
      {
        note: "`[ AND ... ]` is left out: tag is the only filter variable and the engine refuses it twice.",
        rejects: [
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start WHEN TAG IN ('CREATE TABLE') AND TAG IN ('DROP TABLE') EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start WHEN unknown_var IN ('CREATE TABLE') EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start WHEN TAG IN () EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start WHEN TAG IN ('CREATE TABLE',) EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start WHEN TAG IN (CREATE TABLE) EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start WHEN TAG = 'CREATE TABLE' EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start WHEN (TAG IN ('CREATE TABLE')) EXECUTE FUNCTION obj_evt()",
          "CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start WHEN TAG IN ('CREATE TABLE') AND EXECUTE FUNCTION obj_evt()",
        ],
        setup: evtFunction,
      },
    ),
    item(
      "CREATE EVENT TRIGGER … EXECUTE PROCEDURE",
      evt,
      ["CREATE EVENT TRIGGER obj_evt_trg ON ddl_command_start EXECUTE PROCEDURE obj_evt()"],
      { setup: evtFunction },
    ),
    item(
      "ALTER EVENT TRIGGER … DISABLE | ENABLE [ REPLICA | ALWAYS ]",
      doc("altereventtrigger"),
      [
        "ALTER EVENT TRIGGER obj_evt_trg DISABLE",
        "ALTER EVENT TRIGGER obj_evt_trg ENABLE",
        "ALTER EVENT TRIGGER obj_evt_trg ENABLE REPLICA",
        "ALTER EVENT TRIGGER obj_evt_trg ENABLE ALWAYS",
      ],
      {
        rejects: [
          "ALTER EVENT TRIGGER obj_evt_trg",
          "ALTER EVENT TRIGGER obj_evt_trg ENABLE DISABLE",
          "ALTER EVENT TRIGGER obj_evt_trg ENABLE REPLICA ALWAYS",
          "ALTER EVENT TRIGGER obj_evt_trg DISABLE REPLICA",
          "ALTER EVENT TRIGGER obj_evt_trg ENABLE ENABLE",
          "ALTER EVENT TRIGGER obj_evt_trg RENAME obj_evt_trg2",
          "ALTER EVENT TRIGGER obj_evt_trg OWNER cov_obj_owner",
          "ALTER EVENT TRIGGER select DISABLE",
          "DROP EVENT TRIGGER",
          "DROP EVENT TRIGGER obj_evt_trg,",
        ],
        setup: evtExisting,
      },
    ),
    item(
      "ALTER EVENT TRIGGER … OWNER TO",
      doc("altereventtrigger"),
      [
        "ALTER EVENT TRIGGER obj_evt_trg OWNER TO cov_obj_super",
        "ALTER EVENT TRIGGER obj_evt_trg OWNER TO CURRENT_USER",
      ],
      { cleanup: superOwner.cleanup, setup: join(evtExisting, superOwner.setup) },
    ),
    item(
      "ALTER EVENT TRIGGER … RENAME TO",
      doc("altereventtrigger"),
      ["ALTER EVENT TRIGGER obj_evt_trg RENAME TO obj_evt_trg2"],
      { setup: evtExisting },
    ),
    item(
      "DROP EVENT TRIGGER",
      doc("dropeventtrigger"),
      [
        "DROP EVENT TRIGGER obj_evt_trg",
        "DROP EVENT TRIGGER IF EXISTS obj_evt_trg",
        "DROP EVENT TRIGGER obj_evt_trg CASCADE",
        "DROP EVENT TRIGGER obj_evt_trg RESTRICT",
      ],
      { setup: evtExisting },
    ),
  ],
  title: "EVENT TRIGGER",
};

// ---------------------------------------------------------------------------------------------
// Rules

const rule = doc("createrule");
const ruleSetup = join("CREATE TABLE obj_tab (a int)", "CREATE TABLE obj_log (a int)");
const ruleExisting = join(
  ruleSetup,
  "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO ALSO NOTIFY obj_chan",
);

const rules: Section = {
  items: [
    item(
      "CREATE RULE … AS ON event TO table_name DO command",
      rule,
      [
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO INSERT INTO obj_log VALUES (NEW.a)",
        "CREATE RULE obj_rule AS ON INSERT TO public.obj_tab DO INSERT INTO obj_log VALUES (NEW.a)",
      ],
      {
        rejects: [
          "CREATE RULE select AS ON INSERT TO obj_tab DO NOTHING",
          "CREATE RULE from AS ON INSERT TO obj_tab DO NOTHING",
          "CREATE RULE obj_rule ON INSERT TO obj_tab DO NOTHING",
          "CREATE RULE obj_rule AS INSERT TO obj_tab DO NOTHING",
          "CREATE RULE obj_rule AS ON INSERT obj_tab DO NOTHING",
          "CREATE RULE obj_rule AS ON INSERT TO DO NOTHING",
          "CREATE RULE obj_rule AS ON INSERT TO obj_tab",
          "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO",
          "CREATE RULE obj_rule AS ON TRUNCATE TO obj_tab DO NOTHING",
          "CREATE RULE obj_rule AS ON INSERT OR UPDATE TO obj_tab DO NOTHING",
          "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO NOTHING WHERE NEW.a > 0",
          "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO INSTEAD ALSO NOTHING",
          "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO (NOTIFY obj_chan; NOTHING)",
          "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO ALSO TRUNCATE obj_log",
          "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO ALSO CREATE TABLE obj_x (a int)",
          "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO ALSO INSERT INTO obj_log VALUES (NEW.a) INSERT INTO obj_log VALUES (0)",
          "CREATE OR REPLACE OR REPLACE RULE obj_rule AS ON INSERT TO obj_tab DO NOTHING",
          "CREATE RULE IF NOT EXISTS obj_rule AS ON INSERT TO obj_tab DO NOTHING",
          "ALTER RULE obj_rule ON obj_tab RENAME obj_rule2",
          "ALTER RULE obj_rule RENAME TO obj_rule2",
          "DROP RULE obj_rule",
          "DROP RULE obj_rule ON obj_tab,",
          "DROP RULE obj_rule, obj_rule2 ON obj_tab",
        ],
        setup: ruleSetup,
      },
    ),
    item(
      "CREATE OR REPLACE RULE",
      rule,
      [
        "CREATE OR REPLACE RULE obj_rule AS ON INSERT TO obj_tab DO INSERT INTO obj_log VALUES (NEW.a)",
      ],
      { setup: ruleSetup },
    ),
    item(
      "CREATE RULE … ON { SELECT | INSERT | UPDATE | DELETE }",
      rule,
      [
        `CREATE OR REPLACE RULE "_RETURN" AS ON SELECT TO obj_view DO INSTEAD SELECT 2 AS a`,
        "CREATE RULE obj_rule AS ON UPDATE TO obj_tab DO ALSO INSERT INTO obj_log VALUES (OLD.a)",
        "CREATE RULE obj_rule AS ON DELETE TO obj_tab DO ALSO INSERT INTO obj_log VALUES (OLD.a)",
      ],
      { setup: join(ruleSetup, "CREATE VIEW obj_view AS SELECT 1 AS a") },
    ),
    item(
      "CREATE RULE … WHERE condition",
      rule,
      [
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab WHERE NEW.a > 0 DO INSERT INTO obj_log VALUES (NEW.a)",
      ],
      { setup: ruleSetup },
    ),
    item(
      "CREATE RULE … DO [ ALSO | INSTEAD ]",
      rule,
      [
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO ALSO INSERT INTO obj_log VALUES (NEW.a)",
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO INSTEAD INSERT INTO obj_log VALUES (NEW.a)",
      ],
      { setup: ruleSetup },
    ),
    item(
      "CREATE RULE … DO … NOTHING",
      rule,
      [
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO INSTEAD NOTHING",
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO NOTHING",
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO ALSO NOTHING",
      ],
      { setup: ruleSetup },
    ),
    item(
      "CREATE RULE … DO command (SELECT | INSERT | UPDATE | DELETE | NOTIFY)",
      rule,
      [
        "CREATE RULE obj_rule AS ON UPDATE TO obj_tab DO INSTEAD SELECT NEW.a",
        "CREATE RULE obj_rule AS ON UPDATE TO obj_tab DO ALSO UPDATE obj_log SET a = NEW.a WHERE a = OLD.a",
        "CREATE RULE obj_rule AS ON DELETE TO obj_tab DO ALSO DELETE FROM obj_log WHERE a = OLD.a",
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO ALSO NOTIFY obj_chan",
      ],
      { setup: ruleSetup },
    ),
    item(
      "CREATE RULE … DO ( command ; command ... )",
      rule,
      [
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO ALSO (INSERT INTO obj_log VALUES (NEW.a); NOTIFY obj_chan)",
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO INSTEAD (INSERT INTO obj_log VALUES (NEW.a); INSERT INTO obj_log VALUES (0);)",
        "CREATE RULE obj_rule AS ON INSERT TO obj_tab DO (NOTIFY obj_chan)",
      ],
      { setup: ruleSetup },
    ),
    item(
      "ALTER RULE … ON table_name RENAME TO",
      doc("alterrule"),
      ["ALTER RULE obj_rule ON obj_tab RENAME TO obj_rule2"],
      { setup: ruleExisting },
    ),
    item(
      "DROP RULE",
      doc("droprule"),
      [
        "DROP RULE obj_rule ON obj_tab",
        "DROP RULE IF EXISTS obj_rule ON obj_tab",
        "DROP RULE obj_rule ON public.obj_tab CASCADE",
        "DROP RULE obj_rule ON obj_tab RESTRICT",
      ],
      { setup: ruleExisting },
    ),
  ],
  title: "RULE",
};

// ---------------------------------------------------------------------------------------------
// Policies

const policy = doc("createpolicy");
const policyRole = roles("cov_obj_pol");
const policyTable = "CREATE TABLE obj_tab (a int)";
const policyCreate = "CREATE POLICY obj_pol ON obj_tab USING (true)";
// Only the two `TO` forms name the role; the other forms do not need it.
const policyRoleSetup = join(policyTable, policyRole.setup);
const policyRoleExisting = join(policyRoleSetup, policyCreate);
const policySetup = policyTable;
const policyExisting = join(policyTable, policyCreate);

const policies: Section = {
  items: [
    item(
      "CREATE POLICY … ON table_name",
      policy,
      ["CREATE POLICY obj_pol ON obj_tab", "CREATE POLICY obj_pol ON public.obj_tab"],
      {
        rejects: [
          "CREATE POLICY obj_pol ON obj_tab FOR INSERT USING (true)",
          "CREATE POLICY obj_pol ON obj_tab FOR INSERT USING (true) WITH CHECK (true)",
          "CREATE POLICY obj_pol ON obj_tab FOR SELECT WITH CHECK (true)",
          "CREATE POLICY obj_pol ON obj_tab FOR DELETE WITH CHECK (true)",
          "CREATE POLICY obj_pol ON obj_tab FOR SELECT USING (true) WITH CHECK (true)",
          "CREATE POLICY select ON obj_tab",
          "CREATE POLICY from ON obj_tab",
          "CREATE POLICY order ON obj_tab",
          "CREATE OR REPLACE POLICY obj_pol ON obj_tab",
          "CREATE POLICY IF NOT EXISTS obj_pol ON obj_tab",
          "CREATE POLICY obj_pol",
          "CREATE POLICY ON obj_tab",
          "CREATE POLICY obj_pol obj_tab",
          "CREATE POLICY obj_pol FOR SELECT ON obj_tab",
          "CREATE POLICY obj_pol AS PERMISSIVE ON obj_tab",
          "CREATE POLICY obj_pol ON obj_tab FOR ALL AS PERMISSIVE",
          "CREATE POLICY obj_pol ON obj_tab TO PUBLIC AS PERMISSIVE",
          "CREATE POLICY obj_pol ON obj_tab TO PUBLIC FOR ALL",
          "CREATE POLICY obj_pol ON obj_tab USING (true) FOR ALL",
          "CREATE POLICY obj_pol ON obj_tab USING (true) TO PUBLIC",
          "CREATE POLICY obj_pol ON obj_tab WITH CHECK (true) USING (true)",
          "CREATE POLICY obj_pol ON obj_tab AS PERMISSIVE AS RESTRICTIVE",
          "CREATE POLICY obj_pol ON obj_tab FOR ALL FOR SELECT",
          "CREATE POLICY obj_pol ON obj_tab TO PUBLIC TO PUBLIC",
          "CREATE POLICY obj_pol ON obj_tab AS",
          "CREATE POLICY obj_pol ON obj_tab AS RESTRICTED",
          "CREATE POLICY obj_pol ON obj_tab FOR",
          "CREATE POLICY obj_pol ON obj_tab FOR TRUNCATE",
          "CREATE POLICY obj_pol ON obj_tab FOR SELECT, INSERT",
          "CREATE POLICY obj_pol ON obj_tab TO",
          "CREATE POLICY obj_pol ON obj_tab TO PUBLIC,",
          "CREATE POLICY obj_pol ON obj_tab USING true",
          "CREATE POLICY obj_pol ON obj_tab USING ()",
          "CREATE POLICY obj_pol ON obj_tab WITH (true)",
          "CREATE POLICY obj_pol ON obj_tab WITH CHECK true",
          "CREATE POLICY obj_pol ON obj_tab FOR ALL USING (true) USING (true)",
        ],
        setup: policySetup,
      },
    ),
    item(
      "CREATE POLICY … AS { PERMISSIVE | RESTRICTIVE }",
      policy,
      [
        "CREATE POLICY obj_pol ON obj_tab AS PERMISSIVE",
        "CREATE POLICY obj_pol ON obj_tab AS RESTRICTIVE",
      ],
      { setup: policySetup },
    ),
    item(
      "CREATE POLICY … FOR { ALL | SELECT | INSERT | UPDATE | DELETE }",
      doc("createpolicy", "SQL-CREATEPOLICY-SUMMARY"),
      [
        "CREATE POLICY obj_pol ON obj_tab FOR ALL",
        "CREATE POLICY obj_pol ON obj_tab FOR SELECT",
        "CREATE POLICY obj_pol ON obj_tab FOR INSERT",
        "CREATE POLICY obj_pol ON obj_tab FOR UPDATE",
        "CREATE POLICY obj_pol ON obj_tab FOR DELETE",
      ],
      { setup: policySetup },
    ),
    item(
      "CREATE POLICY … TO { role_name | PUBLIC | CURRENT_ROLE | CURRENT_USER | SESSION_USER } [, ...]",
      policy,
      [
        "CREATE POLICY obj_pol ON obj_tab TO cov_obj_pol",
        "CREATE POLICY obj_pol ON obj_tab TO PUBLIC",
        "CREATE POLICY obj_pol ON obj_tab TO CURRENT_ROLE",
        "CREATE POLICY obj_pol ON obj_tab TO CURRENT_USER",
        "CREATE POLICY obj_pol ON obj_tab TO SESSION_USER",
        "CREATE POLICY obj_pol ON obj_tab TO cov_obj_pol, CURRENT_USER",
      ],
      { cleanup: policyRole.cleanup, setup: policyRoleSetup },
    ),
    item(
      "CREATE POLICY … USING ( using_expression )",
      policy,
      ["CREATE POLICY obj_pol ON obj_tab USING (a > 0)"],
      { setup: policySetup },
    ),
    item(
      "CREATE POLICY … WITH CHECK ( check_expression )",
      policy,
      [
        "CREATE POLICY obj_pol ON obj_tab FOR INSERT WITH CHECK (a > 0)",
        "CREATE POLICY obj_pol ON obj_tab AS RESTRICTIVE FOR UPDATE TO PUBLIC USING (a > 0) WITH CHECK (a > 1)",
      ],
      { setup: policySetup },
    ),
    item(
      "ALTER POLICY … RENAME TO",
      doc("alterpolicy"),
      ["ALTER POLICY obj_pol ON obj_tab RENAME TO obj_pol2"],
      {
        rejects: [
          "ALTER POLICY obj_pol ON obj_tab RENAME obj_pol2",
          "ALTER POLICY obj_pol RENAME TO obj_pol2",
          "ALTER POLICY obj_pol ON obj_tab RENAME TO select",
          "ALTER POLICY obj_pol ON obj_tab AS RESTRICTIVE",
          "ALTER POLICY obj_pol ON obj_tab FOR SELECT",
          "ALTER POLICY obj_pol ON obj_tab USING (true) TO PUBLIC",
          "ALTER POLICY obj_pol ON obj_tab WITH CHECK (true) USING (true)",
          "ALTER POLICY obj_pol ON obj_tab TO PUBLIC,",
          "ALTER POLICY obj_pol ON obj_tab USING true",
          "DROP POLICY obj_pol",
          "DROP POLICY obj_pol ON obj_tab,",
          "DROP POLICY obj_pol, obj_pol2 ON obj_tab",
          "DROP POLICY IF EXISTS",
        ],
        setup: policyExisting,
      },
    ),
    item(
      "ALTER POLICY … [ TO … ] [ USING ( … ) ] [ WITH CHECK ( … ) ]",
      doc("alterpolicy"),
      [
        "ALTER POLICY obj_pol ON obj_tab TO cov_obj_pol",
        "ALTER POLICY obj_pol ON obj_tab TO PUBLIC, SESSION_USER",
        "ALTER POLICY obj_pol ON obj_tab USING (a > 2)",
        "ALTER POLICY obj_pol ON obj_tab WITH CHECK (a > 2)",
        "ALTER POLICY obj_pol ON public.obj_tab TO CURRENT_ROLE USING (a > 2) WITH CHECK (a > 3)",
      ],
      { cleanup: policyRole.cleanup, setup: policyRoleExisting },
    ),
    item(
      "DROP POLICY",
      doc("droppolicy"),
      [
        "DROP POLICY obj_pol ON obj_tab",
        "DROP POLICY IF EXISTS obj_pol ON obj_tab",
        "DROP POLICY obj_pol ON obj_tab CASCADE",
        "DROP POLICY obj_pol ON obj_tab RESTRICT",
      ],
      { setup: policyExisting },
    ),
  ],
  title: "POLICY",
};

// ---------------------------------------------------------------------------------------------
// Object kinds named by ALTER EXTENSION, COMMENT ON and SECURITY LABEL

interface ObjectKind {
  readonly kind: string;
  readonly setup: string;
  readonly target: string;
}

const fdwServer = join(
  "CREATE FOREIGN DATA WRAPPER obj_fdw",
  "CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw",
);

const memberKinds: readonly ObjectKind[] = [
  {
    kind: "ACCESS METHOD",
    setup: "CREATE ACCESS METHOD obj_am TYPE INDEX HANDLER bthandler",
    target: "obj_am",
  },
  {
    kind: "AGGREGATE",
    setup: "CREATE AGGREGATE obj_ag(int) (SFUNC = int4pl, STYPE = int)",
    target: "obj_ag(int)",
  },
  {
    kind: "CAST",
    setup: join("CREATE TYPE obj_enum AS ENUM ('a')", "CREATE CAST (obj_enum AS int) WITH INOUT"),
    target: "(obj_enum AS int)",
  },
  { kind: "COLLATION", setup: collSetup, target: "obj_coll" },
  { kind: "CONVERSION", setup: convSetup, target: "obj_conv" },
  { kind: "DOMAIN", setup: "CREATE DOMAIN obj_dom AS int", target: "obj_dom" },
  { kind: "EVENT TRIGGER", setup: evtExisting, target: "obj_evt_trg" },
  { kind: "FOREIGN DATA WRAPPER", setup: "CREATE FOREIGN DATA WRAPPER obj_fdw", target: "obj_fdw" },
  {
    kind: "FOREIGN TABLE",
    setup: join(fdwServer, "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv"),
    target: "obj_ft",
  },
  { kind: "FUNCTION", setup: fnSetup, target: "obj_fn(int)" },
  {
    kind: "MATERIALIZED VIEW",
    setup: "CREATE MATERIALIZED VIEW obj_mv AS SELECT 1 AS a",
    target: "obj_mv",
  },
  {
    kind: "OPERATOR",
    setup: "CREATE OPERATOR === (FUNCTION = int4eq, LEFTARG = int, RIGHTARG = int)",
    target: "===(int, int)",
  },
  { kind: "OPERATOR CLASS", setup: opcSetup, target: "obj_opc USING btree" },
  { kind: "OPERATOR FAMILY", setup: opfSetup, target: "obj_opf USING btree" },
  { kind: "LANGUAGE", setup: langSetup, target: "obj_lang" },
  { kind: "PROCEDURAL LANGUAGE", setup: langSetup, target: "obj_lang" },
  { kind: "PROCEDURE", setup: procSetup, target: "obj_pr(int)" },
  { kind: "ROUTINE", setup: fnSetup, target: "obj_fn(int)" },
  { kind: "SCHEMA", setup: "CREATE SCHEMA obj_s", target: "obj_s" },
  { kind: "SEQUENCE", setup: "CREATE SEQUENCE obj_seq", target: "obj_seq" },
  { kind: "SERVER", setup: fdwServer, target: "obj_srv" },
  { kind: "TABLE", setup: "CREATE TABLE obj_tab (a int)", target: "obj_tab" },
  { kind: "TEXT SEARCH CONFIGURATION", setup: tsConfig, target: "obj_cfg" },
  { kind: "TEXT SEARCH DICTIONARY", setup: tsDict, target: "obj_dict" },
  { kind: "TEXT SEARCH PARSER", setup: tsParser, target: "obj_prs" },
  { kind: "TEXT SEARCH TEMPLATE", setup: tsTemplate, target: "obj_tmpl" },
  { kind: "TRANSFORM", setup: transforms, target: "FOR int LANGUAGE plpgsql" },
  { kind: "TYPE", setup: "CREATE TYPE obj_typ AS ENUM ('x')", target: "obj_typ" },
  { kind: "VIEW", setup: "CREATE VIEW obj_view AS SELECT 1 AS a", target: "obj_view" },
];

// ---------------------------------------------------------------------------------------------
// Extensions

const ext = doc("createextension");
const altExt = doc("alterextension");

const extensions: Section = {
  items: [
    item(
      "CREATE EXTENSION",
      ext,
      ["CREATE EXTENSION fuzzystrmatch", `CREATE EXTENSION "fuzzystrmatch"`],
      {
        rejects: [
          "CREATE EXTENSION",
          "CREATE EXTENSION select",
          "CREATE EXTENSION fuzzystrmatch, pg_trgm",
          "CREATE EXTENSION 'fuzzystrmatch'",
          "CREATE OR REPLACE EXTENSION fuzzystrmatch",
          "CREATE EXTENSION IF EXISTS fuzzystrmatch",
          "CREATE EXTENSION NOT EXISTS fuzzystrmatch",
          "CREATE EXTENSION fuzzystrmatch VERSION",
          "CREATE EXTENSION fuzzystrmatch VERSION 1.1",
          "CREATE EXTENSION fuzzystrmatch SCHEMA",
          "CREATE EXTENSION fuzzystrmatch SCHEMA 'public'",
          "CREATE EXTENSION fuzzystrmatch WITH WITH SCHEMA public",
          "CREATE EXTENSION fuzzystrmatch CASCADE CASCADE",
          "CREATE EXTENSION fuzzystrmatch SCHEMA public,",
          "CREATE EXTENSION IF NOT EXISTS",
        ],
      },
    ),
    item("CREATE EXTENSION IF NOT EXISTS", ext, ["CREATE EXTENSION IF NOT EXISTS fuzzystrmatch"]),
    item(
      "CREATE EXTENSION … [ WITH ] SCHEMA schema_name",
      ext,
      [
        "CREATE EXTENSION fuzzystrmatch WITH SCHEMA obj_s",
        "CREATE EXTENSION fuzzystrmatch SCHEMA obj_s",
      ],
      { setup: "CREATE SCHEMA obj_s" },
    ),
    item("CREATE EXTENSION … [ WITH ] VERSION version", ext, [
      "CREATE EXTENSION fuzzystrmatch VERSION '1.1'",
      "CREATE EXTENSION fuzzystrmatch WITH VERSION '1.1'",
      `CREATE EXTENSION fuzzystrmatch VERSION "1.1"`,
    ]),
    item("CREATE EXTENSION … CASCADE", ext, [
      "CREATE EXTENSION earthdistance CASCADE",
      "CREATE EXTENSION IF NOT EXISTS earthdistance WITH SCHEMA public VERSION '1.2' CASCADE",
    ]),
    item(
      "ALTER EXTENSION … UPDATE [ TO new_version ]",
      altExt,
      ["ALTER EXTENSION fuzzystrmatch UPDATE", "ALTER EXTENSION fuzzystrmatch UPDATE TO '1.2'"],
      {
        rejects: [
          "ALTER EXTENSION fuzzystrmatch",
          "ALTER EXTENSION fuzzystrmatch UPDATE TO",
          "ALTER EXTENSION fuzzystrmatch UPDATE TO 1.2",
          "ALTER EXTENSION fuzzystrmatch UPDATE '1.2'",
          "ALTER EXTENSION fuzzystrmatch UPDATE UPDATE",
          "ALTER EXTENSION fuzzystrmatch SET SCHEMA",
          "ALTER EXTENSION fuzzystrmatch ADD",
          "ALTER EXTENSION fuzzystrmatch ADD TABLE",
          "ALTER EXTENSION select UPDATE",
          "DROP EXTENSION",
          "DROP EXTENSION fuzzystrmatch,",
          "DROP EXTENSION IF EXISTS",
          "DROP EXTENSION fuzzystrmatch CASCADE RESTRICT",
        ],
        setup: "CREATE EXTENSION fuzzystrmatch VERSION '1.1'",
      },
    ),
    item(
      "ALTER EXTENSION … SET SCHEMA",
      altExt,
      ["ALTER EXTENSION fuzzystrmatch SET SCHEMA obj_s"],
      { setup: join(extSetup, "CREATE SCHEMA obj_s") },
    ),
    ...memberKinds.map((member) =>
      item(
        `ALTER EXTENSION … ADD ${member.kind}`,
        altExt,
        [`ALTER EXTENSION fuzzystrmatch ADD ${member.kind} ${member.target}`],
        { setup: join(extSetup, member.setup) },
      ),
    ),
    ...memberKinds.map((member) =>
      item(
        `ALTER EXTENSION … DROP ${member.kind}`,
        altExt,
        [`ALTER EXTENSION fuzzystrmatch DROP ${member.kind} ${member.target}`],
        {
          setup: join(
            extSetup,
            member.setup,
            `ALTER EXTENSION fuzzystrmatch ADD ${member.kind} ${member.target}`,
          ),
        },
      ),
    ),
    item(
      "ALTER EXTENSION … ADD AGGREGATE … ( aggregate_signature )",
      altExt,
      [
        "ALTER EXTENSION fuzzystrmatch ADD AGGREGATE obj_ag_star(*)",
        "ALTER EXTENSION fuzzystrmatch ADD AGGREGATE obj_ag_os(float8 ORDER BY anyelement)",
      ],
      { setup: join(extSetup, aggSetup) },
    ),
    item(
      "DROP EXTENSION",
      doc("dropextension"),
      [
        "DROP EXTENSION fuzzystrmatch",
        "DROP EXTENSION IF EXISTS fuzzystrmatch",
        "DROP EXTENSION fuzzystrmatch, pg_trgm",
        "DROP EXTENSION fuzzystrmatch CASCADE",
        "DROP EXTENSION fuzzystrmatch RESTRICT",
      ],
      { setup: join(extSetup, "CREATE EXTENSION pg_trgm") },
    ),
  ],
  title: "EXTENSION",
};

// ---------------------------------------------------------------------------------------------
// Foreign data wrappers, servers, user mappings

const fdw = doc("createforeigndatawrapper");
const altFdw = doc("alterforeigndatawrapper");
const fileFdw = "CREATE EXTENSION file_fdw";
const fdwExisting = "CREATE FOREIGN DATA WRAPPER obj_fdw OPTIONS (obj_opt 'a')";
const altSrv = doc("alterserver");
const srvExisting = join(
  "CREATE FOREIGN DATA WRAPPER obj_fdw",
  "CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw OPTIONS (obj_opt 'a')",
);
const mappingRole = roles("cov_obj_um");

const foreignDataWrappers: Section = {
  items: [
    item("CREATE FOREIGN DATA WRAPPER", fdw, ["CREATE FOREIGN DATA WRAPPER obj_fdw"], {
      rejects: [
        "CREATE FOREIGN DATA WRAPPER select",
        "CREATE FOREIGN DATA WRAPPER",
        "CREATE FOREIGN DATA WRAPPER obj_fdw HANDLER",
        "CREATE FOREIGN DATA WRAPPER obj_fdw OPTIONS (obj_opt 'a') HANDLER file_fdw_handler",
        "CREATE FOREIGN DATA WRAPPER obj_fdw OPTIONS ()",
        "CREATE FOREIGN DATA WRAPPER obj_fdw OPTIONS (obj_opt)",
        "CREATE FOREIGN DATA WRAPPER obj_fdw OPTIONS (ADD obj_opt 'a')",
        "CREATE FOREIGN DATA WRAPPER obj_fdw VALIDATOR",
      ],
    }),
    item(
      "CREATE FOREIGN DATA WRAPPER … HANDLER handler_function | NO HANDLER",
      fdw,
      [
        "CREATE FOREIGN DATA WRAPPER obj_fdw HANDLER file_fdw_handler",
        "CREATE FOREIGN DATA WRAPPER obj_fdw NO HANDLER",
      ],
      { setup: fileFdw },
    ),
    item(
      "CREATE FOREIGN DATA WRAPPER … VALIDATOR validator_function | NO VALIDATOR",
      fdw,
      [
        "CREATE FOREIGN DATA WRAPPER obj_fdw VALIDATOR file_fdw_validator",
        "CREATE FOREIGN DATA WRAPPER obj_fdw NO VALIDATOR",
        "CREATE FOREIGN DATA WRAPPER obj_fdw HANDLER file_fdw_handler VALIDATOR file_fdw_validator",
      ],
      { setup: fileFdw },
    ),
    item("CREATE FOREIGN DATA WRAPPER … OPTIONS ( option 'value' [, ...] )", fdw, [
      "CREATE FOREIGN DATA WRAPPER obj_fdw OPTIONS (obj_opt 'a')",
      "CREATE FOREIGN DATA WRAPPER obj_fdw NO HANDLER NO VALIDATOR OPTIONS (obj_opt 'a', obj_opt2 'b')",
    ]),
    item(
      "ALTER FOREIGN DATA WRAPPER … [ HANDLER handler_function | NO HANDLER ]",
      altFdw,
      [
        "ALTER FOREIGN DATA WRAPPER obj_fdw HANDLER file_fdw_handler",
        "ALTER FOREIGN DATA WRAPPER obj_fdw NO HANDLER",
      ],
      { setup: join(fileFdw, fdwExisting) },
    ),
    item(
      "ALTER FOREIGN DATA WRAPPER … [ VALIDATOR validator_function | NO VALIDATOR ]",
      altFdw,
      [
        "ALTER FOREIGN DATA WRAPPER obj_fdw VALIDATOR postgresql_fdw_validator",
        "ALTER FOREIGN DATA WRAPPER obj_fdw NO VALIDATOR",
        "ALTER FOREIGN DATA WRAPPER obj_fdw NO HANDLER NO VALIDATOR",
      ],
      { setup: "CREATE FOREIGN DATA WRAPPER obj_fdw" },
    ),
    item(
      "ALTER FOREIGN DATA WRAPPER … OPTIONS ( [ ADD | SET | DROP ] option ['value'] [, ...] )",
      altFdw,
      [
        "ALTER FOREIGN DATA WRAPPER obj_fdw OPTIONS (obj_opt2 'b')",
        "ALTER FOREIGN DATA WRAPPER obj_fdw OPTIONS (ADD obj_opt2 'b')",
        "ALTER FOREIGN DATA WRAPPER obj_fdw OPTIONS (SET obj_opt 'b')",
        "ALTER FOREIGN DATA WRAPPER obj_fdw OPTIONS (DROP obj_opt)",
        "ALTER FOREIGN DATA WRAPPER obj_fdw OPTIONS (ADD obj_opt2 'b', SET obj_opt 'c')",
      ],
      { setup: fdwExisting },
    ),
    item(
      "ALTER FOREIGN DATA WRAPPER … OWNER TO",
      altFdw,
      [
        "ALTER FOREIGN DATA WRAPPER obj_fdw OWNER TO cov_obj_super",
        "ALTER FOREIGN DATA WRAPPER obj_fdw OWNER TO CURRENT_USER",
      ],
      { cleanup: superOwner.cleanup, setup: join(fdwExisting, superOwner.setup) },
    ),
    item(
      "ALTER FOREIGN DATA WRAPPER … RENAME TO",
      altFdw,
      ["ALTER FOREIGN DATA WRAPPER obj_fdw RENAME TO obj_fdw2"],
      {
        rejects: [
          "ALTER FOREIGN DATA WRAPPER obj_fdw",
          "ALTER FOREIGN DATA WRAPPER obj_fdw RENAME TO",
          "ALTER FOREIGN DATA WRAPPER obj_fdw OPTIONS (obj_opt2 'b') HANDLER file_fdw_handler",
          "ALTER FOREIGN DATA WRAPPER obj_fdw OPTIONS ()",
          "ALTER FOREIGN DATA WRAPPER obj_fdw OPTIONS (DROP obj_opt 'a')",
          "ALTER FOREIGN DATA WRAPPER obj_fdw OWNER TO",
          "ALTER FOREIGN DATA WRAPPER select RENAME TO obj_fdw2",
        ],
        setup: fdwExisting,
      },
    ),
    item(
      "DROP FOREIGN DATA WRAPPER",
      doc("dropforeigndatawrapper"),
      [
        "DROP FOREIGN DATA WRAPPER obj_fdw",
        "DROP FOREIGN DATA WRAPPER IF EXISTS obj_fdw",
        "DROP FOREIGN DATA WRAPPER obj_fdw, obj_fdw2",
        "DROP FOREIGN DATA WRAPPER obj_fdw CASCADE",
        "DROP FOREIGN DATA WRAPPER obj_fdw RESTRICT",
      ],
      {
        rejects: [
          "DROP FOREIGN DATA WRAPPER",
          "DROP FOREIGN DATA WRAPPER obj_fdw CASCADE RESTRICT",
          "DROP FOREIGN DATA WRAPPER IF obj_fdw",
        ],
        setup: join(fdwExisting, "CREATE FOREIGN DATA WRAPPER obj_fdw2"),
      },
    ),
    item(
      "CREATE SERVER",
      doc("createserver"),
      [
        "CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw",
        "CREATE SERVER IF NOT EXISTS obj_srv FOREIGN DATA WRAPPER obj_fdw",
      ],
      {
        rejects: [
          "CREATE SERVER obj_srv",
          "CREATE SERVER select FOREIGN DATA WRAPPER obj_fdw",
          "CREATE SERVER obj_srv OPTIONS (obj_opt 'a') FOREIGN DATA WRAPPER obj_fdw",
          "CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw TYPE 'obj'",
          "CREATE SERVER obj_srv VERSION '1.0' TYPE 'obj' FOREIGN DATA WRAPPER obj_fdw",
          "CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw OPTIONS (obj_opt 'a') VERSION '1.0'",
          "CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw OPTIONS ()",
          "CREATE SERVER obj_srv FOREIGN DATA WRAPPER",
          "CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw VERSION",
        ],
        setup: "CREATE FOREIGN DATA WRAPPER obj_fdw",
      },
    ),
    item(
      "CREATE SERVER … TYPE 'server_type' VERSION 'server_version'",
      doc("createserver"),
      [
        "CREATE SERVER obj_srv TYPE 'obj' FOREIGN DATA WRAPPER obj_fdw",
        "CREATE SERVER obj_srv VERSION '1.0' FOREIGN DATA WRAPPER obj_fdw",
        "CREATE SERVER obj_srv TYPE 'obj' VERSION '1.0' FOREIGN DATA WRAPPER obj_fdw",
      ],
      { setup: "CREATE FOREIGN DATA WRAPPER obj_fdw" },
    ),
    item(
      "CREATE SERVER … OPTIONS ( option 'value' [, ...] )",
      doc("createserver"),
      ["CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw OPTIONS (obj_host 'h', obj_port '1')"],
      { setup: "CREATE FOREIGN DATA WRAPPER obj_fdw" },
    ),
    item(
      "ALTER SERVER … [ VERSION 'new_version' ] [ OPTIONS ( … ) ]",
      altSrv,
      [
        "ALTER SERVER obj_srv VERSION '2.0'",
        "ALTER SERVER obj_srv OPTIONS (obj_opt2 'b')",
        "ALTER SERVER obj_srv OPTIONS (ADD obj_opt2 'b', SET obj_opt 'c')",
        "ALTER SERVER obj_srv OPTIONS (DROP obj_opt)",
        "ALTER SERVER obj_srv VERSION '2.0' OPTIONS (SET obj_opt 'c')",
      ],
      { setup: srvExisting },
    ),
    item(
      "ALTER SERVER … OWNER TO",
      altSrv,
      ["ALTER SERVER obj_srv OWNER TO cov_obj_super", "ALTER SERVER obj_srv OWNER TO SESSION_USER"],
      { cleanup: superOwner.cleanup, setup: join(srvExisting, superOwner.setup) },
    ),
    item("ALTER SERVER … RENAME TO", altSrv, ["ALTER SERVER obj_srv RENAME TO obj_srv2"], {
      rejects: [
        "ALTER SERVER obj_srv",
        "ALTER SERVER obj_srv RENAME TO",
        "ALTER SERVER obj_srv OPTIONS (SET obj_opt 'c') VERSION '2.0'",
        "ALTER SERVER obj_srv TYPE 'obj'",
        "ALTER SERVER obj_srv OPTIONS ()",
        "ALTER SERVER obj_srv OWNER TO",
        "ALTER SERVER select VERSION '2.0'",
      ],
      setup: srvExisting,
    }),
    item(
      "DROP SERVER",
      doc("dropserver"),
      [
        "DROP SERVER obj_srv",
        "DROP SERVER IF EXISTS obj_srv",
        "DROP SERVER obj_srv, obj_srv2",
        "DROP SERVER obj_srv CASCADE",
        "DROP SERVER obj_srv RESTRICT",
      ],
      {
        rejects: ["DROP SERVER", "DROP SERVER obj_srv CASCADE RESTRICT"],
        setup: join(srvExisting, "CREATE SERVER obj_srv2 FOREIGN DATA WRAPPER obj_fdw"),
      },
    ),
    item(
      "CREATE USER MAPPING FOR { user_name | USER | CURRENT_ROLE | CURRENT_USER | PUBLIC } SERVER",
      doc("createusermapping"),
      [
        "CREATE USER MAPPING FOR cov_obj_um SERVER obj_srv",
        "CREATE USER MAPPING FOR USER SERVER obj_srv",
        "CREATE USER MAPPING FOR CURRENT_ROLE SERVER obj_srv",
        "CREATE USER MAPPING FOR CURRENT_USER SERVER obj_srv",
        "CREATE USER MAPPING FOR PUBLIC SERVER obj_srv",
      ],
      {
        cleanup: mappingRole.cleanup,
        rejects: [
          "CREATE USER MAPPING FOR PUBLIC",
          "CREATE USER MAPPING FOR SERVER obj_srv",
          "CREATE USER MAPPING SERVER obj_srv",
          "CREATE USER MAPPING FOR select SERVER obj_srv",
          "CREATE USER MAPPING FOR PUBLIC OPTIONS (obj_user 'u') SERVER obj_srv",
          "CREATE USER MAPPING FOR PUBLIC SERVER obj_srv OPTIONS ()",
          "CREATE USER MAPPING FOR PUBLIC SERVER obj_srv OPTIONS (obj_user)",
          "CREATE USER MAPPING IF EXISTS FOR PUBLIC SERVER obj_srv",
        ],
        setup: join(srvExisting, mappingRole.setup),
      },
    ),
    item(
      "CREATE USER MAPPING IF NOT EXISTS … OPTIONS ( option 'value' [, ...] )",
      doc("createusermapping"),
      [
        "CREATE USER MAPPING IF NOT EXISTS FOR PUBLIC SERVER obj_srv",
        "CREATE USER MAPPING FOR PUBLIC SERVER obj_srv OPTIONS (obj_user 'u', obj_password 'p')",
      ],
      { setup: srvExisting },
    ),
    item(
      "ALTER USER MAPPING FOR … SERVER … OPTIONS ( [ ADD | SET | DROP ] option ['value'] [, ...] )",
      doc("alterusermapping"),
      [
        "ALTER USER MAPPING FOR cov_obj_um SERVER obj_srv OPTIONS (obj_user 'u')",
        "ALTER USER MAPPING FOR USER SERVER obj_srv OPTIONS (ADD obj_user 'u')",
        "ALTER USER MAPPING FOR CURRENT_ROLE SERVER obj_srv OPTIONS (SET obj_opt 'b')",
        "ALTER USER MAPPING FOR CURRENT_USER SERVER obj_srv OPTIONS (DROP obj_opt)",
        "ALTER USER MAPPING FOR SESSION_USER SERVER obj_srv OPTIONS (ADD obj_user 'u', SET obj_opt 'b')",
        "ALTER USER MAPPING FOR PUBLIC SERVER obj_srv OPTIONS (SET obj_opt 'b')",
      ],
      {
        cleanup: mappingRole.cleanup,
        rejects: [
          "ALTER USER MAPPING FOR PUBLIC SERVER obj_srv",
          "ALTER USER MAPPING FOR PUBLIC OPTIONS (SET obj_opt 'b')",
          "ALTER USER MAPPING FOR SERVER obj_srv OPTIONS (SET obj_opt 'b')",
          "ALTER USER MAPPING SERVER obj_srv OPTIONS (SET obj_opt 'b')",
          "ALTER USER MAPPING FOR PUBLIC SERVER obj_srv OPTIONS ()",
          "ALTER USER MAPPING FOR PUBLIC SERVER obj_srv OPTIONS (DROP obj_opt 'a')",
          "ALTER USER MAPPING IF EXISTS FOR PUBLIC SERVER obj_srv OPTIONS (SET obj_opt 'b')",
        ],
        setup: join(
          srvExisting,
          mappingRole.setup,
          "CREATE USER MAPPING FOR cov_obj_um SERVER obj_srv",
          "CREATE USER MAPPING FOR CURRENT_USER SERVER obj_srv OPTIONS (obj_opt 'a')",
          "CREATE USER MAPPING FOR PUBLIC SERVER obj_srv OPTIONS (obj_opt 'a')",
        ),
      },
    ),
    item(
      "DROP USER MAPPING",
      doc("dropusermapping"),
      [
        "DROP USER MAPPING FOR cov_obj_um SERVER obj_srv",
        "DROP USER MAPPING IF EXISTS FOR cov_obj_um SERVER obj_srv",
        "DROP USER MAPPING FOR USER SERVER obj_srv",
        "DROP USER MAPPING FOR CURRENT_ROLE SERVER obj_srv",
        "DROP USER MAPPING FOR CURRENT_USER SERVER obj_srv",
        "DROP USER MAPPING FOR PUBLIC SERVER obj_srv",
      ],
      {
        cleanup: mappingRole.cleanup,
        rejects: [
          "DROP USER MAPPING FOR PUBLIC",
          "DROP USER MAPPING FOR SERVER obj_srv",
          "DROP USER MAPPING SERVER obj_srv",
          "DROP USER MAPPING FOR PUBLIC SERVER obj_srv CASCADE",
          "DROP USER MAPPING FOR select SERVER obj_srv",
          "DROP USER MAPPING IF EXISTS FOR PUBLIC",
        ],
        setup: join(
          srvExisting,
          mappingRole.setup,
          "CREATE USER MAPPING FOR cov_obj_um SERVER obj_srv",
          "CREATE USER MAPPING FOR CURRENT_USER SERVER obj_srv",
          "CREATE USER MAPPING FOR PUBLIC SERVER obj_srv",
        ),
      },
    ),
  ],
  title: "FOREIGN DATA WRAPPER, SERVER, USER MAPPING",
};

// ---------------------------------------------------------------------------------------------
// Foreign tables

const ft = doc("createforeigntable");
const altFt = doc("alterforeigntable");
const ftExisting = join(
  fdwServer,
  "CREATE FOREIGN TABLE obj_ft (a int, b int, t text) SERVER obj_srv OPTIONS (obj_opt 'a')",
);
const ftCreate = (columns: string) => `CREATE FOREIGN TABLE obj_ft (${columns}) SERVER obj_srv`;

const foreignTables: Section = {
  items: [
    item(
      "CREATE FOREIGN TABLE … SERVER server_name",
      ft,
      [
        ftCreate("a int"),
        "CREATE FOREIGN TABLE public.obj_ft (a int, b text) SERVER obj_srv",
        "CREATE FOREIGN TABLE obj_ft () SERVER obj_srv",
      ],
      {
        rejects: [
          "CREATE FOREIGN TABLE obj_ft (a int)",
          "CREATE FOREIGN TABLE obj_ft () OPTIONS (obj_opt 'a')",
          "CREATE FOREIGN TABLE obj_ft (a int) OPTIONS (obj_opt 'a') SERVER obj_srv",
          "CREATE FOREIGN TABLE obj_ft (a int) PARTITION BY RANGE (a) SERVER obj_srv",
          "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv PARTITION BY RANGE (a)",
          "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv INHERITS (obj_parent)",
          "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv WITH (fillfactor = 10)",
          "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv TABLESPACE pg_default",
          "CREATE FOREIGN TABLE select (a int) SERVER obj_srv",
          "CREATE FOREIGN TABLE obj_ft (a int) SERVER select",
          "CREATE FOREIGN TABLE obj_ft (a int) SERVER",
          "CREATE UNLOGGED FOREIGN TABLE obj_ft (a int) SERVER obj_srv",
          "CREATE TEMPORARY FOREIGN TABLE obj_ft (a int) SERVER obj_srv",
          "CREATE FOREIGN TABLE obj_ft (a int,) SERVER obj_srv",
          "CREATE FOREIGN TABLE obj_ft PARTITION OF obj_parent SERVER obj_srv",
          "CREATE FOREIGN TABLE obj_ft PARTITION OF obj_parent DEFAULT",
          "CREATE FOREIGN TABLE obj_ft (a int) PARTITION OF obj_parent DEFAULT SERVER obj_srv",
        ],
        setup: fdwServer,
      },
    ),
    item(
      "CREATE FOREIGN TABLE IF NOT EXISTS",
      ft,
      ["CREATE FOREIGN TABLE IF NOT EXISTS obj_ft (a int) SERVER obj_srv"],
      { setup: fdwServer },
    ),
    item(
      "CREATE FOREIGN TABLE … column OPTIONS ( option 'value' [, ...] )",
      ft,
      [
        ftCreate("a int OPTIONS (obj_column 'x')"),
        ftCreate("a int OPTIONS (obj_column 'x', obj_other 'y') NOT NULL"),
      ],
      { setup: fdwServer },
    ),
    item("CREATE FOREIGN TABLE … column COLLATE collation", ft, [ftCreate(`t text COLLATE "C"`)], {
      setup: fdwServer,
    }),
    item(
      "CREATE FOREIGN TABLE … column_constraint",
      ft,
      [
        ftCreate("a int CONSTRAINT obj_nn NOT NULL"),
        ftCreate("a int NOT NULL"),
        ftCreate("a int NOT NULL NO INHERIT"),
        ftCreate("a int NULL"),
        ftCreate("a int CHECK (a > 0)"),
        ftCreate("a int CHECK (a > 0) NO INHERIT"),
        ftCreate("a int DEFAULT 1"),
        ftCreate("a int, b int GENERATED ALWAYS AS (a * 2) STORED"),
        ftCreate("a int, b int GENERATED ALWAYS AS (a * 2)"),
        ftCreate("a int, b int GENERATED ALWAYS AS (a * 2) VIRTUAL"),
      ],
      { setup: fdwServer },
    ),
    item(
      "CREATE FOREIGN TABLE … constraint [ ENFORCED | NOT ENFORCED ]",
      ft,
      [
        ftCreate("a int CHECK (a > 0) ENFORCED"),
        ftCreate("a int CHECK (a > 0) NOT ENFORCED"),
        ftCreate("a int, CHECK (a > 0) NOT ENFORCED"),
      ],
      { setup: fdwServer },
    ),
    item(
      "CREATE FOREIGN TABLE … table_constraint",
      ft,
      [
        ftCreate("a int, CONSTRAINT obj_ck CHECK (a > 0)"),
        ftCreate("a int, CHECK (a > 0) NO INHERIT"),
        ftCreate("a int, NOT NULL a"),
        ftCreate("a int, CONSTRAINT obj_nn NOT NULL a NO INHERIT"),
      ],
      { setup: fdwServer },
    ),
    item(
      "CREATE FOREIGN TABLE … LIKE source_table [ like_option ... ]",
      ft,
      [
        ftCreate("LIKE obj_src"),
        ftCreate("LIKE obj_src INCLUDING COMMENTS"),
        ftCreate("LIKE obj_src INCLUDING CONSTRAINTS"),
        ftCreate("LIKE obj_src INCLUDING DEFAULTS"),
        ftCreate("LIKE obj_src INCLUDING GENERATED"),
        ftCreate("LIKE obj_src INCLUDING STATISTICS"),
        ftCreate("LIKE obj_src INCLUDING ALL"),
        ftCreate("LIKE obj_src EXCLUDING ALL"),
        ftCreate("LIKE obj_src INCLUDING ALL EXCLUDING COMMENTS"),
        ftCreate("c int, LIKE obj_src"),
      ],
      { setup: join(fdwServer, "CREATE TABLE obj_src (a int DEFAULT 1 CHECK (a > 0))") },
    ),
    item(
      "CREATE FOREIGN TABLE … INHERITS ( parent_table [, ...] )",
      ft,
      [
        "CREATE FOREIGN TABLE obj_ft (a int) INHERITS (obj_parent) SERVER obj_srv",
        "CREATE FOREIGN TABLE obj_ft () INHERITS (obj_parent, obj_parent2) SERVER obj_srv",
      ],
      {
        setup: join(
          fdwServer,
          "CREATE TABLE obj_parent (a int)",
          "CREATE TABLE obj_parent2 (b int)",
        ),
      },
    ),
    item(
      "CREATE FOREIGN TABLE … OPTIONS ( option 'value' [, ...] )",
      ft,
      [
        "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv OPTIONS (obj_opt 'a')",
        "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv OPTIONS (obj_opt 'a', obj_opt2 'b')",
      ],
      {
        rejects: [
          "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv OPTIONS ()",
          "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv OPTIONS (obj_opt)",
          "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv OPTIONS (SET obj_opt 'a')",
          "CREATE FOREIGN TABLE obj_ft (a int) SERVER obj_srv OPTIONS (obj_opt 'a',)",
          "CREATE FOREIGN TABLE obj_ft (a int OPTIONS ()) SERVER obj_srv",
          "CREATE FOREIGN TABLE obj_ft (a int OPTIONS (obj_column)) SERVER obj_srv",
          "CREATE FOREIGN TABLE obj_ft (a int OPTIONS (ADD obj_column 'x')) SERVER obj_srv",
        ],
        setup: fdwServer,
      },
    ),
    item(
      "CREATE FOREIGN TABLE … PARTITION OF parent_table FOR VALUES partition_bound_spec",
      ft,
      [
        "CREATE FOREIGN TABLE obj_ftp PARTITION OF obj_list FOR VALUES IN (1) SERVER obj_srv",
        "CREATE FOREIGN TABLE obj_ftp PARTITION OF obj_list FOR VALUES IN (1, 2) SERVER obj_srv",
        "CREATE FOREIGN TABLE obj_ftp PARTITION OF obj_range FOR VALUES FROM (1) TO (10) SERVER obj_srv",
        "CREATE FOREIGN TABLE obj_ftp PARTITION OF obj_range FOR VALUES FROM (MINVALUE) TO (MAXVALUE) SERVER obj_srv",
        "CREATE FOREIGN TABLE obj_ftp PARTITION OF obj_hash FOR VALUES WITH (MODULUS 2, REMAINDER 0) SERVER obj_srv",
        "CREATE FOREIGN TABLE IF NOT EXISTS obj_ftp PARTITION OF obj_list FOR VALUES IN (3) SERVER obj_srv OPTIONS (obj_opt 'a')",
      ],
      {
        setup: join(
          fdwServer,
          "CREATE TABLE obj_list (a int, b text) PARTITION BY LIST (a)",
          "CREATE TABLE obj_range (a int, b text) PARTITION BY RANGE (a)",
          "CREATE TABLE obj_hash (a int, b text) PARTITION BY HASH (a)",
        ),
      },
    ),
    item(
      "CREATE FOREIGN TABLE … PARTITION OF parent_table DEFAULT",
      ft,
      ["CREATE FOREIGN TABLE obj_ftp PARTITION OF obj_list DEFAULT SERVER obj_srv"],
      { setup: join(fdwServer, "CREATE TABLE obj_list (a int, b text) PARTITION BY LIST (a)") },
    ),
    item(
      "CREATE FOREIGN TABLE … PARTITION OF parent_table ( column [ WITH OPTIONS ] constraint | table_constraint )",
      ft,
      [
        "CREATE FOREIGN TABLE obj_ftp PARTITION OF obj_list (b WITH OPTIONS NOT NULL) FOR VALUES IN (1) SERVER obj_srv",
        "CREATE FOREIGN TABLE obj_ftp PARTITION OF obj_list (b DEFAULT 'x') FOR VALUES IN (1) SERVER obj_srv",
        "CREATE FOREIGN TABLE obj_ftp PARTITION OF obj_list (CONSTRAINT obj_ck CHECK (a > 0), b NOT NULL) FOR VALUES IN (1) SERVER obj_srv",
      ],
      { setup: join(fdwServer, "CREATE TABLE obj_list (a int, b text) PARTITION BY LIST (a)") },
    ),
    item(
      "ALTER FOREIGN TABLE [ IF EXISTS ] [ ONLY ] name [ * ] action [, ...]",
      altFt,
      [
        "ALTER FOREIGN TABLE IF EXISTS obj_ft ALTER COLUMN a SET DEFAULT 1",
        "ALTER FOREIGN TABLE ONLY obj_ft ALTER COLUMN a SET DEFAULT 1",
        "ALTER FOREIGN TABLE obj_ft * ALTER COLUMN a SET DEFAULT 1",
        "ALTER FOREIGN TABLE public.obj_ft ALTER COLUMN a SET DEFAULT 1, ALTER COLUMN b SET DEFAULT 2",
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE … ADD [ COLUMN ] [ IF NOT EXISTS ] column_name data_type [ COLLATE collation ] [ column_constraint [ ... ] ]",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft ADD COLUMN c int",
        "ALTER FOREIGN TABLE obj_ft ADD c int",
        "ALTER FOREIGN TABLE obj_ft ADD COLUMN IF NOT EXISTS c int",
        `ALTER FOREIGN TABLE obj_ft ADD COLUMN c text COLLATE "C"`,
        "ALTER FOREIGN TABLE obj_ft ADD COLUMN c int NOT NULL DEFAULT 0",
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE … DROP [ COLUMN ] [ IF EXISTS ] column_name [ RESTRICT | CASCADE ]",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft DROP COLUMN b",
        "ALTER FOREIGN TABLE obj_ft DROP b",
        "ALTER FOREIGN TABLE obj_ft DROP COLUMN IF EXISTS b",
        "ALTER FOREIGN TABLE obj_ft DROP COLUMN b RESTRICT",
        "ALTER FOREIGN TABLE obj_ft DROP COLUMN b CASCADE",
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE … ALTER [ COLUMN ] column_name [ SET DATA ] TYPE data_type [ COLLATE collation ]",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN a TYPE bigint",
        "ALTER FOREIGN TABLE obj_ft ALTER a SET DATA TYPE bigint",
        `ALTER FOREIGN TABLE obj_ft ALTER COLUMN t TYPE text COLLATE "C"`,
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE … ALTER [ COLUMN ] column_name { SET DEFAULT expression | DROP DEFAULT }",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN a SET DEFAULT 0",
        "ALTER FOREIGN TABLE obj_ft ALTER a DROP DEFAULT",
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE … ALTER [ COLUMN ] column_name { SET | DROP } NOT NULL",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN a SET NOT NULL",
        "ALTER FOREIGN TABLE obj_ft ALTER a DROP NOT NULL",
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE … ALTER [ COLUMN ] column_name SET STATISTICS integer",
      altFt,
      ["ALTER FOREIGN TABLE obj_ft ALTER COLUMN a SET STATISTICS 100"],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE … ALTER [ COLUMN ] column_name { SET | RESET } ( attribute_option … )",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN a SET (n_distinct = 10)",
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN a SET (n_distinct = 10, n_distinct_inherited = 5)",
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN a RESET (n_distinct)",
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE … ALTER [ COLUMN ] column_name SET STORAGE { PLAIN | EXTERNAL | EXTENDED | MAIN | DEFAULT }",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN t SET STORAGE PLAIN",
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN t SET STORAGE EXTERNAL",
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN t SET STORAGE EXTENDED",
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN t SET STORAGE MAIN",
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN t SET STORAGE DEFAULT",
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE … ALTER [ COLUMN ] column_name OPTIONS ( [ ADD | SET | DROP ] option ['value'] [, ...] )",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN a OPTIONS (obj_column 'x')",
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN a OPTIONS (ADD obj_column 'x')",
        "ALTER FOREIGN TABLE obj_ft ALTER COLUMN b OPTIONS (SET obj_column 'y')",
        "ALTER FOREIGN TABLE obj_ft ALTER b OPTIONS (DROP obj_column)",
      ],
      {
        setup: join(
          ftExisting,
          "ALTER FOREIGN TABLE obj_ft ALTER COLUMN b OPTIONS (obj_column 'x')",
        ),
      },
    ),
    item(
      "ALTER FOREIGN TABLE … ADD table_constraint [ NOT VALID ]",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft ADD CONSTRAINT obj_ck CHECK (a > 0)",
        "ALTER FOREIGN TABLE obj_ft ADD CHECK (a > 0) NOT VALID",
      ],
      {
        rejects: [
          "ALTER FOREIGN TABLE obj_ft",
          "ALTER FOREIGN TABLE obj_ft OPTIONS ()",
          "ALTER FOREIGN TABLE obj_ft OPTIONS (obj_opt)",
          "ALTER FOREIGN TABLE obj_ft ADD COLUMN",
          "ALTER FOREIGN TABLE obj_ft ADD COLUMN c",
          "ALTER FOREIGN TABLE obj_ft ATTACH PARTITION obj_part DEFAULT",
          "ALTER FOREIGN TABLE obj_ft DETACH PARTITION obj_part",
          "ALTER FOREIGN TABLE obj_ft RENAME CONSTRAINT obj_ck TO obj_ck2",
          "ALTER FOREIGN TABLE obj_ft RENAME COLUMN a",
          "ALTER FOREIGN TABLE obj_ft RENAME TO",
          "ALTER FOREIGN TABLE obj_ft SET SCHEMA",
          "ALTER FOREIGN TABLE obj_ft OWNER TO",
          "ALTER FOREIGN TABLE obj_ft ALTER COLUMN a OPTIONS",
          "ALTER FOREIGN TABLE obj_ft ALTER COLUMN a OPTIONS (ADD obj_column)",
          "ALTER FOREIGN TABLE obj_ft ADD CHECK (a > 0) NOT VALID NOT VALID NO",
          "ALTER FOREIGN TABLE obj_ft ADD COLUMN c int,",
          "ALTER FOREIGN TABLE IF EXISTS",
          "ALTER FOREIGN TABLE select ADD COLUMN c int",
        ],
        setup: ftExisting,
      },
    ),
    item(
      "ALTER FOREIGN TABLE … VALIDATE CONSTRAINT constraint_name",
      altFt,
      ["ALTER FOREIGN TABLE obj_ft VALIDATE CONSTRAINT obj_ck"],
      {
        setup: join(
          ftExisting,
          "ALTER FOREIGN TABLE obj_ft ADD CONSTRAINT obj_ck CHECK (a > 0) NOT VALID",
        ),
      },
    ),
    item(
      "ALTER FOREIGN TABLE … DROP CONSTRAINT [ IF EXISTS ] constraint_name [ RESTRICT | CASCADE ]",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft DROP CONSTRAINT obj_ck",
        "ALTER FOREIGN TABLE obj_ft DROP CONSTRAINT IF EXISTS obj_ck",
        "ALTER FOREIGN TABLE obj_ft DROP CONSTRAINT obj_ck RESTRICT",
        "ALTER FOREIGN TABLE obj_ft DROP CONSTRAINT obj_ck CASCADE",
      ],
      { setup: join(ftExisting, "ALTER FOREIGN TABLE obj_ft ADD CONSTRAINT obj_ck CHECK (a > 0)") },
    ),
    item(
      "ALTER FOREIGN TABLE … { DISABLE | ENABLE [ REPLICA | ALWAYS ] } TRIGGER",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft DISABLE TRIGGER obj_ft_trig",
        "ALTER FOREIGN TABLE obj_ft DISABLE TRIGGER ALL",
        "ALTER FOREIGN TABLE obj_ft DISABLE TRIGGER USER",
        "ALTER FOREIGN TABLE obj_ft ENABLE TRIGGER obj_ft_trig",
        "ALTER FOREIGN TABLE obj_ft ENABLE TRIGGER ALL",
        "ALTER FOREIGN TABLE obj_ft ENABLE TRIGGER USER",
        "ALTER FOREIGN TABLE obj_ft ENABLE REPLICA TRIGGER obj_ft_trig",
        "ALTER FOREIGN TABLE obj_ft ENABLE ALWAYS TRIGGER obj_ft_trig",
      ],
      {
        setup: join(
          ftExisting,
          trgFunction,
          "CREATE TRIGGER obj_ft_trig AFTER INSERT ON obj_ft FOR EACH ROW EXECUTE FUNCTION obj_trg()",
        ),
      },
    ),
    item(
      "ALTER FOREIGN TABLE … SET WITHOUT OIDS",
      altFt,
      ["ALTER FOREIGN TABLE obj_ft SET WITHOUT OIDS"],
      {
        setup: ftExisting,
      },
    ),
    item(
      "ALTER FOREIGN TABLE … [ NO ] INHERIT parent_table",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft INHERIT obj_parent",
        "ALTER FOREIGN TABLE obj_ft NO INHERIT obj_parent2",
      ],
      {
        setup: join(
          ftExisting,
          "CREATE TABLE obj_parent (a int)",
          "CREATE TABLE obj_parent2 (a int)",
          "ALTER FOREIGN TABLE obj_ft INHERIT obj_parent2",
        ),
      },
    ),
    item(
      "ALTER FOREIGN TABLE … OWNER TO",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft OWNER TO cov_obj_owner",
        "ALTER FOREIGN TABLE obj_ft OWNER TO CURRENT_USER",
      ],
      { cleanup: owner.cleanup, setup: join(ftExisting, owner.setup) },
    ),
    item(
      "ALTER FOREIGN TABLE … OPTIONS ( [ ADD | SET | DROP ] option ['value'] [, ...] )",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft OPTIONS (obj_opt2 'b')",
        "ALTER FOREIGN TABLE obj_ft OPTIONS (ADD obj_opt2 'b')",
        "ALTER FOREIGN TABLE obj_ft OPTIONS (SET obj_opt 'b')",
        "ALTER FOREIGN TABLE obj_ft OPTIONS (DROP obj_opt)",
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE … RENAME [ COLUMN ] column_name TO new_column_name",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft RENAME COLUMN a TO z",
        "ALTER FOREIGN TABLE obj_ft RENAME a TO z",
        "ALTER FOREIGN TABLE IF EXISTS ONLY obj_ft RENAME COLUMN a TO z",
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE [ IF EXISTS ] name RENAME TO new_name",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft RENAME TO obj_ft2",
        "ALTER FOREIGN TABLE IF EXISTS obj_ft RENAME TO obj_ft2",
      ],
      { setup: ftExisting },
    ),
    item(
      "ALTER FOREIGN TABLE [ IF EXISTS ] name SET SCHEMA new_schema",
      altFt,
      [
        "ALTER FOREIGN TABLE obj_ft SET SCHEMA obj_s",
        "ALTER FOREIGN TABLE IF EXISTS obj_ft SET SCHEMA obj_s",
      ],
      { setup: join(ftExisting, "CREATE SCHEMA obj_s") },
    ),
    item(
      "DROP FOREIGN TABLE",
      doc("dropforeigntable"),
      [
        "DROP FOREIGN TABLE obj_ft",
        "DROP FOREIGN TABLE IF EXISTS obj_ft",
        "DROP FOREIGN TABLE obj_ft, obj_ft2",
        "DROP FOREIGN TABLE obj_ft CASCADE",
        "DROP FOREIGN TABLE obj_ft RESTRICT",
      ],
      {
        rejects: [
          "DROP FOREIGN TABLE",
          "DROP FOREIGN TABLE obj_ft CASCADE RESTRICT",
          "DROP FOREIGN TABLE IF obj_ft",
          "DROP FOREIGN TABLE obj_ft,",
        ],
        setup: join(ftExisting, "CREATE FOREIGN TABLE obj_ft2 (a int) SERVER obj_srv"),
      },
    ),
  ],
  title: "FOREIGN TABLE",
};

// IMPORT FOREIGN SCHEMA needs a wrapper that implements it: postgres_fdw, back to this database.
const importSetup = join(
  "CREATE EXTENSION postgres_fdw",
  "DO $$BEGIN EXECUTE format('CREATE SERVER obj_pg FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host %L, port %L, dbname %L)', current_setting('unix_socket_directories'), current_setting('port'), current_database()); END$$",
  "DO $$BEGIN EXECUTE format('CREATE USER MAPPING FOR CURRENT_USER SERVER obj_pg OPTIONS (user %L)', current_user); END$$",
  "CREATE SCHEMA obj_remote",
  "CREATE TABLE obj_remote.obj_rt (a int)",
  "CREATE TABLE obj_remote.obj_rt2 (a int)",
  "CREATE SCHEMA obj_local",
);

const importForeignSchema: Section = {
  items: [
    item(
      "IMPORT FOREIGN SCHEMA … FROM SERVER … INTO",
      doc("importforeignschema"),
      ["IMPORT FOREIGN SCHEMA obj_remote FROM SERVER obj_pg INTO obj_local"],
      {
        rejects: [
          "IMPORT FOREIGN SCHEMA obj_remote INTO obj_local",
          "IMPORT FOREIGN SCHEMA obj_remote FROM SERVER obj_pg",
          "IMPORT FOREIGN SCHEMA obj_remote FROM obj_pg INTO obj_local",
          "IMPORT FOREIGN SCHEMA FROM SERVER obj_pg INTO obj_local",
          "IMPORT FOREIGN SCHEMA select FROM SERVER obj_pg INTO obj_local",
          "IMPORT FOREIGN SCHEMA obj_remote FROM SERVER select INTO obj_local",
          "IMPORT FOREIGN SCHEMA obj_remote FROM SERVER obj_pg INTO",
          "IMPORT FOREIGN SCHEMA obj_remote INTO obj_local FROM SERVER obj_pg",
        ],
        setup: importSetup,
      },
    ),
    item(
      "IMPORT FOREIGN SCHEMA … { LIMIT TO | EXCEPT } ( table_name [, ...] )",
      doc("importforeignschema"),
      [
        "IMPORT FOREIGN SCHEMA obj_remote LIMIT TO (obj_rt) FROM SERVER obj_pg INTO obj_local",
        "IMPORT FOREIGN SCHEMA obj_remote LIMIT TO (obj_rt, obj_rt2) FROM SERVER obj_pg INTO obj_local",
        "IMPORT FOREIGN SCHEMA obj_remote EXCEPT (obj_rt) FROM SERVER obj_pg INTO obj_local",
      ],
      {
        rejects: [
          "IMPORT FOREIGN SCHEMA obj_remote FROM SERVER obj_pg INTO obj_local LIMIT TO (obj_rt)",
          "IMPORT FOREIGN SCHEMA obj_remote LIMIT TO () FROM SERVER obj_pg INTO obj_local",
          "IMPORT FOREIGN SCHEMA obj_remote LIMIT TO obj_rt FROM SERVER obj_pg INTO obj_local",
          "IMPORT FOREIGN SCHEMA obj_remote LIMIT TO (obj_rt) EXCEPT (obj_rt2) FROM SERVER obj_pg INTO obj_local",
          "IMPORT FOREIGN SCHEMA obj_remote EXCEPT () FROM SERVER obj_pg INTO obj_local",
          "IMPORT FOREIGN SCHEMA obj_remote LIMIT TO (obj_rt,) FROM SERVER obj_pg INTO obj_local",
        ],
        setup: importSetup,
      },
    ),
    item(
      "IMPORT FOREIGN SCHEMA … OPTIONS ( option 'value' [, ...] )",
      doc("importforeignschema"),
      [
        "IMPORT FOREIGN SCHEMA obj_remote FROM SERVER obj_pg INTO obj_local OPTIONS (import_default 'true')",
        "IMPORT FOREIGN SCHEMA obj_remote FROM SERVER obj_pg INTO obj_local OPTIONS (import_default 'true', import_not_null 'false')",
      ],
      {
        rejects: [
          "IMPORT FOREIGN SCHEMA obj_remote FROM SERVER obj_pg INTO obj_local OPTIONS ()",
          "IMPORT FOREIGN SCHEMA obj_remote FROM SERVER obj_pg INTO obj_local OPTIONS (import_default)",
          "IMPORT FOREIGN SCHEMA obj_remote OPTIONS (import_default 'true') FROM SERVER obj_pg INTO obj_local",
          "IMPORT FOREIGN SCHEMA obj_remote FROM SERVER obj_pg OPTIONS (import_default 'true') INTO obj_local",
          "IMPORT FOREIGN SCHEMA obj_remote FROM SERVER obj_pg INTO obj_local OPTIONS (ADD import_default 'true')",
        ],
        setup: importSetup,
      },
    ),
  ],
  title: "IMPORT FOREIGN SCHEMA",
};

// ---------------------------------------------------------------------------------------------
// Publications

const pub = doc("createpublication");
const altPub = doc("alterpublication");
const pubTables = join(
  "CREATE TABLE obj_tab (a int PRIMARY KEY, b int)",
  "CREATE TABLE obj_tab2 (a int PRIMARY KEY)",
  "CREATE SCHEMA obj_s",
  "CREATE SCHEMA obj_s2",
);
const pubExisting = join(pubTables, "CREATE PUBLICATION obj_pub FOR TABLE obj_tab");

const publications: Section = {
  items: [
    item("CREATE PUBLICATION", pub, ["CREATE PUBLICATION obj_pub"], {
      rejects: [
        "CREATE PUBLICATION",
        "CREATE PUBLICATION select",
        "CREATE PUBLICATION obj_pub FOR",
        "CREATE PUBLICATION obj_pub WITH (publish = 'insert') FOR TABLE obj_tab",
        "CREATE PUBLICATION obj_pub WITH ()",
        "CREATE PUBLICATION obj_pub WITH publish = 'insert'",
        "CREATE PUBLICATION obj_pub WITH (publish = 'insert',)",
        "CREATE PUBLICATION IF NOT EXISTS obj_pub",
        "CREATE PUBLICATION obj_pub, obj_pub2",
      ],
    }),
    item(
      "CREATE PUBLICATION … FOR ALL TABLES",
      doc("createpublication", "SQL-CREATEPUBLICATION-PARAMS-FOR-ALL-TABLES"),
      ["CREATE PUBLICATION obj_pub FOR ALL TABLES"],
      {
        rejects: [
          "CREATE PUBLICATION obj_pub FOR ALL",
          "CREATE PUBLICATION obj_pub FOR ALL TABLES, TABLE obj_tab",
          "CREATE PUBLICATION obj_pub FOR ALL TABLES FOR TABLE obj_tab",
          "CREATE PUBLICATION obj_pub FOR ALL TABLES IN SCHEMA obj_s",
          "CREATE PUBLICATION obj_pub FOR ALL TABLE",
        ],
      },
    ),
    item(
      "CREATE PUBLICATION … FOR TABLE [ ONLY ] table_name [ * ] [, ...]",
      doc("createpublication", "SQL-CREATEPUBLICATION-PARAMS-FOR-TABLE"),
      [
        "CREATE PUBLICATION obj_pub FOR TABLE obj_tab",
        "CREATE PUBLICATION obj_pub FOR TABLE public.obj_tab, obj_tab2",
        "CREATE PUBLICATION obj_pub FOR TABLE ONLY obj_tab",
        "CREATE PUBLICATION obj_pub FOR TABLE obj_tab *",
      ],
      {
        rejects: [
          "CREATE PUBLICATION obj_pub FOR TABLE",
          "CREATE PUBLICATION obj_pub FOR TABLE obj_tab,",
          "CREATE PUBLICATION obj_pub FOR TABLE select",
          "CREATE PUBLICATION obj_pub FOR ONLY obj_tab",
          "CREATE PUBLICATION obj_pub FOR TABLE ONLY",
          "CREATE PUBLICATION obj_pub FOR TABLE obj_tab WHERE a > 0",
          "CREATE PUBLICATION obj_pub FOR TABLE obj_tab WHERE ()",
          "CREATE PUBLICATION obj_pub FOR TABLE obj_tab () WHERE (a > 0)",
          "CREATE PUBLICATION obj_pub FOR TABLE obj_tab (a,)",
          "CREATE PUBLICATION obj_pub FOR TABLE obj_tab WHERE (a > 0) (a)",
        ],
        setup: pubTables,
      },
    ),
    item(
      "CREATE PUBLICATION … FOR TABLE table_name ( column_name [, ...] )",
      doc("createpublication", "SQL-CREATEPUBLICATION-PARAMS-FOR-TABLE"),
      [
        "CREATE PUBLICATION obj_pub FOR TABLE obj_tab (a)",
        "CREATE PUBLICATION obj_pub FOR TABLE obj_tab (a, b)",
      ],
      { setup: pubTables },
    ),
    item(
      "CREATE PUBLICATION … FOR TABLE table_name WHERE ( expression )",
      doc("createpublication", "SQL-CREATEPUBLICATION-PARAMS-FOR-TABLE"),
      [
        "CREATE PUBLICATION obj_pub FOR TABLE obj_tab WHERE (a > 0)",
        "CREATE PUBLICATION obj_pub FOR TABLE ONLY obj_tab (a, b) WHERE (a > 0)",
      ],
      { setup: pubTables },
    ),
    item(
      "CREATE PUBLICATION … FOR TABLES IN SCHEMA { schema_name | CURRENT_SCHEMA } [, ...]",
      doc("createpublication", "SQL-CREATEPUBLICATION-PARAMS-FOR-TABLES-IN-SCHEMA"),
      [
        "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA obj_s",
        "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA obj_s, obj_s2",
        "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA CURRENT_SCHEMA",
      ],
      {
        rejects: [
          "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA obj_s WHERE (a > 0)",
          "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA CURRENT_SCHEMA WHERE (a > 0)",
          "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA",
          "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA obj_s (a)",
          "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA select",
          "CREATE PUBLICATION obj_pub FOR TABLES IN obj_s",
          "CREATE PUBLICATION obj_pub FOR TABLES SCHEMA obj_s",
          "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA obj_s,",
          "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA obj_s.obj_t",
        ],
        setup: pubTables,
      },
    ),
    item(
      "CREATE PUBLICATION … FOR publication_object [, ...]",
      pub,
      [
        "CREATE PUBLICATION obj_pub FOR TABLE obj_tab, TABLES IN SCHEMA obj_s",
        "CREATE PUBLICATION obj_pub FOR TABLES IN SCHEMA obj_s, TABLE obj_tab",
      ],
      { setup: pubTables },
    ),
    item(
      "CREATE PUBLICATION … WITH ( publication_parameter [= value] [, ...] )",
      doc("createpublication", "SQL-CREATEPUBLICATION-PARAMS-WITH"),
      [
        "CREATE PUBLICATION obj_pub WITH (publish = 'insert, update')",
        "CREATE PUBLICATION obj_pub WITH (publish = 'insert, update, delete, truncate')",
        "CREATE PUBLICATION obj_pub WITH (publish_generated_columns = stored)",
        "CREATE PUBLICATION obj_pub WITH (publish_generated_columns = none)",
        "CREATE PUBLICATION obj_pub WITH (publish_via_partition_root = true)",
        "CREATE PUBLICATION obj_pub WITH (publish_via_partition_root)",
        "CREATE PUBLICATION obj_pub FOR ALL TABLES WITH (publish = '', publish_via_partition_root = false)",
      ],
    ),
    item(
      "ALTER PUBLICATION … ADD publication_object [, ...]",
      altPub,
      [
        "ALTER PUBLICATION obj_pub ADD TABLE obj_tab2",
        "ALTER PUBLICATION obj_pub ADD TABLE ONLY obj_tab2 (a) WHERE (a > 0)",
        "ALTER PUBLICATION obj_pub ADD TABLES IN SCHEMA obj_s",
        "ALTER PUBLICATION obj_pub ADD TABLES IN SCHEMA CURRENT_SCHEMA",
        "ALTER PUBLICATION obj_pub ADD TABLE obj_tab2, TABLES IN SCHEMA obj_s",
      ],
      {
        rejects: [
          "ALTER PUBLICATION obj_pub ADD",
          "ALTER PUBLICATION obj_pub ADD TABLE",
          "ALTER PUBLICATION obj_pub ADD TABLES IN SCHEMA",
          "ALTER PUBLICATION obj_pub ADD TABLES IN SCHEMA obj_s WHERE (a > 0)",
          "ALTER PUBLICATION obj_pub ADD ALL TABLES",
          "ALTER PUBLICATION obj_pub ADD obj_tab2,",
          "ALTER PUBLICATION obj_pub ADD TABLE obj_tab2 WHERE a > 0",
          "ALTER PUBLICATION obj_pub",
          "ALTER PUBLICATION select ADD TABLE obj_tab2",
          "ALTER PUBLICATION obj_pub ADD TABLE obj_tab2 WITH (publish = 'insert')",
        ],
        setup: pubExisting,
      },
    ),
    item(
      "ALTER PUBLICATION … SET publication_object [, ...]",
      altPub,
      [
        "ALTER PUBLICATION obj_pub SET TABLE obj_tab2",
        "ALTER PUBLICATION obj_pub SET TABLE obj_tab (a) WHERE (a > 0), obj_tab2 *",
        "ALTER PUBLICATION obj_pub SET TABLES IN SCHEMA obj_s, obj_s2",
        "ALTER PUBLICATION obj_pub SET TABLE obj_tab, TABLES IN SCHEMA obj_s",
      ],
      {
        rejects: [
          "ALTER PUBLICATION obj_pub SET",
          "ALTER PUBLICATION obj_pub SET TABLE",
          "ALTER PUBLICATION obj_pub SET TABLES IN SCHEMA",
          "ALTER PUBLICATION obj_pub SET ALL TABLES",
          "ALTER PUBLICATION obj_pub SET ()",
          "ALTER PUBLICATION obj_pub SET (publish = 'insert') TABLE obj_tab",
          "ALTER PUBLICATION obj_pub SET (publish = 'insert',)",
          "ALTER PUBLICATION obj_pub SET publish = 'insert'",
        ],
        setup: pubExisting,
      },
    ),
    item(
      "ALTER PUBLICATION … DROP publication_drop_object [, ...]",
      altPub,
      [
        "ALTER PUBLICATION obj_pub DROP TABLE obj_tab",
        "ALTER PUBLICATION obj_pub DROP TABLE ONLY obj_tab",
        "ALTER PUBLICATION obj_pub DROP TABLE obj_tab *",
        "ALTER PUBLICATION obj_pub DROP TABLES IN SCHEMA obj_s",
        "ALTER PUBLICATION obj_pub DROP TABLES IN SCHEMA CURRENT_SCHEMA",
        "ALTER PUBLICATION obj_pub DROP TABLE obj_tab, TABLES IN SCHEMA obj_s",
      ],
      {
        rejects: [
          "ALTER PUBLICATION obj_pub DROP",
          "ALTER PUBLICATION obj_pub DROP TABLE",
          "ALTER PUBLICATION obj_pub DROP TABLES IN SCHEMA",
          "ALTER PUBLICATION obj_pub DROP ALL TABLES",
          "ALTER PUBLICATION obj_pub DROP TABLE obj_tab,",
          "ALTER PUBLICATION obj_pub DROP TABLE obj_tab (a)",
          "ALTER PUBLICATION obj_pub DROP TABLE obj_tab WHERE (a > 0)",
          "ALTER PUBLICATION obj_pub DROP TABLES IN SCHEMA obj_s WHERE (a > 0)",
        ],
        setup: join(
          pubExisting,
          "ALTER PUBLICATION obj_pub ADD TABLES IN SCHEMA obj_s, CURRENT_SCHEMA",
        ),
      },
    ),
    item(
      "ALTER PUBLICATION … SET ( publication_parameter [= value] [, ...] )",
      altPub,
      [
        "ALTER PUBLICATION obj_pub SET (publish = 'insert')",
        "ALTER PUBLICATION obj_pub SET (publish_via_partition_root)",
        "ALTER PUBLICATION obj_pub SET (publish = 'update', publish_generated_columns = stored)",
      ],
      { setup: pubExisting },
    ),
    item(
      "ALTER PUBLICATION … OWNER TO",
      altPub,
      [
        "ALTER PUBLICATION obj_pub OWNER TO cov_obj_super",
        "ALTER PUBLICATION obj_pub OWNER TO CURRENT_ROLE",
      ],
      { cleanup: superOwner.cleanup, setup: join(pubExisting, superOwner.setup) },
    ),
    item(
      "ALTER PUBLICATION … RENAME TO",
      altPub,
      ["ALTER PUBLICATION obj_pub RENAME TO obj_pub2"],
      {
        rejects: [
          "ALTER PUBLICATION obj_pub RENAME",
          "ALTER PUBLICATION obj_pub RENAME TO",
          "ALTER PUBLICATION obj_pub OWNER TO",
          "ALTER PUBLICATION obj_pub OWNER cov_obj_super",
          "ALTER PUBLICATION obj_pub RENAME TO select",
          "ALTER PUBLICATION IF EXISTS obj_pub RENAME TO obj_pub2",
          "ALTER PUBLICATION obj_pub SET SCHEMA obj_s",
        ],
        setup: pubExisting,
      },
    ),
    item(
      "DROP PUBLICATION",
      doc("droppublication"),
      [
        "DROP PUBLICATION obj_pub",
        "DROP PUBLICATION IF EXISTS obj_pub",
        "DROP PUBLICATION obj_pub, obj_pub2",
        "DROP PUBLICATION obj_pub CASCADE",
        "DROP PUBLICATION obj_pub RESTRICT",
      ],
      {
        rejects: [
          "DROP PUBLICATION",
          "DROP PUBLICATION obj_pub CASCADE RESTRICT",
          "DROP PUBLICATION IF obj_pub",
          "DROP PUBLICATION obj_pub,",
          "DROP PUBLICATION IF EXISTS",
        ],
        setup: join(pubExisting, "CREATE PUBLICATION obj_pub2"),
      },
    ),
  ],
  title: "PUBLICATION",
};

// ---------------------------------------------------------------------------------------------
// Subscriptions. A subscription keeps its database from being dropped, so the setups open a
// transaction that the end of the probe session rolls back; `connect = false` needs no publisher.

const sub = doc("createsubscription");
const subParam = (anchor: string) =>
  doc("createsubscription", `SQL-CREATESUBSCRIPTION-PARAMS-WITH-${anchor}`);
const altSub = (anchor: string) =>
  doc("altersubscription", `SQL-ALTERSUBSCRIPTION-PARAMS-${anchor}`);
const subBase = "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub";
const subCreate = (options: string) =>
  `CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub WITH (connect = false${options})`;
// The setups end with a semicolon: the probe is replayed in one document with them.
const subOpen = join(
  "BEGIN",
  "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub, obj_pub2 WITH (connect = false)",
);
const subExisting = `${subOpen};`;
// An enabled subscription, so that a refresh runs; the transaction stays open and is rolled back.
const subEnabled = `${join(
  subOpen,
  "ALTER SUBSCRIPTION obj_sub SET (slot_name = 'obj_slot')",
  "ALTER SUBSCRIPTION obj_sub ENABLE",
)};`;
// A refresh is refused in a transaction block, so these probes run after the commit.
const subRefreshable = `${subEnabled}\nCOMMIT;`;
const subOption = (
  form: string,
  anchor: string,
  probes: readonly string[],
  rejects: readonly string[] = [],
) =>
  item(`CREATE SUBSCRIPTION … WITH ( ${form} )`, subParam(anchor), probes, {
    oneDocument: true,
    ...(rejects.length === 0 ? {} : { rejects }),
    setup: "BEGIN;",
  });

const subscriptions: Section = {
  items: [
    item(
      "CREATE SUBSCRIPTION … CONNECTION 'conninfo' PUBLICATION publication_name [, ...]",
      sub,
      [
        "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub WITH (connect = false)",
        "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub, obj_pub2 WITH (connect = false)",
      ],
      {
        oneDocument: true,
        rejects: [
          "CREATE SUBSCRIPTION obj_sub PUBLICATION obj_pub",
          "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere'",
          "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION",
          "CREATE SUBSCRIPTION obj_sub CONNECTION dbname PUBLICATION obj_pub",
          "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub,",
          "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION 'obj_pub'",
          "CREATE SUBSCRIPTION obj_sub PUBLICATION obj_pub CONNECTION 'dbname=obj_nowhere'",
          "CREATE SUBSCRIPTION obj_sub WITH (connect = false) CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub",
          "CREATE SUBSCRIPTION select CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub",
          "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION select",
          "CREATE SUBSCRIPTION IF NOT EXISTS obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub",
          "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub WITH ()",
          "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub WITH (connect = false,)",
        ],
        setup: "BEGIN;",
      },
    ),
    subOption(
      "connect",
      "CONNECT",
      [
        "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub WITH (connect = 'false')",
      ],
      [
        `${subBase} WITH (connect = false, enabled = true)`,
        `${subBase} WITH (connect = false, create_slot = true)`,
        `${subBase} WITH (connect = false, copy_data = true)`,
        `${subBase} WITH (connect = false, connect = false)`,
        `${subBase} WITH (connect = maybe)`,
        `${subBase} WITH (obj_unknown = true)`,
        `${subBase} WITH (connect = false, obj_unknown = true)`,
      ],
    ),
    subOption(
      "create_slot",
      "CREATE-SLOT",
      [subCreate(", create_slot = false")],
      [subCreate(", create_slot = false, create_slot = false"), subCreate(", create_slot = maybe")],
    ),
    subOption(
      "enabled",
      "ENABLED",
      [subCreate(", enabled = false")],
      [subCreate(", enabled = false, enabled = false"), subCreate(", enabled = maybe")],
    ),
    subOption(
      "slot_name",
      "SLOT-NAME",
      [subCreate(", slot_name = NONE"), subCreate(", slot_name = 'obj_slot'")],
      [
        `${subBase} WITH (slot_name = NONE, create_slot = true)`,
        `${subBase} WITH (slot_name = NONE, enabled = true)`,
        `${subBase} WITH (slot_name = NONE, enabled = true, create_slot = false)`,
        subCreate(", slot_name = 'obj_slot', slot_name = NONE"),
        subCreate(", slot_name ="),
      ],
    ),
    subOption("binary", "BINARY", [subCreate(", binary = true"), subCreate(", binary")]),
    subOption(
      "copy_data",
      "COPY-DATA",
      [subCreate(", copy_data = false")],
      [subCreate(", copy_data = false, copy_data = false"), subCreate(", copy_data = maybe")],
    ),
    subOption(
      "streaming",
      "STREAMING",
      [
        subCreate(", streaming = on"),
        subCreate(", streaming = off"),
        subCreate(", streaming = parallel"),
      ],
      [subCreate(", streaming = sometimes"), subCreate(", streaming = on, streaming = off")],
    ),
    subOption("synchronous_commit", "SYNCHRONOUS-COMMIT", [
      subCreate(", synchronous_commit = 'remote_apply'"),
    ]),
    subOption(
      "two_phase",
      "TWO-PHASE",
      [subCreate(", two_phase = true")],
      [subCreate(", two_phase = true, two_phase = false"), subCreate(", two_phase = ")],
    ),
    subOption("disable_on_error", "DISABLE-ON-ERROR", [subCreate(", disable_on_error = true")]),
    subOption("password_required", "PASSWORD-REQUIRED", [subCreate(", password_required = false")]),
    subOption("run_as_owner", "RUN-AS-OWNER", [subCreate(", run_as_owner = true")]),
    subOption(
      "origin",
      "ORIGIN",
      [subCreate(", origin = none"), subCreate(", origin = any")],
      [subCreate(", origin = none, origin = any")],
    ),
    subOption("failover", "FAILOVER", [subCreate(", failover = true")]),
    item(
      "ALTER SUBSCRIPTION … CONNECTION 'conninfo'",
      altSub("CONNECTION"),
      ["ALTER SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_elsewhere'"],
      {
        oneDocument: true,
        rejects: [
          "ALTER SUBSCRIPTION obj_sub",
          "ALTER SUBSCRIPTION obj_sub CONNECTION",
          "ALTER SUBSCRIPTION obj_sub CONNECTION dbname",
          "ALTER SUBSCRIPTION select CONNECTION 'dbname=obj_elsewhere'",
          "ALTER SUBSCRIPTION IF EXISTS obj_sub CONNECTION 'dbname=obj_elsewhere'",
          "ALTER SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_elsewhere' PUBLICATION obj_pub",
        ],
        setup: subExisting,
      },
    ),
    item(
      "ALTER SUBSCRIPTION … { SET | ADD | DROP } PUBLICATION publication_name [, ...] [ WITH ( … ) ]",
      altSub("SETADDDROP-PUBLICATION"),
      [
        "ALTER SUBSCRIPTION obj_sub SET PUBLICATION obj_pub3 WITH (refresh = false)",
        "ALTER SUBSCRIPTION obj_sub SET PUBLICATION obj_pub3, obj_pub4 WITH (refresh = false)",
        "ALTER SUBSCRIPTION obj_sub ADD PUBLICATION obj_pub3 WITH (refresh = false)",
        "ALTER SUBSCRIPTION obj_sub ADD PUBLICATION obj_pub3, obj_pub4 WITH (refresh = false, copy_data = false)",
        "ALTER SUBSCRIPTION obj_sub DROP PUBLICATION obj_pub2 WITH (refresh = false)",
      ],
      {
        oneDocument: true,
        rejects: [
          "ALTER SUBSCRIPTION obj_sub SET PUBLICATION",
          "ALTER SUBSCRIPTION obj_sub ADD PUBLICATION",
          "ALTER SUBSCRIPTION obj_sub DROP PUBLICATION",
          "ALTER SUBSCRIPTION obj_sub ADD PUBLICATION obj_pub3,",
          "ALTER SUBSCRIPTION obj_sub SET PUBLICATION obj_pub3 WITH ()",
          "ALTER SUBSCRIPTION obj_sub SET PUBLICATION obj_pub3 WITH (refresh = false, obj_unknown = true)",
          "ALTER SUBSCRIPTION obj_sub SET PUBLICATION obj_pub3 WITH (connect = false)",
          "ALTER SUBSCRIPTION obj_sub SET PUBLICATION obj_pub3 WITH (refresh = false, refresh = false)",
          "ALTER SUBSCRIPTION obj_sub PUBLICATION obj_pub3",
          "ALTER SUBSCRIPTION obj_sub SET PUBLICATION 'obj_pub3'",
        ],
        setup: subExisting,
      },
    ),
    item(
      "ALTER SUBSCRIPTION … { SET | ADD | DROP } PUBLICATION … (refreshing)",
      altSub("SETADDDROP-PUBLICATION"),
      [
        "ALTER SUBSCRIPTION obj_sub SET PUBLICATION obj_pub3",
        "ALTER SUBSCRIPTION obj_sub ADD PUBLICATION obj_pub3",
        "ALTER SUBSCRIPTION obj_sub DROP PUBLICATION obj_pub2",
      ],
      {
        setup: subRefreshable,
        skipNative:
          "refreshing needs an enabled subscription connected to a publisher, and a committed subscription keeps the probe database from being dropped",
      },
    ),
    item(
      "ALTER SUBSCRIPTION … REFRESH PUBLICATION [ WITH ( refresh_option [= value] [, ...] ) ]",
      altSub("REFRESH-PUBLICATION"),
      [
        "ALTER SUBSCRIPTION obj_sub REFRESH PUBLICATION",
        "ALTER SUBSCRIPTION obj_sub REFRESH PUBLICATION WITH (copy_data = false)",
      ],
      {
        setup: subRefreshable,
        skipNative:
          "needs an enabled subscription connected to a publisher, and a committed subscription keeps the probe database from being dropped",
      },
    ),
    item("ALTER SUBSCRIPTION … ENABLE", altSub("ENABLE"), ["ALTER SUBSCRIPTION obj_sub ENABLE"], {
      oneDocument: true,
      rejects: [
        "ALTER SUBSCRIPTION obj_sub ENABLE WITH (refresh = false)",
        "ALTER SUBSCRIPTION obj_sub ENABLE DISABLE",
        "ALTER SUBSCRIPTION obj_sub ENABLED",
        "ALTER SUBSCRIPTION obj_sub DISABLE WITH (refresh = false)",
        "ALTER SUBSCRIPTION obj_sub REFRESH",
        "ALTER SUBSCRIPTION obj_sub REFRESH PUBLICATION WITH ()",
      ],
      setup: `${join(subOpen, "ALTER SUBSCRIPTION obj_sub SET (slot_name = 'obj_slot')")};`,
    }),
    item(
      "ALTER SUBSCRIPTION … DISABLE",
      altSub("DISABLE"),
      ["ALTER SUBSCRIPTION obj_sub DISABLE"],
      {
        oneDocument: true,
        setup: subExisting,
      },
    ),
    item(
      "ALTER SUBSCRIPTION … SET ( subscription_parameter [= value] [, ...] )",
      altSub("SET"),
      [
        "ALTER SUBSCRIPTION obj_sub SET (slot_name = 'obj_slot')",
        "ALTER SUBSCRIPTION obj_sub SET (binary = true, streaming = off)",
        "ALTER SUBSCRIPTION obj_sub SET (synchronous_commit = 'off')",
        "ALTER SUBSCRIPTION obj_sub SET (disable_on_error)",
        "ALTER SUBSCRIPTION obj_sub SET (origin = none, run_as_owner = true, password_required = false)",
        "ALTER SUBSCRIPTION obj_sub SET (two_phase = true)",
      ],
      {
        note: "SET (failover) is left out: it refuses transaction blocks, and a committed subscription keeps the probe database from being dropped.",
        oneDocument: true,
        rejects: [
          "ALTER SUBSCRIPTION obj_sub SET",
          "ALTER SUBSCRIPTION obj_sub SET ()",
          "ALTER SUBSCRIPTION obj_sub SET (slot_name = 'obj_slot',)",
          "ALTER SUBSCRIPTION obj_sub SET (connect = false)",
          "ALTER SUBSCRIPTION obj_sub SET (create_slot = false)",
          "ALTER SUBSCRIPTION obj_sub SET (enabled = true)",
          "ALTER SUBSCRIPTION obj_sub SET (copy_data = false)",
          "ALTER SUBSCRIPTION obj_sub SET (obj_unknown = true)",
          "ALTER SUBSCRIPTION obj_sub SET (binary = true, binary = false)",
          "ALTER SUBSCRIPTION obj_sub SET binary = true",
        ],
        setup: subExisting,
      },
    ),
    item(
      "ALTER SUBSCRIPTION … SKIP ( skip_option = value )",
      altSub("SKIP"),
      [
        "ALTER SUBSCRIPTION obj_sub SKIP (lsn = '0/12345678')",
        "ALTER SUBSCRIPTION obj_sub SKIP (lsn = NONE)",
      ],
      {
        oneDocument: true,
        rejects: [
          "ALTER SUBSCRIPTION obj_sub SKIP",
          "ALTER SUBSCRIPTION obj_sub SKIP ()",
          "ALTER SUBSCRIPTION obj_sub SKIP (lsn)",
          "ALTER SUBSCRIPTION obj_sub SKIP (binary = true)",
          "ALTER SUBSCRIPTION obj_sub SKIP (lsn = '0/12345678', lsn = NONE)",
          "ALTER SUBSCRIPTION obj_sub SKIP lsn = '0/12345678'",
          "ALTER SUBSCRIPTION obj_sub SKIP (lsn = '0/12345678',)",
        ],
        setup: subExisting,
      },
    ),
    item(
      "ALTER SUBSCRIPTION … OWNER TO",
      altSub("NEW-OWNER"),
      [
        "ALTER SUBSCRIPTION obj_sub OWNER TO cov_obj_super",
        "ALTER SUBSCRIPTION obj_sub OWNER TO CURRENT_USER",
      ],
      {
        cleanup: superOwner.cleanup,
        oneDocument: true,
        setup: `${join(superOwner.setup, subOpen)};`,
      },
    ),
    item(
      "ALTER SUBSCRIPTION … RENAME TO",
      altSub("NEW-NAME"),
      ["ALTER SUBSCRIPTION obj_sub RENAME TO obj_sub2"],
      {
        oneDocument: true,
        rejects: [
          "ALTER SUBSCRIPTION obj_sub RENAME",
          "ALTER SUBSCRIPTION obj_sub RENAME TO",
          "ALTER SUBSCRIPTION obj_sub RENAME TO select",
          "ALTER SUBSCRIPTION obj_sub OWNER TO",
          "ALTER SUBSCRIPTION obj_sub OWNER cov_obj_super",
          "ALTER SUBSCRIPTION obj_sub SET SCHEMA obj_s",
          "DROP SUBSCRIPTION",
          "DROP SUBSCRIPTION obj_sub CASCADE RESTRICT",
          "DROP SUBSCRIPTION obj_sub, obj_sub2",
          "DROP SUBSCRIPTION IF obj_sub",
          "DROP SUBSCRIPTION IF EXISTS",
        ],
        setup: subExisting,
      },
    ),
    item(
      "DROP SUBSCRIPTION",
      doc("dropsubscription"),
      [
        "DROP SUBSCRIPTION obj_sub",
        "DROP SUBSCRIPTION IF EXISTS obj_sub",
        "DROP SUBSCRIPTION obj_sub CASCADE",
        "DROP SUBSCRIPTION obj_sub RESTRICT",
      ],
      {
        note: "The setup commits a subscription without a slot; the probe drops it outside any transaction.",
        setup:
          "CREATE SUBSCRIPTION obj_sub CONNECTION 'dbname=obj_nowhere' PUBLICATION obj_pub WITH (connect = false, slot_name = NONE)",
      },
    ),
  ],
  title: "SUBSCRIPTION",
};

// ---------------------------------------------------------------------------------------------
// Extended statistics

const stats = doc("createstatistics");
const altStats = doc("alterstatistics");
const statsTable = "CREATE TABLE obj_tab (a int, b int, c int)";
const statsExisting = join(statsTable, "CREATE STATISTICS obj_stat ON a, b FROM obj_tab");

const statistics: Section = {
  items: [
    item(
      "CREATE STATISTICS … ON column_name, column_name [, ...] FROM table_name",
      stats,
      [
        "CREATE STATISTICS obj_stat ON a, b FROM obj_tab",
        "CREATE STATISTICS public.obj_stat ON a, b, c FROM public.obj_tab",
      ],
      {
        rejects: [
          "CREATE STATISTICS select ON a, b FROM obj_tab",
          "CREATE STATISTICS from ON a, b FROM obj_tab",
          "CREATE STATISTICS order ON a, b FROM obj_tab",
          "CREATE OR REPLACE STATISTICS obj_stat ON a, b FROM obj_tab",
          "CREATE STATISTICS obj_stat ON a, b",
          "CREATE STATISTICS obj_stat FROM obj_tab",
          "CREATE STATISTICS obj_stat FROM obj_tab ON a, b",
          "CREATE STATISTICS obj_stat ON FROM obj_tab",
          "CREATE STATISTICS obj_stat ON a, FROM obj_tab",
          "CREATE STATISTICS obj_stat (ndistinct) FROM obj_tab",
          "CREATE STATISTICS obj_stat () ON a, b FROM obj_tab",
          "CREATE STATISTICS obj_stat (ndistinct,) ON a, b FROM obj_tab",
          "CREATE STATISTICS obj_stat (bogus) ON a, b FROM obj_tab",
          "CREATE STATISTICS obj_stat ON a b FROM obj_tab",
          "CREATE STATISTICS obj_stat ON a, b FROM",
          "CREATE STATISTICS obj_stat ON (a + b FROM obj_tab",
          "CREATE STATISTICS obj_stat ON a + b, c FROM obj_tab",
          "CREATE STATISTICS obj_stat ON a, b FROM obj_tab WHERE a > 0",
          "CREATE STATISTICS IF EXISTS obj_stat ON a, b FROM obj_tab",
        ],
        setup: statsTable,
      },
    ),
    item(
      "CREATE STATISTICS [ IF NOT EXISTS ] [ statistics_name ]",
      stats,
      [
        "CREATE STATISTICS IF NOT EXISTS obj_stat ON a, b FROM obj_tab",
        "CREATE STATISTICS ON a, b FROM obj_tab",
      ],
      { setup: statsTable },
    ),
    item(
      "CREATE STATISTICS … ( statistics_kind [, ...] )",
      stats,
      [
        "CREATE STATISTICS obj_stat (ndistinct) ON a, b FROM obj_tab",
        "CREATE STATISTICS obj_stat (dependencies) ON a, b FROM obj_tab",
        "CREATE STATISTICS obj_stat (mcv) ON a, b FROM obj_tab",
        "CREATE STATISTICS obj_stat (ndistinct, dependencies, mcv) ON a, b FROM obj_tab",
      ],
      { setup: statsTable },
    ),
    item(
      "CREATE STATISTICS … ON { column_name | ( expression ) }, …",
      stats,
      [
        "CREATE STATISTICS obj_stat ON (a + b), c FROM obj_tab",
        "CREATE STATISTICS obj_stat (mcv) ON (a + b), (b * c) FROM obj_tab",
      ],
      { setup: statsTable },
    ),
    item(
      "CREATE STATISTICS … ON ( expression ) FROM table_name",
      stats,
      [
        "CREATE STATISTICS obj_stat ON (a + b) FROM obj_tab",
        "CREATE STATISTICS ON (lower(a::text)) FROM obj_tab",
      ],
      { setup: statsTable },
    ),
    item(
      "ALTER STATISTICS … OWNER TO",
      altStats,
      [
        "ALTER STATISTICS obj_stat OWNER TO cov_obj_owner",
        "ALTER STATISTICS obj_stat OWNER TO CURRENT_USER",
      ],
      { cleanup: owner.cleanup, setup: join(statsExisting, owner.setup) },
    ),
    item(
      "ALTER STATISTICS … RENAME TO",
      altStats,
      ["ALTER STATISTICS obj_stat RENAME TO obj_stat2"],
      {
        rejects: [
          "ALTER STATISTICS obj_stat SET STATISTICS",
          "ALTER STATISTICS obj_stat SET STATISTICS 'x'",
          "ALTER STATISTICS obj_stat RENAME obj_stat2",
          "ALTER STATISTICS obj_stat RENAME TO select",
          "ALTER STATISTICS obj_stat OWNER cov_obj_owner",
          "ALTER STATISTICS obj_stat",
          "ALTER STATISTICS obj_stat SET SCHEMA",
          "DROP STATISTICS",
          "DROP STATISTICS obj_stat,",
          "DROP STATISTICS IF EXISTS",
          "DROP STATISTICS obj_stat CASCADE RESTRICT",
        ],
        setup: statsExisting,
      },
    ),
    item(
      "ALTER STATISTICS … SET SCHEMA",
      altStats,
      ["ALTER STATISTICS obj_stat SET SCHEMA obj_s"],
      {
        setup: join(statsExisting, "CREATE SCHEMA obj_s"),
      },
    ),
    item(
      "ALTER STATISTICS … SET STATISTICS { new_target | DEFAULT }",
      altStats,
      [
        "ALTER STATISTICS obj_stat SET STATISTICS 500",
        "ALTER STATISTICS obj_stat SET STATISTICS DEFAULT",
      ],
      { setup: statsExisting },
    ),
    item(
      "DROP STATISTICS",
      doc("dropstatistics"),
      [
        "DROP STATISTICS obj_stat",
        "DROP STATISTICS IF EXISTS obj_stat",
        "DROP STATISTICS obj_stat, obj_stat2",
        "DROP STATISTICS obj_stat CASCADE",
        "DROP STATISTICS obj_stat RESTRICT",
      ],
      { setup: join(statsExisting, "CREATE STATISTICS obj_stat2 ON b, c FROM obj_tab") },
    ),
  ],
  title: "STATISTICS",
};

// ---------------------------------------------------------------------------------------------
// Roles

const role = doc("createrole");
const newRole = roles("cov_obj_role");
const memberRoles = roles("cov_obj_role", "cov_obj_m1", "cov_obj_m2");
const roleItem = (form: string, probes: readonly string[], rejects: readonly string[] = []) =>
  item(`CREATE ROLE … ${form}`, role, probes, {
    cleanup: newRole.cleanup,
    ...(rejects.length === 0 ? {} : { rejects }),
  });
const roleExisting = {
  cleanup: join(newRole.cleanup, "DROP ROLE IF EXISTS cov_obj_role2"),
  setup: newRole.setup,
};

const rolesSection: Section = {
  items: [
    item("CREATE ROLE name", role, ["CREATE ROLE cov_obj_role", `CREATE ROLE "cov_obj_role"`], {
      cleanup: newRole.cleanup,
      rejects: [
        "CREATE ROLE",
        "CREATE ROLE IF NOT EXISTS cov_obj_role",
        "CREATE ROLE cov_obj_role, cov_obj_role2",
      ],
    }),
    roleItem(
      "[ WITH ] option [ ... ]",
      [
        "CREATE ROLE cov_obj_role WITH LOGIN",
        "CREATE ROLE cov_obj_role WITH LOGIN CREATEDB CONNECTION LIMIT 3",
        "CREATE ROLE cov_obj_role LOGIN NOINHERIT",
      ],
      [
        "CREATE ROLE cov_obj_role LOGIN, CREATEDB",
        "CREATE ROLE cov_obj_role CONNECTION LIMIT",
        "CREATE ROLE cov_obj_role PASSWORD obj_secret",
        "CREATE ROLE cov_obj_role ENCRYPTED PASSWORD NULL",
        "CREATE ROLE cov_obj_role VALID UNTIL infinity",
      ],
    ),
    roleItem("SUPERUSER | NOSUPERUSER", [
      "CREATE ROLE cov_obj_role SUPERUSER",
      "CREATE ROLE cov_obj_role NOSUPERUSER",
    ]),
    roleItem("CREATEDB | NOCREATEDB", [
      "CREATE ROLE cov_obj_role CREATEDB",
      "CREATE ROLE cov_obj_role NOCREATEDB",
    ]),
    roleItem("CREATEROLE | NOCREATEROLE", [
      "CREATE ROLE cov_obj_role CREATEROLE",
      "CREATE ROLE cov_obj_role NOCREATEROLE",
    ]),
    roleItem("INHERIT | NOINHERIT", [
      "CREATE ROLE cov_obj_role INHERIT",
      "CREATE ROLE cov_obj_role NOINHERIT",
    ]),
    roleItem("LOGIN | NOLOGIN", [
      "CREATE ROLE cov_obj_role LOGIN",
      "CREATE ROLE cov_obj_role NOLOGIN",
    ]),
    roleItem("REPLICATION | NOREPLICATION", [
      "CREATE ROLE cov_obj_role REPLICATION",
      "CREATE ROLE cov_obj_role NOREPLICATION",
    ]),
    roleItem("BYPASSRLS | NOBYPASSRLS", [
      "CREATE ROLE cov_obj_role BYPASSRLS",
      "CREATE ROLE cov_obj_role NOBYPASSRLS",
    ]),
    roleItem("CONNECTION LIMIT connlimit", [
      "CREATE ROLE cov_obj_role CONNECTION LIMIT 5",
      "CREATE ROLE cov_obj_role CONNECTION LIMIT -1",
    ]),
    roleItem("[ ENCRYPTED ] PASSWORD 'password' | PASSWORD NULL", [
      "CREATE ROLE cov_obj_role PASSWORD 'obj_secret'",
      "CREATE ROLE cov_obj_role ENCRYPTED PASSWORD 'obj_secret'",
      "CREATE ROLE cov_obj_role PASSWORD NULL",
    ]),
    roleItem("VALID UNTIL 'timestamp'", [
      "CREATE ROLE cov_obj_role VALID UNTIL '2100-01-01'",
      "CREATE ROLE cov_obj_role VALID UNTIL 'infinity'",
    ]),
    item(
      "CREATE ROLE … IN ROLE role_name [, ...] | IN GROUP role_name [, ...]",
      role,
      [
        "CREATE ROLE cov_obj_role IN ROLE cov_obj_m1",
        "CREATE ROLE cov_obj_role IN ROLE cov_obj_m1, cov_obj_m2",
        "CREATE ROLE cov_obj_role IN GROUP cov_obj_m1",
      ],
      {
        cleanup: memberRoles.cleanup,
        rejects: ["CREATE ROLE cov_obj_role IN cov_obj_m1"],
        setup: roles("cov_obj_m1", "cov_obj_m2").setup,
      },
    ),
    item(
      "CREATE ROLE … ROLE role_name [, ...] | USER role_name [, ...]",
      role,
      [
        "CREATE ROLE cov_obj_role ROLE cov_obj_m1",
        "CREATE ROLE cov_obj_role ROLE cov_obj_m1, cov_obj_m2",
        "CREATE ROLE cov_obj_role USER cov_obj_m1",
      ],
      { cleanup: memberRoles.cleanup, setup: roles("cov_obj_m1", "cov_obj_m2").setup },
    ),
    item(
      "CREATE ROLE … ADMIN role_name [, ...]",
      role,
      [
        "CREATE ROLE cov_obj_role ADMIN cov_obj_m1",
        "CREATE ROLE cov_obj_role WITH ADMIN cov_obj_m1, cov_obj_m2",
      ],
      {
        cleanup: memberRoles.cleanup,
        rejects: ["CREATE ROLE cov_obj_role ADMIN"],
        setup: roles("cov_obj_m1", "cov_obj_m2").setup,
      },
    ),
    roleItem("SYSID uid", ["CREATE ROLE cov_obj_role SYSID 4242"]),
    item(
      "CREATE USER",
      doc("createuser"),
      [
        "CREATE USER cov_obj_role",
        "CREATE USER cov_obj_role WITH PASSWORD 'obj_secret' VALID UNTIL '2100-01-01'",
        "CREATE USER cov_obj_role NOLOGIN IN GROUP cov_obj_m1 SYSID 4242",
      ],
      { cleanup: memberRoles.cleanup, setup: roles("cov_obj_m1").setup },
    ),
    item(
      "CREATE GROUP",
      doc("creategroup"),
      [
        "CREATE GROUP cov_obj_role",
        "CREATE GROUP cov_obj_role WITH USER cov_obj_m1",
        "CREATE GROUP cov_obj_role NOINHERIT IN ROLE cov_obj_m1 ADMIN cov_obj_m2",
      ],
      { cleanup: memberRoles.cleanup, setup: roles("cov_obj_m1", "cov_obj_m2").setup },
    ),
    item(
      "ALTER ROLE role_specification [ WITH ] option [ ... ]",
      doc("alterrole", "SQL-ALTERROLE-PARAMS-SUPERUSER"),
      [
        "ALTER ROLE cov_obj_role SUPERUSER",
        "ALTER ROLE cov_obj_role NOSUPERUSER",
        "ALTER ROLE cov_obj_role CREATEDB",
        "ALTER ROLE cov_obj_role NOCREATEDB",
        "ALTER ROLE cov_obj_role CREATEROLE",
        "ALTER ROLE cov_obj_role NOCREATEROLE",
        "ALTER ROLE cov_obj_role INHERIT",
        "ALTER ROLE cov_obj_role NOINHERIT",
        "ALTER ROLE cov_obj_role LOGIN",
        "ALTER ROLE cov_obj_role NOLOGIN",
        "ALTER ROLE cov_obj_role REPLICATION",
        "ALTER ROLE cov_obj_role NOREPLICATION",
        "ALTER ROLE cov_obj_role BYPASSRLS",
        "ALTER ROLE cov_obj_role NOBYPASSRLS",
        "ALTER ROLE cov_obj_role CONNECTION LIMIT 5",
        "ALTER ROLE cov_obj_role PASSWORD 'obj_secret'",
        "ALTER ROLE cov_obj_role ENCRYPTED PASSWORD 'obj_secret'",
        "ALTER ROLE cov_obj_role PASSWORD NULL",
        "ALTER ROLE cov_obj_role VALID UNTIL '2100-01-01'",
        "ALTER ROLE cov_obj_role WITH LOGIN CONNECTION LIMIT 2",
      ],
      {
        ...roleExisting,
        rejects: [
          "ALTER ROLE IF EXISTS cov_obj_role LOGIN",
          "ALTER ROLE cov_obj_role SYSID 4242",
          "ALTER ROLE ALL LOGIN",
          "ALTER ROLE ALL RENAME TO cov_obj_role2",
          "ALTER ROLE cov_obj_role IN DATABASE template1 LOGIN",
          "ALTER ROLE cov_obj_role SET work_mem",
          "ALTER ROLE cov_obj_role RESET",
        ],
      },
    ),
    item(
      "ALTER ROLE { CURRENT_ROLE | CURRENT_USER | SESSION_USER } option",
      doc("alterrole", "SQL-ALTERROLE-PARAMS-CURRENT-ROLE"),
      [
        "ALTER ROLE CURRENT_ROLE CREATEDB",
        "ALTER ROLE CURRENT_USER WITH CREATEROLE",
        "ALTER ROLE SESSION_USER INHERIT",
      ],
    ),
    item(
      "ALTER ROLE … RENAME TO",
      doc("alterrole", "SQL-ALTERROLE-PARAMS-NEW-NAME"),
      ["ALTER ROLE cov_obj_role RENAME TO cov_obj_role2"],
      roleExisting,
    ),
    item(
      "ALTER ROLE … SET configuration_parameter { TO | = } { value | DEFAULT }",
      doc("alterrole", "SQL-ALTERROLE-PARAMS-CONFIGURATION-PARAMETER"),
      [
        "ALTER ROLE cov_obj_role SET work_mem TO '4MB'",
        "ALTER ROLE cov_obj_role SET work_mem = '4MB'",
        "ALTER ROLE cov_obj_role SET work_mem TO DEFAULT",
        "ALTER ROLE cov_obj_role SET work_mem = DEFAULT",
      ],
      roleExisting,
    ),
    item(
      "ALTER ROLE … SET configuration_parameter FROM CURRENT",
      doc("alterrole", "SQL-ALTERROLE-PARAMS-CONFIGURATION-PARAMETER"),
      ["ALTER ROLE cov_obj_role SET work_mem FROM CURRENT"],
      roleExisting,
    ),
    item(
      "ALTER ROLE … RESET { configuration_parameter | ALL }",
      doc("alterrole", "SQL-ALTERROLE-PARAMS-CONFIGURATION-PARAMETER"),
      ["ALTER ROLE cov_obj_role RESET work_mem", "ALTER ROLE cov_obj_role RESET ALL"],
      roleExisting,
    ),
    item(
      "ALTER ROLE … IN DATABASE database_name { SET | RESET } …",
      doc("alterrole", "SQL-ALTERROLE-PARAMS-DATABASE-NAME"),
      [
        "ALTER ROLE cov_obj_role IN DATABASE template1 SET work_mem = '4MB'",
        "ALTER ROLE cov_obj_role IN DATABASE template1 SET work_mem FROM CURRENT",
        "ALTER ROLE cov_obj_role IN DATABASE template1 RESET work_mem",
        "ALTER ROLE cov_obj_role IN DATABASE template1 RESET ALL",
      ],
      roleExisting,
    ),
    item(
      "ALTER ROLE { role_specification | ALL } … SET",
      doc("alterrole", "SQL-ALTERROLE-PARAMS-NAME"),
      [
        "ALTER ROLE ALL SET work_mem = '4MB'",
        "ALTER ROLE ALL IN DATABASE template1 SET work_mem = '4MB'",
        "ALTER ROLE CURRENT_USER SET work_mem = '4MB'",
        "ALTER ROLE CURRENT_ROLE IN DATABASE template1 RESET work_mem",
        "ALTER ROLE SESSION_USER RESET ALL",
      ],
      {
        cleanup: join(
          "ALTER ROLE ALL RESET work_mem",
          "ALTER ROLE ALL IN DATABASE template1 RESET work_mem",
          "ALTER ROLE CURRENT_USER RESET work_mem",
        ),
      },
    ),
    item(
      "ALTER USER",
      doc("alteruser"),
      [
        "ALTER USER cov_obj_role WITH NOLOGIN",
        "ALTER USER cov_obj_role CONNECTION LIMIT 1 VALID UNTIL 'infinity'",
        "ALTER USER CURRENT_USER INHERIT",
        "ALTER USER cov_obj_role RENAME TO cov_obj_role2",
        "ALTER USER cov_obj_role SET work_mem TO '4MB'",
        "ALTER USER cov_obj_role IN DATABASE template1 SET work_mem FROM CURRENT",
        "ALTER USER cov_obj_role RESET work_mem",
        "ALTER USER cov_obj_role RESET ALL",
        "ALTER USER ALL IN DATABASE template1 RESET ALL",
      ],
      roleExisting,
    ),
    item(
      "ALTER GROUP … { ADD | DROP } USER user_name [, ...]",
      doc("altergroup"),
      [
        "ALTER GROUP cov_obj_role ADD USER cov_obj_m1",
        "ALTER GROUP cov_obj_role ADD USER cov_obj_m1, cov_obj_m2",
        "ALTER GROUP cov_obj_role DROP USER cov_obj_m1",
        "ALTER GROUP cov_obj_role DROP USER cov_obj_m1, cov_obj_m2",
        "ALTER GROUP CURRENT_USER ADD USER cov_obj_m1",
        "ALTER GROUP CURRENT_ROLE DROP USER cov_obj_m1",
        "ALTER GROUP SESSION_USER DROP USER cov_obj_m2",
      ],
      {
        cleanup: memberRoles.cleanup,
        rejects: [
          "ALTER ROLE cov_obj_role IN ROLE cov_obj_m1",
          "ALTER ROLE cov_obj_role ROLE cov_obj_m1",
          "ALTER ROLE cov_obj_role ADMIN cov_obj_m1",
          "ALTER GROUP cov_obj_role SET work_mem = '4MB'",
          "ALTER GROUP cov_obj_role LOGIN",
          "ALTER GROUP cov_obj_role ADD cov_obj_m1",
        ],
        setup: join(memberRoles.setup, "GRANT cov_obj_role TO cov_obj_m1, cov_obj_m2"),
      },
    ),
    item(
      "ALTER GROUP … RENAME TO",
      doc("altergroup"),
      ["ALTER GROUP cov_obj_role RENAME TO cov_obj_role2"],
      roleExisting,
    ),
    item(
      "DROP ROLE",
      doc("droprole"),
      [
        "DROP ROLE cov_obj_role",
        "DROP ROLE IF EXISTS cov_obj_role",
        "DROP ROLE cov_obj_role, cov_obj_m1",
      ],
      { ...memberRoles, rejects: ["DROP ROLE", "DROP ROLE cov_obj_role CASCADE"] },
    ),
    item(
      "DROP USER",
      doc("dropuser"),
      ["DROP USER cov_obj_role", "DROP USER IF EXISTS cov_obj_role, cov_obj_m1"],
      memberRoles,
    ),
    item(
      "DROP GROUP",
      doc("dropgroup"),
      ["DROP GROUP cov_obj_role", "DROP GROUP IF EXISTS cov_obj_role, cov_obj_m1"],
      memberRoles,
    ),
  ],
  title: "ROLE, USER, GROUP",
};

// ---------------------------------------------------------------------------------------------
// Databases

const db = (anchor?: string) => doc("createdatabase", anchor);
const altDb = doc("alterdatabase");
const dbDrop = "DROP DATABASE IF EXISTS cov_obj_db";
const dbExisting = { cleanup: dbDrop, setup: "CREATE DATABASE cov_obj_db" };
const tsCreate = "CREATE TABLESPACE cov_obj_ts LOCATION ''";
const tsDrop = "DROP TABLESPACE IF EXISTS cov_obj_ts";
const dbItem = (form: string, anchor: string, probes: readonly string[]) =>
  item(`CREATE DATABASE … ${form}`, db(anchor), probes, { cleanup: dbDrop });

const databases: Section = {
  items: [
    item("CREATE DATABASE name", db("CREATE-DATABASE-NAME"), ["CREATE DATABASE cov_obj_db"], {
      cleanup: dbDrop,
      rejects: [
        "CREATE DATABASE IF NOT EXISTS cov_obj_db",
        "CREATE DATABASE cov_obj_db (CONNECTION LIMIT 5)",
        "CREATE DATABASE cov_obj_db CONNECTION LIMIT 5, IS_TEMPLATE false",
        "CREATE DATABASE cov_obj_db OWNER",
        "CREATE DATABASE cov_obj_db CONNECTION 5",
      ],
    }),
    item(
      "CREATE DATABASE … [ WITH ] OWNER [=] user_name",
      db("CREATE-DATABASE-USER-NAME"),
      [
        "CREATE DATABASE cov_obj_db OWNER cov_obj_owner",
        "CREATE DATABASE cov_obj_db WITH OWNER = cov_obj_owner",
      ],
      { cleanup: join(dbDrop, owner.cleanup), setup: owner.setup },
    ),
    dbItem("TEMPLATE [=] template", "CREATE-DATABASE-TEMPLATE", [
      "CREATE DATABASE cov_obj_db TEMPLATE template0",
      "CREATE DATABASE cov_obj_db WITH TEMPLATE = template1",
    ]),
    dbItem("ENCODING [=] encoding", "CREATE-DATABASE-ENCODING", [
      "CREATE DATABASE cov_obj_db ENCODING 'UTF8'",
      "CREATE DATABASE cov_obj_db TEMPLATE template0 ENCODING = 'SQL_ASCII'",
    ]),
    dbItem("STRATEGY [=] strategy", "CREATE-DATABASE-STRATEGY", [
      "CREATE DATABASE cov_obj_db STRATEGY wal_log",
      "CREATE DATABASE cov_obj_db STRATEGY = file_copy",
    ]),
    dbItem("LOCALE [=] locale", "CREATE-DATABASE-LOCALE", [
      "CREATE DATABASE cov_obj_db LOCALE 'C'",
      "CREATE DATABASE cov_obj_db LOCALE = 'C'",
    ]),
    dbItem("LC_COLLATE [=] lc_collate", "CREATE-DATABASE-LC-COLLATE", [
      "CREATE DATABASE cov_obj_db LC_COLLATE 'C'",
      "CREATE DATABASE cov_obj_db LC_COLLATE = 'C'",
    ]),
    dbItem("LC_CTYPE [=] lc_ctype", "CREATE-DATABASE-LC-CTYPE", [
      "CREATE DATABASE cov_obj_db LC_CTYPE 'C'",
      "CREATE DATABASE cov_obj_db LC_CTYPE = 'C'",
    ]),
    dbItem("BUILTIN_LOCALE [=] builtin_locale", "CREATE-DATABASE-BUILTIN-LOCALE", [
      "CREATE DATABASE cov_obj_db TEMPLATE template0 LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'",
      "CREATE DATABASE cov_obj_db TEMPLATE template0 LOCALE_PROVIDER builtin BUILTIN_LOCALE = 'C'",
    ]),
    dbItem("ICU_LOCALE [=] icu_locale", "CREATE-DATABASE-ICU-LOCALE", [
      "CREATE DATABASE cov_obj_db TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'und'",
      "CREATE DATABASE cov_obj_db TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE = 'und'",
    ]),
    dbItem("ICU_RULES [=] icu_rules", "CREATE-DATABASE-ICU-RULES", [
      "CREATE DATABASE cov_obj_db TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'und' ICU_RULES '&a < g'",
      "CREATE DATABASE cov_obj_db TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'und' ICU_RULES = '&a < g'",
    ]),
    dbItem("LOCALE_PROVIDER [=] locale_provider", "CREATE-DATABASE-LOCALE-PROVIDER", [
      "CREATE DATABASE cov_obj_db LOCALE_PROVIDER libc",
      "CREATE DATABASE cov_obj_db TEMPLATE template0 LOCALE_PROVIDER = icu ICU_LOCALE 'und'",
    ]),
    dbItem("COLLATION_VERSION = collation_version", "CREATE-DATABASE-COLLATION-VERSION", [
      "CREATE DATABASE cov_obj_db TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE 'und' COLLATION_VERSION = '1'",
    ]),
    item(
      "CREATE DATABASE … TABLESPACE [=] tablespace_name",
      db("CREATE-DATABASE-TABLESPACE-NAME"),
      [
        "CREATE DATABASE cov_obj_db TABLESPACE cov_obj_ts",
        "CREATE DATABASE cov_obj_db TABLESPACE = cov_obj_ts",
      ],
      { cleanup: join(dbDrop, tsDrop), setup: tsCreate },
    ),
    dbItem("ALLOW_CONNECTIONS [=] allowconn", "CREATE-DATABASE-ALLOWCONN", [
      "CREATE DATABASE cov_obj_db ALLOW_CONNECTIONS false",
      "CREATE DATABASE cov_obj_db ALLOW_CONNECTIONS = true",
    ]),
    dbItem("CONNECTION LIMIT [=] connlimit", "CREATE-DATABASE-CONNLIMIT", [
      "CREATE DATABASE cov_obj_db CONNECTION LIMIT 5",
      "CREATE DATABASE cov_obj_db CONNECTION LIMIT = -1",
    ]),
    dbItem("IS_TEMPLATE [=] istemplate", "CREATE-DATABASE-ISTEMPLATE", [
      "CREATE DATABASE cov_obj_db IS_TEMPLATE false",
      "CREATE DATABASE cov_obj_db IS_TEMPLATE = false",
    ]),
    dbItem("OID [=] oid", "CREATE-DATABASE-OID", [
      "CREATE DATABASE cov_obj_db OID 424242",
      "CREATE DATABASE cov_obj_db OID = 424243",
    ]),
    dbItem("[ WITH ] option [ ... ]", "CREATE-DATABASE-NAME", [
      "CREATE DATABASE cov_obj_db WITH TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C' CONNECTION LIMIT 2 IS_TEMPLATE false",
    ]),
    item(
      "ALTER DATABASE … [ [ WITH ] option [ ... ] ]",
      altDb,
      [
        "ALTER DATABASE cov_obj_db ALLOW_CONNECTIONS false",
        "ALTER DATABASE cov_obj_db CONNECTION LIMIT 5",
        "ALTER DATABASE cov_obj_db IS_TEMPLATE false",
        "ALTER DATABASE cov_obj_db WITH ALLOW_CONNECTIONS true CONNECTION LIMIT -1",
      ],
      {
        ...dbExisting,
        rejects: [
          "ALTER DATABASE IF EXISTS cov_obj_db CONNECTION LIMIT 5",
          "ALTER DATABASE cov_obj_db CONNECTION 5",
        ],
      },
    ),
    item("ALTER DATABASE … RENAME TO", altDb, ["ALTER DATABASE cov_obj_db RENAME TO cov_obj_db2"], {
      cleanup: join(dbDrop, "DROP DATABASE IF EXISTS cov_obj_db2"),
      rejects: ["ALTER DATABASE cov_obj_db RENAME cov_obj_db2"],
      setup: dbExisting.setup,
    }),
    item(
      "ALTER DATABASE … OWNER TO",
      altDb,
      [
        "ALTER DATABASE cov_obj_db OWNER TO cov_obj_owner",
        "ALTER DATABASE cov_obj_db OWNER TO CURRENT_ROLE",
        "ALTER DATABASE cov_obj_db OWNER TO CURRENT_USER",
        "ALTER DATABASE cov_obj_db OWNER TO SESSION_USER",
      ],
      { cleanup: join(dbDrop, owner.cleanup), setup: join(dbExisting.setup, owner.setup) },
    ),
    item(
      "ALTER DATABASE … SET TABLESPACE",
      altDb,
      ["ALTER DATABASE cov_obj_db SET TABLESPACE cov_obj_ts"],
      {
        cleanup: join(dbDrop, tsDrop),
        setup: join(dbExisting.setup, tsCreate),
      },
    ),
    item(
      "ALTER DATABASE … REFRESH COLLATION VERSION",
      altDb,
      ["ALTER DATABASE cov_obj_db REFRESH COLLATION VERSION"],
      { ...dbExisting, rejects: ["ALTER DATABASE cov_obj_db REFRESH COLLATION"] },
    ),
    item(
      "ALTER DATABASE … SET configuration_parameter { TO | = } { value | DEFAULT }",
      altDb,
      [
        "ALTER DATABASE cov_obj_db SET work_mem TO '4MB'",
        "ALTER DATABASE cov_obj_db SET work_mem = '4MB'",
        "ALTER DATABASE cov_obj_db SET work_mem TO DEFAULT",
        "ALTER DATABASE cov_obj_db SET work_mem = DEFAULT",
      ],
      dbExisting,
    ),
    item(
      "ALTER DATABASE … SET configuration_parameter FROM CURRENT",
      altDb,
      ["ALTER DATABASE cov_obj_db SET work_mem FROM CURRENT"],
      dbExisting,
    ),
    item(
      "ALTER DATABASE … RESET { configuration_parameter | ALL }",
      altDb,
      ["ALTER DATABASE cov_obj_db RESET work_mem", "ALTER DATABASE cov_obj_db RESET ALL"],
      dbExisting,
    ),
    item(
      "DROP DATABASE [ IF EXISTS ] name [ [ WITH ] ( FORCE ) ]",
      doc("dropdatabase"),
      [
        "DROP DATABASE cov_obj_db",
        "DROP DATABASE IF EXISTS cov_obj_db",
        "DROP DATABASE cov_obj_db WITH (FORCE)",
        "DROP DATABASE cov_obj_db (FORCE)",
      ],
      {
        ...dbExisting,
        rejects: [
          "DROP DATABASE cov_obj_db, template1",
          "DROP DATABASE cov_obj_db CASCADE",
          "DROP DATABASE cov_obj_db WITH FORCE",
          "DROP DATABASE cov_obj_db FORCE",
          "DROP DATABASE cov_obj_db WITH ()",
        ],
      },
    ),
  ],
  title: "DATABASE",
};

// ---------------------------------------------------------------------------------------------
// Tablespaces (in place: LOCATION '', which the native check's connections allow)

const ts = doc("createtablespace");
const altTs = doc("altertablespace");
const tsExisting = { cleanup: tsDrop, setup: tsCreate };

const tablespaces: Section = {
  items: [
    item(
      "CREATE TABLESPACE … LOCATION 'directory'",
      ts,
      ["CREATE TABLESPACE cov_obj_ts LOCATION ''"],
      {
        cleanup: tsDrop,
        rejects: [
          "CREATE TABLESPACE cov_obj_ts",
          "CREATE TABLESPACE cov_obj_ts LOCATION obj_dir",
          "CREATE TABLESPACE IF NOT EXISTS cov_obj_ts LOCATION ''",
          "CREATE TABLESPACE cov_obj_ts WITH (seq_page_cost = 1.5) LOCATION ''",
          "CREATE TABLESPACE cov_obj_ts LOCATION '' WITH ()",
        ],
      },
    ),
    item(
      "CREATE TABLESPACE … OWNER { new_owner | CURRENT_ROLE | CURRENT_USER | SESSION_USER }",
      ts,
      [
        "CREATE TABLESPACE cov_obj_ts OWNER cov_obj_owner LOCATION ''",
        "CREATE TABLESPACE cov_obj_ts OWNER CURRENT_ROLE LOCATION ''",
        "CREATE TABLESPACE cov_obj_ts OWNER CURRENT_USER LOCATION ''",
        "CREATE TABLESPACE cov_obj_ts OWNER SESSION_USER LOCATION ''",
      ],
      {
        cleanup: join(tsDrop, owner.cleanup),
        rejects: [
          "CREATE TABLESPACE cov_obj_ts LOCATION '' OWNER cov_obj_owner",
          "CREATE TABLESPACE cov_obj_ts OWNER LOCATION ''",
        ],
        setup: owner.setup,
      },
    ),
    item(
      "CREATE TABLESPACE … WITH ( tablespace_option = value [, ...] )",
      ts,
      [
        "CREATE TABLESPACE cov_obj_ts LOCATION '' WITH (seq_page_cost = 1.5)",
        "CREATE TABLESPACE cov_obj_ts LOCATION '' WITH (seq_page_cost = 1.5, random_page_cost = 2)",
      ],
      { cleanup: tsDrop },
    ),
    item(
      "ALTER TABLESPACE … RENAME TO",
      altTs,
      ["ALTER TABLESPACE cov_obj_ts RENAME TO cov_obj_ts2"],
      {
        cleanup: join(tsDrop, "DROP TABLESPACE IF EXISTS cov_obj_ts2"),
        rejects: [
          "ALTER TABLESPACE cov_obj_ts RENAME cov_obj_ts2",
          "ALTER TABLESPACE IF EXISTS cov_obj_ts RENAME TO cov_obj_ts2",
        ],
        setup: tsExisting.setup,
      },
    ),
    item(
      "ALTER TABLESPACE … OWNER TO",
      altTs,
      [
        "ALTER TABLESPACE cov_obj_ts OWNER TO cov_obj_owner",
        "ALTER TABLESPACE cov_obj_ts OWNER TO CURRENT_USER",
        "ALTER TABLESPACE cov_obj_ts OWNER TO SESSION_USER",
      ],
      { cleanup: join(tsDrop, owner.cleanup), setup: join(tsExisting.setup, owner.setup) },
    ),
    item(
      "ALTER TABLESPACE … SET ( tablespace_option = value [, ...] )",
      altTs,
      [
        "ALTER TABLESPACE cov_obj_ts SET (seq_page_cost = 2)",
        "ALTER TABLESPACE cov_obj_ts SET (random_page_cost = 2, effective_io_concurrency = 4)",
      ],
      {
        ...tsExisting,
        rejects: [
          "ALTER TABLESPACE cov_obj_ts SET seq_page_cost = 2",
          "ALTER TABLESPACE cov_obj_ts SET ()",
        ],
      },
    ),
    item(
      "ALTER TABLESPACE … RESET ( tablespace_option [, ...] )",
      altTs,
      [
        "ALTER TABLESPACE cov_obj_ts RESET (seq_page_cost)",
        "ALTER TABLESPACE cov_obj_ts RESET (seq_page_cost, random_page_cost)",
      ],
      {
        ...tsExisting,
        rejects: [
          "ALTER TABLESPACE cov_obj_ts RESET ()",
          "ALTER TABLESPACE cov_obj_ts RESET seq_page_cost",
        ],
      },
    ),
    item(
      "DROP TABLESPACE",
      doc("droptablespace"),
      ["DROP TABLESPACE cov_obj_ts", "DROP TABLESPACE IF EXISTS cov_obj_ts"],
      {
        ...tsExisting,
        rejects: [
          "DROP TABLESPACE",
          "DROP TABLESPACE cov_obj_ts CASCADE",
          "DROP TABLESPACE cov_obj_ts, pg_default",
        ],
      },
    ),
  ],
  title: "TABLESPACE",
};

// ---------------------------------------------------------------------------------------------
// GRANT and REVOKE

const grant = doc("grant");
const revoke = doc("revoke");
const grantee = roles("cov_obj_g");
const lo = "SELECT lo_create(424242)";
const privilegeObjects = join(
  "CREATE TABLE obj_tab (a int, b int)",
  "CREATE TABLE obj_tab2 (a int)",
  "CREATE SEQUENCE obj_seq",
  "CREATE SEQUENCE obj_seq2",
  "CREATE SCHEMA obj_s",
  "CREATE SCHEMA obj_s2",
  "CREATE DOMAIN obj_dom AS int",
  "CREATE TYPE obj_typ AS ENUM ('x')",
  fnSetup,
  procSetup,
  "CREATE FOREIGN DATA WRAPPER obj_fdw",
  "CREATE SERVER obj_srv FOREIGN DATA WRAPPER obj_fdw",
  lo,
  "SELECT lo_create(424243)",
  grantee.setup,
);
const onGrantee = { cleanup: grantee.cleanup, setup: privilegeObjects };
const onDatabase = {
  cleanup: join(dbDrop, grantee.cleanup),
  setup: join(privilegeObjects, dbExisting.setup),
};
const onParameter = {
  cleanup: join("REVOKE ALL ON PARAMETER work_mem, search_path FROM cov_obj_g", grantee.cleanup),
  setup: privilegeObjects,
};
const onTablespace = {
  cleanup: join("REVOKE ALL ON TABLESPACE pg_default FROM cov_obj_g", grantee.cleanup),
  setup: privilegeObjects,
};
const membership = {
  cleanup: join(
    grantee.cleanup,
    "DROP ROLE IF EXISTS cov_obj_m1",
    "DROP ROLE IF EXISTS cov_obj_m2",
  ),
  setup: join(grantee.setup, "CREATE ROLE cov_obj_m1", "CREATE ROLE cov_obj_m2"),
};
const membershipGranted = {
  cleanup: membership.cleanup,
  setup: join(membership.setup, "GRANT cov_obj_m1, cov_obj_m2 TO cov_obj_g WITH ADMIN OPTION"),
};

const grants: Section = {
  items: [
    item(
      "GRANT { SELECT | INSERT | UPDATE | DELETE | TRUNCATE | REFERENCES | TRIGGER | MAINTAIN } [, ...] ON [ TABLE ]",
      grant,
      [
        "GRANT SELECT ON TABLE obj_tab TO cov_obj_g",
        "GRANT INSERT ON TABLE obj_tab TO cov_obj_g",
        "GRANT UPDATE ON TABLE obj_tab TO cov_obj_g",
        "GRANT DELETE ON TABLE obj_tab TO cov_obj_g",
        "GRANT TRUNCATE ON TABLE obj_tab TO cov_obj_g",
        "GRANT REFERENCES ON TABLE obj_tab TO cov_obj_g",
        "GRANT TRIGGER ON TABLE obj_tab TO cov_obj_g",
        "GRANT MAINTAIN ON TABLE obj_tab TO cov_obj_g",
        "GRANT SELECT, INSERT, UPDATE ON TABLE obj_tab TO cov_obj_g",
      ],
      {
        ...onGrantee,
        rejects: [
          "GRANT ON obj_tab TO cov_obj_g",
          "GRANT SELECT obj_tab TO cov_obj_g",
          "GRANT SELECT ON obj_tab TO",
          "GRANT ALL, SELECT ON obj_tab TO cov_obj_g",
          "GRANT SELECT ON VIEW obj_tab TO cov_obj_g",
          "GRANT SELECT ON INDEX obj_tab TO cov_obj_g",
        ],
      },
    ),
    item(
      "GRANT ALL [ PRIVILEGES ] ON [ TABLE ]",
      grant,
      [
        "GRANT ALL ON TABLE obj_tab TO cov_obj_g",
        "GRANT ALL PRIVILEGES ON TABLE obj_tab TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT … ON [ TABLE ] table_name [, ...]",
      grant,
      [
        "GRANT SELECT ON obj_tab TO cov_obj_g",
        "GRANT SELECT ON TABLE obj_tab, public.obj_tab2 TO cov_obj_g",
        "GRANT SELECT ON obj_tab, obj_tab2 TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT … ON ALL TABLES IN SCHEMA schema_name [, ...]",
      grant,
      [
        "GRANT SELECT ON ALL TABLES IN SCHEMA public TO cov_obj_g",
        "GRANT ALL ON ALL TABLES IN SCHEMA public, obj_s TO cov_obj_g",
      ],
      {
        ...onGrantee,
        rejects: [
          "GRANT SELECT ON ALL TABLES TO cov_obj_g",
          "GRANT USAGE ON ALL TYPES IN SCHEMA public TO cov_obj_g",
        ],
      },
    ),
    item(
      "GRANT … TO role_specification [, ...]",
      doc("grant", "SQL-GRANT-DESCRIPTION-OBJECTS"),
      [
        "GRANT SELECT ON obj_tab TO GROUP cov_obj_g",
        "GRANT SELECT ON obj_tab TO PUBLIC",
        "GRANT SELECT ON obj_tab TO CURRENT_ROLE",
        "GRANT SELECT ON obj_tab TO CURRENT_USER",
        "GRANT SELECT ON obj_tab TO SESSION_USER",
        "GRANT SELECT ON obj_tab TO cov_obj_g, PUBLIC",
      ],
      onGrantee,
    ),
    item(
      "GRANT … WITH GRANT OPTION",
      grant,
      ["GRANT SELECT ON obj_tab TO cov_obj_g WITH GRANT OPTION"],
      {
        ...onGrantee,
        rejects: [
          "GRANT SELECT ON obj_tab TO cov_obj_g CASCADE",
          "GRANT GRANT OPTION FOR SELECT ON obj_tab TO cov_obj_g",
          "GRANT SELECT ON obj_tab TO cov_obj_g GRANTED BY CURRENT_USER WITH GRANT OPTION",
        ],
      },
    ),
    item(
      "GRANT … GRANTED BY role_specification",
      grant,
      [
        "GRANT SELECT ON obj_tab TO cov_obj_g GRANTED BY CURRENT_USER",
        "GRANT SELECT ON obj_tab TO cov_obj_g WITH GRANT OPTION GRANTED BY CURRENT_ROLE",
        "GRANT SELECT ON obj_tab TO cov_obj_g GRANTED BY SESSION_USER",
      ],
      onGrantee,
    ),
    item(
      "GRANT { SELECT | INSERT | UPDATE | REFERENCES } ( column_name [, ...] ) ON [ TABLE ]",
      grant,
      [
        "GRANT SELECT (a) ON TABLE obj_tab TO cov_obj_g",
        "GRANT INSERT (a, b) ON obj_tab TO cov_obj_g",
        "GRANT UPDATE (a) ON obj_tab TO cov_obj_g",
        "GRANT REFERENCES (a) ON obj_tab TO cov_obj_g",
        "GRANT SELECT (a), UPDATE (b) ON obj_tab TO cov_obj_g",
        "GRANT ALL (a) ON obj_tab TO cov_obj_g",
        "GRANT ALL PRIVILEGES (a, b) ON obj_tab, obj_tab2 TO cov_obj_g WITH GRANT OPTION",
      ],
      {
        cleanup: grantee.cleanup,
        rejects: ["GRANT SELECT () ON obj_tab TO cov_obj_g"],
        setup: join(privilegeObjects, "ALTER TABLE obj_tab2 ADD COLUMN b int"),
      },
    ),
    item(
      "GRANT { USAGE | SELECT | UPDATE } [, ...] | ALL ON { SEQUENCE … | ALL SEQUENCES IN SCHEMA … }",
      grant,
      [
        "GRANT USAGE ON SEQUENCE obj_seq TO cov_obj_g",
        "GRANT SELECT ON SEQUENCE obj_seq TO cov_obj_g",
        "GRANT UPDATE ON SEQUENCE obj_seq TO cov_obj_g",
        "GRANT USAGE, SELECT ON SEQUENCE obj_seq, obj_seq2 TO cov_obj_g",
        "GRANT ALL PRIVILEGES ON SEQUENCE obj_seq TO cov_obj_g",
        "GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO cov_obj_g",
        "GRANT USAGE ON ALL SEQUENCES IN SCHEMA public, obj_s TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT { CREATE | CONNECT | TEMPORARY | TEMP } [, ...] | ALL ON DATABASE",
      grant,
      [
        "GRANT CREATE ON DATABASE cov_obj_db TO cov_obj_g",
        "GRANT CONNECT ON DATABASE cov_obj_db TO cov_obj_g",
        "GRANT TEMPORARY ON DATABASE cov_obj_db TO cov_obj_g",
        "GRANT TEMP ON DATABASE cov_obj_db TO cov_obj_g",
        "GRANT CREATE, CONNECT ON DATABASE cov_obj_db TO cov_obj_g",
        "GRANT ALL ON DATABASE cov_obj_db TO cov_obj_g",
      ],
      onDatabase,
    ),
    item(
      "GRANT { USAGE | ALL } ON DOMAIN",
      grant,
      [
        "GRANT USAGE ON DOMAIN obj_dom TO cov_obj_g",
        "GRANT ALL PRIVILEGES ON DOMAIN obj_dom TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT { USAGE | ALL } ON FOREIGN DATA WRAPPER",
      grant,
      [
        "GRANT USAGE ON FOREIGN DATA WRAPPER obj_fdw TO cov_obj_g",
        "GRANT ALL ON FOREIGN DATA WRAPPER obj_fdw TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT { USAGE | ALL } ON FOREIGN SERVER",
      grant,
      [
        "GRANT USAGE ON FOREIGN SERVER obj_srv TO cov_obj_g",
        "GRANT ALL ON FOREIGN SERVER obj_srv TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT { EXECUTE | ALL } ON { FUNCTION | PROCEDURE | ROUTINE } routine_name [ ( … ) ] [, ...]",
      grant,
      [
        "GRANT EXECUTE ON FUNCTION obj_fn TO cov_obj_g",
        "GRANT EXECUTE ON FUNCTION obj_fn(int) TO cov_obj_g",
        "GRANT EXECUTE ON FUNCTION obj_fn(IN a int), obj_fn(int) TO cov_obj_g",
        "GRANT EXECUTE ON PROCEDURE obj_pr(int) TO cov_obj_g",
        "GRANT EXECUTE ON ROUTINE obj_fn(int) TO cov_obj_g",
        "GRANT ALL ON FUNCTION obj_fn(int) TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT … ON ALL { FUNCTIONS | PROCEDURES | ROUTINES } IN SCHEMA schema_name [, ...]",
      grant,
      [
        "GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO cov_obj_g",
        "GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA public TO cov_obj_g",
        "GRANT ALL ON ALL ROUTINES IN SCHEMA public, obj_s TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT { USAGE | ALL } ON LANGUAGE",
      grant,
      [
        "GRANT USAGE ON LANGUAGE plpgsql TO cov_obj_g",
        "GRANT ALL ON LANGUAGE plpgsql, sql TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT { SELECT | UPDATE } [, ...] | ALL ON LARGE OBJECT",
      grant,
      [
        "GRANT SELECT ON LARGE OBJECT 424242 TO cov_obj_g",
        "GRANT UPDATE ON LARGE OBJECT 424242 TO cov_obj_g",
        "GRANT SELECT, UPDATE ON LARGE OBJECT 424242, 424243 TO cov_obj_g",
        "GRANT ALL ON LARGE OBJECT 424242 TO cov_obj_g",
      ],
      { ...onGrantee, rejects: ["GRANT SELECT ON LARGE OBJECT obj_tab TO cov_obj_g"] },
    ),
    item(
      "GRANT { SET | ALTER SYSTEM } [, ...] | ALL ON PARAMETER",
      grant,
      [
        "GRANT SET ON PARAMETER work_mem TO cov_obj_g",
        "GRANT ALTER SYSTEM ON PARAMETER work_mem TO cov_obj_g",
        "GRANT SET, ALTER SYSTEM ON PARAMETER work_mem, search_path TO cov_obj_g",
        "GRANT ALL PRIVILEGES ON PARAMETER work_mem TO cov_obj_g",
      ],
      {
        ...onParameter,
        rejects: ["GRANT ALTER SYSTEM (a) ON PARAMETER work_mem TO cov_obj_g"],
      },
    ),
    item(
      "GRANT { CREATE | USAGE } [, ...] | ALL ON SCHEMA",
      grant,
      [
        "GRANT CREATE ON SCHEMA obj_s TO cov_obj_g",
        "GRANT USAGE ON SCHEMA obj_s TO cov_obj_g",
        "GRANT CREATE, USAGE ON SCHEMA obj_s, obj_s2 TO cov_obj_g",
        "GRANT ALL ON SCHEMA obj_s TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT { CREATE | ALL } ON TABLESPACE",
      grant,
      [
        "GRANT CREATE ON TABLESPACE pg_default TO cov_obj_g",
        "GRANT ALL ON TABLESPACE pg_default TO cov_obj_g",
      ],
      onTablespace,
    ),
    item(
      "GRANT { USAGE | ALL } ON TYPE",
      grant,
      [
        "GRANT USAGE ON TYPE obj_typ TO cov_obj_g",
        "GRANT ALL ON TYPE obj_typ, obj_dom TO cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "GRANT role_name [, ...] TO role_specification [, ...]",
      doc("grant", "SQL-GRANT-DESCRIPTION-ROLES"),
      [
        "GRANT cov_obj_m1 TO cov_obj_g",
        "GRANT cov_obj_m1, cov_obj_m2 TO cov_obj_g, CURRENT_ROLE",
        "GRANT cov_obj_m1 TO CURRENT_USER",
        "GRANT cov_obj_m1 TO SESSION_USER",
      ],
      {
        ...membership,
        note: "The docs allow `GROUP role_name` as a grantee here too, but the engine refuses it for role membership.",
        rejects: ["GRANT cov_obj_m1 TO GROUP cov_obj_g"],
      },
    ),
    item(
      "GRANT role_name … WITH { ADMIN | INHERIT | SET } { OPTION | TRUE | FALSE }",
      doc("grant", "SQL-GRANT-DESCRIPTION-ROLES"),
      [
        "GRANT cov_obj_m1 TO cov_obj_g WITH ADMIN OPTION",
        "GRANT cov_obj_m1 TO cov_obj_g WITH ADMIN TRUE",
        "GRANT cov_obj_m1 TO cov_obj_g WITH ADMIN FALSE",
        "GRANT cov_obj_m1 TO cov_obj_g WITH INHERIT OPTION",
        "GRANT cov_obj_m1 TO cov_obj_g WITH INHERIT TRUE",
        "GRANT cov_obj_m1 TO cov_obj_g WITH INHERIT FALSE",
        "GRANT cov_obj_m1 TO cov_obj_g WITH SET OPTION",
        "GRANT cov_obj_m1 TO cov_obj_g WITH SET TRUE",
        "GRANT cov_obj_m1 TO cov_obj_g WITH SET FALSE",
      ],
      {
        ...membership,
        rejects: [
          "GRANT cov_obj_m1 TO cov_obj_g WITH ADMIN",
          "GRANT cov_obj_m1 TO cov_obj_g WITH GRANT OPTION",
        ],
      },
    ),
    item(
      "GRANT role_name … GRANTED BY role_specification",
      doc("grant", "SQL-GRANT-DESCRIPTION-ROLES"),
      [
        "GRANT cov_obj_m1 TO cov_obj_g GRANTED BY CURRENT_USER",
        "GRANT cov_obj_m1 TO cov_obj_g WITH ADMIN OPTION GRANTED BY CURRENT_ROLE",
      ],
      membership,
    ),
  ],
  title: "GRANT",
};

const revokes: Section = {
  items: [
    item(
      "REVOKE { SELECT | INSERT | UPDATE | DELETE | TRUNCATE | REFERENCES | TRIGGER | MAINTAIN } [, ...] | ALL ON [ TABLE ]",
      revoke,
      [
        "REVOKE SELECT ON TABLE obj_tab FROM cov_obj_g",
        "REVOKE INSERT, UPDATE, DELETE ON obj_tab FROM cov_obj_g",
        "REVOKE TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON obj_tab FROM cov_obj_g",
        "REVOKE ALL ON TABLE obj_tab, obj_tab2 FROM cov_obj_g",
        "REVOKE ALL PRIVILEGES ON obj_tab FROM cov_obj_g",
        "REVOKE SELECT ON ALL TABLES IN SCHEMA public, obj_s FROM cov_obj_g",
      ],
      {
        ...onGrantee,
        rejects: [
          "REVOKE ON obj_tab FROM cov_obj_g",
          "REVOKE SELECT ON obj_tab",
          "REVOKE SELECT ON obj_tab FROM",
          "REVOKE SELECT ON obj_tab TO cov_obj_g",
          "REVOKE SELECT ON ALL TABLES FROM cov_obj_g",
          "REVOKE SELECT ON obj_tab FROM cov_obj_g WITH GRANT OPTION",
        ],
      },
    ),
    item(
      "REVOKE GRANT OPTION FOR",
      revoke,
      [
        "REVOKE GRANT OPTION FOR SELECT ON obj_tab FROM cov_obj_g",
        "REVOKE GRANT OPTION FOR ALL ON obj_tab FROM cov_obj_g CASCADE",
      ],
      { ...onGrantee, rejects: ["REVOKE GRANT OPTION SELECT ON obj_tab FROM cov_obj_g"] },
    ),
    item(
      "REVOKE … FROM role_specification [, ...]",
      revoke,
      [
        "REVOKE SELECT ON obj_tab FROM GROUP cov_obj_g",
        "REVOKE SELECT ON obj_tab FROM PUBLIC",
        "REVOKE SELECT ON obj_tab FROM CURRENT_ROLE",
        "REVOKE SELECT ON obj_tab FROM CURRENT_USER",
        "REVOKE SELECT ON obj_tab FROM SESSION_USER",
        "REVOKE SELECT ON obj_tab FROM cov_obj_g, PUBLIC",
      ],
      onGrantee,
    ),
    item(
      "REVOKE … GRANTED BY role_specification",
      revoke,
      ["REVOKE SELECT ON obj_tab FROM cov_obj_g GRANTED BY CURRENT_USER"],
      onGrantee,
    ),
    item(
      "REVOKE … [ CASCADE | RESTRICT ]",
      revoke,
      [
        "REVOKE SELECT ON obj_tab FROM cov_obj_g CASCADE",
        "REVOKE SELECT ON obj_tab FROM cov_obj_g GRANTED BY CURRENT_ROLE RESTRICT",
      ],
      {
        ...onGrantee,
        rejects: [
          "REVOKE SELECT ON obj_tab FROM cov_obj_g CASCADE RESTRICT",
          "REVOKE SELECT ON obj_tab FROM cov_obj_g CASCADE GRANTED BY CURRENT_USER",
        ],
      },
    ),
    item(
      "REVOKE { SELECT | INSERT | UPDATE | REFERENCES } ( column_name [, ...] ) ON [ TABLE ]",
      revoke,
      [
        "REVOKE SELECT (a) ON TABLE obj_tab FROM cov_obj_g",
        "REVOKE INSERT (a, b), UPDATE (a), REFERENCES (b) ON obj_tab FROM cov_obj_g",
        "REVOKE ALL (a) ON obj_tab FROM cov_obj_g",
        "REVOKE GRANT OPTION FOR ALL PRIVILEGES (a) ON obj_tab FROM cov_obj_g RESTRICT",
      ],
      onGrantee,
    ),
    item(
      "REVOKE … ON { SEQUENCE … | ALL SEQUENCES IN SCHEMA … }",
      revoke,
      [
        "REVOKE USAGE ON SEQUENCE obj_seq FROM cov_obj_g",
        "REVOKE SELECT, UPDATE ON SEQUENCE obj_seq, obj_seq2 FROM cov_obj_g",
        "REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "REVOKE … ON DATABASE",
      revoke,
      [
        "REVOKE CREATE, CONNECT ON DATABASE cov_obj_db FROM cov_obj_g",
        "REVOKE TEMPORARY ON DATABASE cov_obj_db FROM cov_obj_g",
        "REVOKE TEMP ON DATABASE cov_obj_db FROM cov_obj_g",
        "REVOKE ALL ON DATABASE cov_obj_db FROM cov_obj_g",
      ],
      onDatabase,
    ),
    item(
      "REVOKE … ON DOMAIN",
      revoke,
      [
        "REVOKE USAGE ON DOMAIN obj_dom FROM cov_obj_g",
        "REVOKE ALL ON DOMAIN obj_dom FROM cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "REVOKE … ON FOREIGN DATA WRAPPER",
      revoke,
      [
        "REVOKE USAGE ON FOREIGN DATA WRAPPER obj_fdw FROM cov_obj_g",
        "REVOKE ALL ON FOREIGN DATA WRAPPER obj_fdw FROM cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "REVOKE … ON FOREIGN SERVER",
      revoke,
      [
        "REVOKE USAGE ON FOREIGN SERVER obj_srv FROM cov_obj_g",
        "REVOKE ALL ON FOREIGN SERVER obj_srv FROM cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "REVOKE … ON { FUNCTION | PROCEDURE | ROUTINE } … | ALL { FUNCTIONS | PROCEDURES | ROUTINES } IN SCHEMA …",
      revoke,
      [
        "REVOKE EXECUTE ON FUNCTION obj_fn(int) FROM cov_obj_g",
        "REVOKE EXECUTE ON FUNCTION obj_fn FROM cov_obj_g",
        "REVOKE EXECUTE ON PROCEDURE obj_pr(int) FROM cov_obj_g",
        "REVOKE ALL ON ROUTINE obj_fn(IN a int) FROM cov_obj_g",
        "REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM cov_obj_g",
        "REVOKE EXECUTE ON ALL PROCEDURES IN SCHEMA public FROM cov_obj_g",
        "REVOKE EXECUTE ON ALL ROUTINES IN SCHEMA public FROM cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "REVOKE … ON LANGUAGE",
      revoke,
      [
        "REVOKE USAGE ON LANGUAGE plpgsql FROM cov_obj_g",
        "REVOKE ALL ON LANGUAGE plpgsql FROM cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "REVOKE … ON LARGE OBJECT",
      revoke,
      [
        "REVOKE SELECT ON LARGE OBJECT 424242 FROM cov_obj_g",
        "REVOKE SELECT, UPDATE ON LARGE OBJECT 424242, 424243 FROM cov_obj_g",
        "REVOKE ALL ON LARGE OBJECT 424242 FROM cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "REVOKE … ON PARAMETER",
      revoke,
      [
        "REVOKE SET ON PARAMETER work_mem FROM cov_obj_g",
        "REVOKE SET, ALTER SYSTEM ON PARAMETER work_mem, search_path FROM cov_obj_g",
        "REVOKE ALL ON PARAMETER work_mem FROM cov_obj_g",
      ],
      onParameter,
    ),
    item(
      "REVOKE … ON SCHEMA",
      revoke,
      [
        "REVOKE CREATE ON SCHEMA obj_s FROM cov_obj_g",
        "REVOKE CREATE, USAGE ON SCHEMA obj_s, obj_s2 FROM cov_obj_g",
        "REVOKE ALL ON SCHEMA obj_s FROM cov_obj_g",
      ],
      onGrantee,
    ),
    item(
      "REVOKE … ON TABLESPACE",
      revoke,
      [
        "REVOKE CREATE ON TABLESPACE pg_default FROM cov_obj_g",
        "REVOKE ALL ON TABLESPACE pg_default FROM cov_obj_g",
      ],
      onTablespace,
    ),
    item(
      "REVOKE … ON TYPE",
      revoke,
      ["REVOKE USAGE ON TYPE obj_typ FROM cov_obj_g", "REVOKE ALL ON TYPE obj_typ FROM cov_obj_g"],
      onGrantee,
    ),
    item(
      "REVOKE role_name [, ...] FROM role_specification [, ...]",
      revoke,
      [
        "REVOKE cov_obj_m1 FROM cov_obj_g",
        "REVOKE cov_obj_m1, cov_obj_m2 FROM cov_obj_g, CURRENT_USER",
        "REVOKE cov_obj_m1 FROM cov_obj_g GRANTED BY CURRENT_USER",
        "REVOKE cov_obj_m1 FROM cov_obj_g CASCADE",
        "REVOKE cov_obj_m1 FROM cov_obj_g RESTRICT",
      ],
      {
        ...membershipGranted,
        rejects: [
          "REVOKE cov_obj_m1 TO cov_obj_g",
          "REVOKE cov_obj_m1 FROM GROUP cov_obj_g",
          "REVOKE cov_obj_m1 FROM cov_obj_g WITH ADMIN OPTION",
        ],
      },
    ),
    item(
      "REVOKE { ADMIN | INHERIT | SET } OPTION FOR role_name",
      revoke,
      [
        "REVOKE ADMIN OPTION FOR cov_obj_m1 FROM cov_obj_g",
        "REVOKE INHERIT OPTION FOR cov_obj_m1 FROM cov_obj_g",
        "REVOKE SET OPTION FOR cov_obj_m1, cov_obj_m2 FROM cov_obj_g CASCADE",
      ],
      {
        ...membershipGranted,
        rejects: [
          "REVOKE ADMIN OPTION cov_obj_m1 FROM cov_obj_g",
          "REVOKE GRANT OPTION FOR cov_obj_m1 FROM cov_obj_g",
        ],
      },
    ),
  ],
  title: "REVOKE",
};

// ---------------------------------------------------------------------------------------------
// ALTER DEFAULT PRIVILEGES

const adp = doc("alterdefaultprivileges");
const adpRoles = roles("cov_obj_dp", "cov_obj_g");
const adpSetup = {
  cleanup: adpRoles.cleanup,
  setup: join("CREATE SCHEMA obj_s", "CREATE SCHEMA obj_s2", adpRoles.setup),
};

const defaultPrivileges: Section = {
  items: [
    item(
      "ALTER DEFAULT PRIVILEGES [ FOR { ROLE | USER } target_role [, ...] ]",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES FOR ROLE cov_obj_dp GRANT SELECT ON TABLES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES FOR USER cov_obj_dp GRANT SELECT ON TABLES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES FOR ROLE cov_obj_dp, cov_obj_g GRANT SELECT ON TABLES TO PUBLIC",
      ],
      {
        ...adpSetup,
        rejects: [
          "ALTER DEFAULT PRIVILEGES",
          "ALTER DEFAULT PRIVILEGES FOR ROLE cov_obj_dp",
          "ALTER DEFAULT PRIVILEGES FOR cov_obj_dp GRANT SELECT ON TABLES TO cov_obj_g",
        ],
      },
    ),
    item(
      "ALTER DEFAULT PRIVILEGES [ IN SCHEMA schema_name [, ...] ]",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES IN SCHEMA obj_s GRANT SELECT ON TABLES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES IN SCHEMA obj_s, obj_s2 GRANT SELECT ON TABLES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES FOR ROLE cov_obj_dp IN SCHEMA obj_s GRANT SELECT ON TABLES TO cov_obj_g",
      ],
      {
        ...adpSetup,
        rejects: [
          "ALTER DEFAULT PRIVILEGES IN obj_s GRANT SELECT ON TABLES TO cov_obj_g",
          "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO cov_obj_g IN SCHEMA obj_s",
        ],
      },
    ),
    item(
      "ALTER DEFAULT PRIVILEGES GRANT … ON TABLES",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT INSERT, UPDATE, DELETE ON TABLES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON TABLES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT ALL PRIVILEGES ON TABLES TO cov_obj_g",
      ],
      {
        ...adpSetup,
        rejects: [
          "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLE TO cov_obj_g",
          "ALTER DEFAULT PRIVILEGES GRANT SELECT ON VIEWS TO cov_obj_g",
          "ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON PROCEDURES TO cov_obj_g",
          "ALTER DEFAULT PRIVILEGES GRANT CONNECT ON DATABASES TO cov_obj_g",
          "ALTER DEFAULT PRIVILEGES GRANT SELECT ON LARGE OBJECT TO cov_obj_g",
          "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES obj_s TO cov_obj_g",
          "ALTER DEFAULT PRIVILEGES GRANT SELECT ON ALL TABLES TO cov_obj_g",
        ],
      },
    ),
    item(
      "ALTER DEFAULT PRIVILEGES GRANT … TO { [ GROUP ] role_name | PUBLIC } [, ...] [ WITH GRANT OPTION ]",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO GROUP cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC",
        "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO cov_obj_g, cov_obj_dp",
        "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO cov_obj_g WITH GRANT OPTION",
      ],
      {
        ...adpSetup,
        rejects: [
          "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO cov_obj_g GRANTED BY CURRENT_USER",
          "ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO cov_obj_g CASCADE",
        ],
      },
    ),
    item(
      "ALTER DEFAULT PRIVILEGES GRANT … ON SEQUENCES",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES GRANT USAGE ON SEQUENCES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT SELECT, UPDATE ON SEQUENCES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT ALL ON SEQUENCES TO cov_obj_g",
      ],
      adpSetup,
    ),
    item(
      "ALTER DEFAULT PRIVILEGES GRANT … ON { FUNCTIONS | ROUTINES }",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON ROUTINES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT ALL PRIVILEGES ON FUNCTIONS TO cov_obj_g",
      ],
      adpSetup,
    ),
    item(
      "ALTER DEFAULT PRIVILEGES GRANT … ON TYPES",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES GRANT USAGE ON TYPES TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT ALL ON TYPES TO cov_obj_g",
      ],
      adpSetup,
    ),
    item(
      "ALTER DEFAULT PRIVILEGES GRANT … ON SCHEMAS",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT USAGE, CREATE ON SCHEMAS TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT ALL ON SCHEMAS TO cov_obj_g",
      ],
      adpSetup,
    ),
    item(
      "ALTER DEFAULT PRIVILEGES GRANT … ON LARGE OBJECTS",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES GRANT SELECT ON LARGE OBJECTS TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT SELECT, UPDATE ON LARGE OBJECTS TO cov_obj_g",
        "ALTER DEFAULT PRIVILEGES GRANT ALL ON LARGE OBJECTS TO cov_obj_g",
      ],
      adpSetup,
    ),
    item(
      "ALTER DEFAULT PRIVILEGES REVOKE … ON { TABLES | SEQUENCES | FUNCTIONS | ROUTINES | TYPES | SCHEMAS | LARGE OBJECTS }",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM cov_obj_g",
        "ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM PUBLIC",
        "ALTER DEFAULT PRIVILEGES REVOKE USAGE ON SEQUENCES FROM GROUP cov_obj_g",
        "ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC",
        "ALTER DEFAULT PRIVILEGES REVOKE ALL PRIVILEGES ON ROUTINES FROM cov_obj_g",
        "ALTER DEFAULT PRIVILEGES REVOKE USAGE ON TYPES FROM PUBLIC",
        "ALTER DEFAULT PRIVILEGES REVOKE USAGE, CREATE ON SCHEMAS FROM cov_obj_g",
        "ALTER DEFAULT PRIVILEGES REVOKE SELECT, UPDATE ON LARGE OBJECTS FROM cov_obj_g",
      ],
      {
        ...adpSetup,
        rejects: [
          "ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM cov_obj_g WITH GRANT OPTION",
        ],
      },
    ),
    item(
      "ALTER DEFAULT PRIVILEGES REVOKE GRANT OPTION FOR … [ CASCADE | RESTRICT ]",
      adp,
      [
        "ALTER DEFAULT PRIVILEGES REVOKE GRANT OPTION FOR SELECT ON TABLES FROM cov_obj_g",
        "ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM cov_obj_g CASCADE",
        "ALTER DEFAULT PRIVILEGES FOR ROLE cov_obj_dp IN SCHEMA obj_s REVOKE GRANT OPTION FOR ALL ON SEQUENCES FROM cov_obj_g RESTRICT",
      ],
      adpSetup,
    ),
  ],
  title: "ALTER DEFAULT PRIVILEGES",
};

// ---------------------------------------------------------------------------------------------
// COMMENT ON

const comment = doc("comment");
const commentRole = roles("cov_obj_role");

const comments: Section = {
  items: [
    ...memberKinds.map((member) =>
      item(
        `COMMENT ON ${member.kind}`,
        comment,
        [`COMMENT ON ${member.kind} ${member.target} IS 'obj comment'`],
        {
          setup: member.setup,
        },
      ),
    ),
    item(
      "COMMENT ON AGGREGATE … ( aggregate_signature )",
      comment,
      [
        "COMMENT ON AGGREGATE obj_ag_star(*) IS 'obj comment'",
        "COMMENT ON AGGREGATE obj_ag(IN a int) IS 'obj comment'",
        "COMMENT ON AGGREGATE obj_ag_os(float8 ORDER BY anyelement) IS 'obj comment'",
      ],
      {
        rejects: [
          "COMMENT ON AGGREGATE obj_ag IS 'obj comment'",
          "COMMENT ON AGGREGATE obj_ag() IS 'obj comment'",
          "COMMENT ON AGGREGATE obj_ag(int,) IS 'obj comment'",
          "COMMENT ON AGGREGATE obj_ag(int), obj_ag_star(*) IS 'obj comment'",
        ],
        setup: aggSetup,
      },
    ),
    item(
      "COMMENT ON { FUNCTION | PROCEDURE | ROUTINE } name (without argument list)",
      comment,
      [
        "COMMENT ON FUNCTION obj_fn IS 'obj comment'",
        "COMMENT ON PROCEDURE obj_pr IS 'obj comment'",
        "COMMENT ON ROUTINE public.obj_fn IS 'obj comment'",
      ],
      {
        rejects: [
          "COMMENT ON FUNCTION obj_fn(int,) IS 'obj comment'",
          "COMMENT ON FUNCTION obj_fn() IS",
          "COMMENT ON PROCEDURE obj_pr(int,) IS 'obj comment'",
          "COMMENT ON ROUTINE select IS 'obj comment'",
          "COMMENT ON FUNCTION obj_fn, obj_pr IS 'obj comment'",
        ],
        setup: join(fnSetup, procSetup),
      },
    ),
    item(
      "COMMENT ON COLUMN relation_name.column_name",
      comment,
      [
        "COMMENT ON COLUMN obj_tab.a IS 'obj comment'",
        "COMMENT ON COLUMN public.obj_tab.a IS 'obj comment'",
      ],
      {
        rejects: [
          "COMMENT ON COLUMN IS 'obj comment'",
          "COMMENT ON COLUMN obj_tab.a, obj_tab.a IS 'obj comment'",
          "COMMENT ON COLUMN obj_tab.a IS",
        ],
        setup: "CREATE TABLE obj_tab (a int)",
      },
    ),
    item(
      "COMMENT ON CONSTRAINT constraint_name ON table_name",
      comment,
      ["COMMENT ON CONSTRAINT obj_chk ON obj_tab IS 'obj comment'"],
      {
        rejects: [
          "COMMENT ON CONSTRAINT obj_chk IS 'obj comment'",
          "COMMENT ON CONSTRAINT obj_chk ON IS 'obj comment'",
          "COMMENT ON CONSTRAINT ON obj_tab IS 'obj comment'",
        ],
        setup: "CREATE TABLE obj_tab (a int CONSTRAINT obj_chk CHECK (a > 0))",
      },
    ),
    item(
      "COMMENT ON CONSTRAINT constraint_name ON DOMAIN domain_name",
      comment,
      ["COMMENT ON CONSTRAINT obj_dchk ON DOMAIN obj_dom IS 'obj comment'"],
      { setup: "CREATE DOMAIN obj_dom AS int CONSTRAINT obj_dchk CHECK (VALUE > 0)" },
    ),
    item(
      "COMMENT ON DATABASE",
      comment,
      ["COMMENT ON DATABASE cov_obj_db IS 'obj comment'"],
      dbExisting,
    ),
    item("COMMENT ON EXTENSION", comment, ["COMMENT ON EXTENSION fuzzystrmatch IS 'obj comment'"], {
      rejects: [
        "COMMENT ON EXTENSION IS 'obj comment'",
        "COMMENT ON EXTENSION fuzzystrmatch, fuzzystrmatch IS 'obj comment'",
        "COMMENT ON EXTENSION fuzzystrmatch IS",
        "COMMENT ON EXTENSION fuzzystrmatch.x IS 'obj comment'",
      ],
      setup: extSetup,
    }),
    item("COMMENT ON INDEX", comment, ["COMMENT ON INDEX obj_idx IS 'obj comment'"], {
      setup: join("CREATE TABLE obj_tab (a int)", "CREATE INDEX obj_idx ON obj_tab (a)"),
    }),
    item("COMMENT ON LARGE OBJECT", comment, ["COMMENT ON LARGE OBJECT 424242 IS 'obj comment'"], {
      setup: lo,
    }),
    item(
      "COMMENT ON POLICY policy_name ON table_name",
      comment,
      ["COMMENT ON POLICY obj_pol ON obj_tab IS 'obj comment'"],
      {
        rejects: [
          "COMMENT ON POLICY obj_pol IS 'obj comment'",
          "COMMENT ON POLICY obj_pol ON IS 'obj comment'",
        ],
        setup: join("CREATE TABLE obj_tab (a int)", "CREATE POLICY obj_pol ON obj_tab"),
      },
    ),
    item("COMMENT ON PUBLICATION", comment, ["COMMENT ON PUBLICATION obj_pub IS 'obj comment'"], {
      setup: "CREATE PUBLICATION obj_pub",
    }),
    item(
      "COMMENT ON ROLE",
      comment,
      ["COMMENT ON ROLE cov_obj_role IS 'obj comment'"],
      commentRole,
    ),
    item(
      "COMMENT ON RULE rule_name ON table_name",
      comment,
      ["COMMENT ON RULE obj_rule ON obj_tab IS 'obj comment'"],
      {
        rejects: [
          "COMMENT ON RULE obj_rule IS 'obj comment'",
          "COMMENT ON RULE obj_rule ON IS 'obj comment'",
        ],
        setup: ruleExisting,
      },
    ),
    item("COMMENT ON STATISTICS", comment, ["COMMENT ON STATISTICS obj_stat IS 'obj comment'"], {
      rejects: [
        "COMMENT ON STATISTICS IS 'obj comment'",
        "COMMENT ON STATISTICS obj_stat, obj_stat IS 'obj comment'",
      ],
      setup: statsExisting,
    }),
    item("COMMENT ON SUBSCRIPTION", comment, ["COMMENT ON SUBSCRIPTION obj_sub IS 'obj comment'"], {
      oneDocument: true,
      setup: subExisting,
    }),
    item(
      "COMMENT ON TABLESPACE",
      comment,
      ["COMMENT ON TABLESPACE cov_obj_ts IS 'obj comment'"],
      tsExisting,
    ),
    item(
      "COMMENT ON TRIGGER trigger_name ON table_name",
      comment,
      ["COMMENT ON TRIGGER obj_trig ON obj_tab IS 'obj comment'"],
      {
        rejects: [
          "COMMENT ON TRIGGER obj_trig IS 'obj comment'",
          "COMMENT ON TRIGGER obj_trig ON IS 'obj comment'",
          "COMMENT ON TRIGGER ON obj_tab IS 'obj comment'",
        ],
        setup: trgExisting,
      },
    ),
    item(
      "COMMENT ON … IS NULL",
      comment,
      ["COMMENT ON TABLE obj_tab IS NULL", "COMMENT ON SCHEMA public IS NULL"],
      {
        rejects: [
          "COMMENT ON TABLE obj_tab",
          "COMMENT ON TABLE obj_tab IS",
          "COMMENT ON TABLE obj_tab 'obj comment'",
          "COMMENT ON TABLE obj_tab IS obj_comment",
          "COMMENT ON TABLE obj_tab IS 1",
          "COMMENT ON TABLE obj_tab IS NULL 'obj comment'",
          "COMMENT ON TABLE obj_tab IS 'obj' || 'comment'",
          "COMMENT ON TABLE obj_tab, obj_tab IS 'obj comment'",
          "COMMENT ON TABLE IS 'obj comment'",
          "COMMENT ON obj_tab IS 'obj comment'",
          "COMMENT ON SELECT obj_tab IS 'obj comment'",
          "COMMENT TABLE obj_tab IS 'obj comment'",
          "COMMENT ON IS 'obj comment'",
          "COMMENT ON TABLE obj_tab IS 'obj comment' CASCADE",
        ],
        setup: join("CREATE TABLE obj_tab (a int)", "COMMENT ON TABLE obj_tab IS 'obj comment'"),
      },
    ),
  ],
  title: "COMMENT ON",
};

// ---------------------------------------------------------------------------------------------
// SECURITY LABEL: the engine refuses every label without a provider module (none ships with it).

const label = doc("security-label");
const noProvider =
  "needs a security label provider module (such as sepgsql), which the engine does not ship";
const labelKinds: readonly [string, string][] = [
  ["TABLE", "obj_tab"],
  ["COLUMN", "obj_tab.a"],
  ["AGGREGATE", "obj_ag(int)"],
  ["DATABASE", "cov_obj_db"],
  ["DOMAIN", "obj_dom"],
  ["EVENT TRIGGER", "obj_evt_trg"],
  ["FOREIGN TABLE", "obj_ft"],
  ["FUNCTION", "obj_fn(int)"],
  ["LARGE OBJECT", "424242"],
  ["MATERIALIZED VIEW", "obj_mv"],
  ["LANGUAGE", "plpgsql"],
  ["PROCEDURAL LANGUAGE", "plpgsql"],
  ["PROCEDURE", "obj_pr(int)"],
  ["PUBLICATION", "obj_pub"],
  ["ROLE", "cov_obj_role"],
  ["ROUTINE", "obj_fn(int)"],
  ["SCHEMA", "obj_s"],
  ["SEQUENCE", "obj_seq"],
  ["SUBSCRIPTION", "obj_sub"],
  ["TABLESPACE", "cov_obj_ts"],
  ["TYPE", "obj_typ"],
  ["VIEW", "obj_view"],
];

/** What each label item creates: the setups of the same objects of `COMMENT ON` and `ALTER EXTENSION`. */
const labelSetup = (
  kind: string,
): { readonly cleanup?: string; readonly oneDocument?: true; readonly setup?: string } => {
  switch (kind) {
    case "COLUMN":
      return { setup: "CREATE TABLE obj_tab (a int)" };
    case "DATABASE":
      return dbExisting;
    case "LANGUAGE":
    case "PROCEDURAL LANGUAGE":
      return {};
    case "LARGE OBJECT":
      return { setup: lo };
    case "PUBLICATION":
      return { setup: "CREATE PUBLICATION obj_pub" };
    case "ROLE":
      return commentRole;
    case "SUBSCRIPTION":
      return { oneDocument: true, setup: subExisting };
    case "TABLESPACE":
      return tsExisting;
    default:
      return { setup: memberKinds.find((member) => member.kind === kind)!.setup };
  }
};

const securityLabels: Section = {
  items: [
    ...labelKinds.map(([kind, target]) =>
      item(
        `SECURITY LABEL ON ${kind}`,
        label,
        [`SECURITY LABEL ON ${kind} ${target} IS 'obj_label'`],
        {
          skipNative: noProvider,
          ...labelSetup(kind),
        },
      ),
    ),
    item(
      "SECURITY LABEL ON AGGREGATE … ( aggregate_signature )",
      label,
      [
        "SECURITY LABEL ON AGGREGATE obj_ag_star(*) IS 'obj_label'",
        "SECURITY LABEL ON AGGREGATE obj_ag_os(float8 ORDER BY anyelement) IS 'obj_label'",
      ],
      { setup: aggSetup, skipNative: noProvider },
    ),
    item(
      "SECURITY LABEL FOR provider",
      label,
      [
        "SECURITY LABEL FOR selinux ON TABLE obj_tab IS 'obj_label'",
        "SECURITY LABEL FOR 'selinux' ON SCHEMA obj_s IS 'obj_label'",
      ],
      {
        rejects: [
          "SECURITY LABEL FOR ON TABLE obj_tab IS 'obj_label'",
          "SECURITY LABEL FOR selinux, other ON TABLE obj_tab IS 'obj_label'",
          "SECURITY LABEL FOR selinux TABLE obj_tab IS 'obj_label'",
          "SECURITY LABEL FOR select ON TABLE obj_tab IS 'obj_label'",
          "SECURITY LABEL ON FOR selinux TABLE obj_tab IS 'obj_label'",
          "SECURITY LABEL FOR selinux ON SCHEMA obj_s.x IS 'obj_label'",
          "SECURITY LABEL FOR selinux ON SCHEMA select IS 'obj_label'",
        ],
        setup: join("CREATE TABLE obj_tab (a int)", "CREATE SCHEMA obj_s"),
        skipNative: noProvider,
      },
    ),
    item("SECURITY LABEL … IS NULL", label, ["SECURITY LABEL ON TABLE obj_tab IS NULL"], {
      rejects: [
        "SECURITY LABEL ON TABLE obj_tab",
        "SECURITY LABEL ON TABLE obj_tab 'obj_label'",
        "SECURITY LABEL ON TABLE obj_tab IS obj_label",
        "SECURITY LABEL ON TABLE obj_tab IS",
        "SECURITY LABEL ON TABLE obj_tab IS 'obj_label' 'other'",
        "SECURITY LABEL ON TABLE obj_tab IS NULL NULL",
        "SECURITY LABEL ON TABLE obj_tab IS 1",
        "SECURITY LABEL TABLE obj_tab IS 'obj_label'",
        "SECURITY LABEL ON IS 'obj_label'",
        "SECURITY LABEL ON TABLE IS 'obj_label'",
        "SECURITY LABEL ON TABLE obj_tab, obj_tab2 IS 'obj_label'",
        "SECURITY LABEL ON TABLE select IS 'obj_label'",
        "SECURITY LABEL ON OPERATOR obj_op IS 'obj_label'",
        "SECURITY LABEL ON CAST (int AS text) IS 'obj_label'",
        "SECURITY LABEL IS 'obj_label'",
        "SECURITY LABEL",
      ],
      setup: "CREATE TABLE obj_tab (a int)",
      skipNative: noProvider,
    }),
  ],
  title: "SECURITY LABEL",
};

// ---------------------------------------------------------------------------------------------
// REASSIGN OWNED, DROP OWNED, ALTER SYSTEM, ALTER LARGE OBJECT

const ownedRoles = roles("cov_obj_a", "cov_obj_b");
// Owned objects of the bootstrap superuser cannot move: the probes run as cov_obj_a, a member of cov_obj_b.
const asOwnedRole = {
  cleanup: ownedRoles.cleanup,
  setup: join(
    ownedRoles.setup,
    "GRANT cov_obj_b TO cov_obj_a",
    "GRANT CREATE ON SCHEMA public TO cov_obj_a, cov_obj_b",
    "SET SESSION AUTHORIZATION cov_obj_a",
    "CREATE TABLE obj_owned_a (a int)",
    "SET ROLE cov_obj_b",
    "CREATE TABLE obj_owned_b (a int)",
    "RESET ROLE",
  ),
};
const altSys = doc("altersystem");

const ownership: Section = {
  items: [
    item(
      "REASSIGN OWNED BY { old_role | CURRENT_ROLE | CURRENT_USER | SESSION_USER } [, ...] TO { new_role | … }",
      doc("reassign-owned"),
      [
        "REASSIGN OWNED BY cov_obj_b TO cov_obj_a",
        "REASSIGN OWNED BY cov_obj_a, cov_obj_b TO cov_obj_b",
        "REASSIGN OWNED BY CURRENT_ROLE TO cov_obj_b",
        "REASSIGN OWNED BY CURRENT_USER TO cov_obj_b",
        "REASSIGN OWNED BY SESSION_USER TO cov_obj_b",
        "REASSIGN OWNED BY cov_obj_b TO CURRENT_ROLE",
        "REASSIGN OWNED BY cov_obj_b TO CURRENT_USER",
        "REASSIGN OWNED BY cov_obj_b TO SESSION_USER",
      ],
      {
        ...asOwnedRole,
        rejects: [
          "REASSIGN OWNED cov_obj_b TO cov_obj_a",
          "REASSIGN OWNED BY cov_obj_b",
          "REASSIGN OWNED BY cov_obj_b TO cov_obj_a, cov_obj_b",
          "REASSIGN OWNED BY cov_obj_b TO cov_obj_a CASCADE",
        ],
      },
    ),
    item(
      "DROP OWNED BY { name | CURRENT_ROLE | CURRENT_USER | SESSION_USER } [, ...] [ CASCADE | RESTRICT ]",
      doc("drop-owned"),
      [
        "DROP OWNED BY cov_obj_b",
        "DROP OWNED BY cov_obj_a, cov_obj_b",
        "DROP OWNED BY CURRENT_ROLE",
        "DROP OWNED BY CURRENT_USER",
        "DROP OWNED BY SESSION_USER",
        "DROP OWNED BY cov_obj_b CASCADE",
        "DROP OWNED BY cov_obj_b RESTRICT",
      ],
      {
        ...asOwnedRole,
        rejects: [
          "DROP OWNED cov_obj_b",
          "DROP OWNED BY",
          "DROP OWNED IF EXISTS BY cov_obj_b",
          "DROP OWNED BY cov_obj_b CASCADE RESTRICT",
        ],
      },
    ),
    item(
      "ALTER SYSTEM SET configuration_parameter { TO | = } { value [, ...] | DEFAULT }",
      altSys,
      [
        "ALTER SYSTEM SET work_mem TO '4MB'",
        "ALTER SYSTEM SET work_mem = '4MB'",
        "ALTER SYSTEM SET work_mem TO DEFAULT",
        "ALTER SYSTEM SET work_mem = DEFAULT",
      ],
      {
        cleanup: "ALTER SYSTEM RESET work_mem",
        rejects: [
          "ALTER SYSTEM SET work_mem",
          "ALTER SYSTEM SET work_mem '4MB'",
          "ALTER SYSTEM SET work_mem FROM CURRENT",
          "ALTER SYSTEM SET LOCAL work_mem = '4MB'",
          "ALTER SYSTEM SET TIME ZONE 'UTC'",
        ],
      },
    ),
    item(
      "ALTER SYSTEM SET configuration_parameter = value [, ...] (list)",
      altSys,
      [
        "ALTER SYSTEM SET search_path = obj_a, obj_b",
        "ALTER SYSTEM SET search_path TO 'obj_a', public",
      ],
      { cleanup: "ALTER SYSTEM RESET search_path" },
    ),
    item(
      "ALTER SYSTEM RESET { configuration_parameter | ALL }",
      altSys,
      ["ALTER SYSTEM RESET work_mem", "ALTER SYSTEM RESET ALL"],
      { rejects: ["ALTER SYSTEM RESET", "ALTER SYSTEM RESET work_mem, search_path"] },
    ),
    item(
      "ALTER LARGE OBJECT large_object_oid OWNER TO { new_owner | CURRENT_ROLE | CURRENT_USER | SESSION_USER }",
      doc("alterlargeobject"),
      [
        "ALTER LARGE OBJECT 424242 OWNER TO cov_obj_owner",
        "ALTER LARGE OBJECT 424242 OWNER TO CURRENT_ROLE",
        "ALTER LARGE OBJECT 424242 OWNER TO CURRENT_USER",
        "ALTER LARGE OBJECT 424242 OWNER TO SESSION_USER",
      ],
      {
        cleanup: owner.cleanup,
        rejects: [
          "ALTER LARGE OBJECT 424242",
          "ALTER LARGE OBJECT obj_lo OWNER TO cov_obj_owner",
          "ALTER LARGE OBJECT 424242 RENAME TO 424243",
        ],
        setup: join(lo, owner.setup),
      },
    ),
  ],
  title: "OWNED, ALTER SYSTEM, LARGE OBJECT",
};

export const objectSections: Section[] = [
  createFunction,
  createProcedure,
  alterFunction,
  alterProcedure,
  alterRoutine,
  createAggregate,
  alterAggregate,
  operators,
  operatorClasses,
  casts,
  collations,
  conversions,
  languages,
  transformsSection,
  accessMethods,
  textSearch,
  triggers,
  eventTriggers,
  rules,
  policies,
  extensions,
  foreignDataWrappers,
  foreignTables,
  importForeignSchema,
  publications,
  subscriptions,
  statistics,
  rolesSection,
  databases,
  tablespaces,
  grants,
  revokes,
  defaultPrivileges,
  comments,
  securityLabels,
  ownership,
];
