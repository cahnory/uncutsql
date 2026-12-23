// ADR 0074 Decisions 8.1 and 9.1 against PostgreSQL 18.7: CREATE, ALTER and DROP DATABASE and
// ALTER SYSTEM. Each refusal carries PostgreSQL's SQLSTATE and message, and the cluster state of
// replay matches `pg_database`, `pg_db_role_setting` and `pg_file_settings`. These statements run
// outside a transaction block and reach the whole cluster: statements are sent one at a time, on
// the embedded cluster only, and every check drops or resets what it wrote. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";
import pg from "pg";

import { dialect } from "../../src/index.ts";
import { builtinSettings, encodingNameTable } from "../../src/model/builtin-catalog.ts";
import { clusterChecks } from "./cluster-check.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const replay = (statements: readonly string[]) =>
  Effect.flatMap(dialect.parse(statements.join("; ")), (ast) =>
    dialect.toDatabaseSchema(ast, "after"),
  );

/** The code and message of replay's one diagnostic, `undefined` when it accepts. */
const diagnosed = async (statements: readonly string[]) => {
  const result = await Effect.runPromise(Effect.result(replay(statements)));
  if (Result.isSuccess(result)) {
    return undefined;
  }
  const { diagnostics } = result.failure as unknown as {
    diagnostics: readonly { code: string; message: string }[];
  };
  assert.equal(diagnostics.length, 1, `${statements.at(-1)}: ${JSON.stringify(diagnostics)}`);
  return diagnostics[0]!;
};

const serverError = async (client: Client, sql: string): Promise<pg.DatabaseError | undefined> => {
  const error = await client.query(sql).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  if (error !== undefined) {
    assert.ok(error instanceof pg.DatabaseError, sql);
  }
  return error as pg.DatabaseError | undefined;
};

type Refusal = readonly [
  setup: readonly string[],
  sql: string,
  code: string,
  sqlstate: string,
  message: string,
];

const create = (name: string, options = "") =>
  `CREATE DATABASE ${name} TEMPLATE template0 ${options}`.trim();
const x = create("pgd_x");
const missing = (name = "pgd_no") => `database "${name}" does not exist`;
const duplicate = (name: string) => `database "${name}" already exists`;
const noRole = (name: string) => `role "${name}" does not exist`;
const noTablespace = 'tablespace "pgd_no" does not exist';
const global = "pg_global cannot be used as default tablespace";
const conflicting = "conflicting or redundant options";
const reserved = "OIDs less than 16384 are reserved for system objects";
const badEncoding = (written: string, what = "name") =>
  `${written} is not a valid encoding ${what}`;
const builtinLocale = "BUILTIN_LOCALE cannot be specified unless locale provider is builtin";
const icuLocale = "ICU locale cannot be specified unless locale provider is ICU";
const icuRules = "ICU rules cannot be specified unless locale provider is ICU";

/** The options of `CREATE DATABASE pgd_x` PostgreSQL refuses. */
const createRefusals: readonly Refusal[] = (
  [
    ["CONNECTION LIMIT 1 CONNECTION LIMIT DEFAULT", "42601", conflicting],
    ["TABLESPACE DEFAULT TABLESPACE DEFAULT", "42601", conflicting],
    ["ENCODING foo ENCODING foo", "42601", conflicting],
    ["STRATEGY x STRATEGY x", "42601", conflicting],
    ["ENCODING foo OID 1", "22023", reserved],
    ["OID 16400 OID 1", "22023", reserved],
    ["OID DEFAULT", "42601", "oid requires a numeric value"],
    ["OID '16400'", "42601", "oid requires a numeric value"],
    ["OID 1.5", "22P02", 'invalid input syntax for type oid: "1.5"'],
    ["OID 4294967296", "22003", 'value "4294967296" is out of range for type oid'],
    ["ENCODING foo LOCALE_PROVIDER bar", "42704", badEncoding("foo")],
    ["ENCODING 'big5'", "42704", badEncoding("big5")],
    ["ENCODING 36", "42704", badEncoding("36", "code")],
    ["ENCODING -1", "42704", badEncoding("-1", "code")],
    ["ENCODING 6.0", "42704", badEncoding("6.0")],
    ["ENCODING ''", "42704", badEncoding("")],
    ["ENCODING '6'", "42704", badEncoding("6")],
    ["LOCALE_PROVIDER bar IS_TEMPLATE maybe", "42P17", "unrecognized locale provider: bar"],
    ["LOCALE_PROVIDER 1", "42P17", "unrecognized locale provider: 1"],
    ["IS_TEMPLATE maybe ALLOW_CONNECTIONS 2", "42601", "is_template requires a Boolean value"],
    ["IS_TEMPLATE 1.0", "42601", "is_template requires a Boolean value"],
    [
      "ALLOW_CONNECTIONS 2 CONNECTION LIMIT -2",
      "42601",
      "allow_connections requires a Boolean value",
    ],
    ["CONNECTION LIMIT -2 OWNER pgd_nobody", "22023", "invalid connection limit: -2"],
    ["CONNECTION LIMIT 1.5", "42601", "connection_limit requires an integer value"],
    ["CONNECTION LIMIT 3000000000", "42601", "connection_limit requires an integer value"],
    ["OWNER pgd_nobody TEMPLATE pgd_no", "42704", noRole("pgd_nobody")],
    ["OWNER public", "42704", noRole("public")],
    ["OWNER none", "42704", noRole("none")],
    ['OWNER "CURRENT_USER"', "42704", noRole("CURRENT_USER")],
    ["TEMPLATE pgd_no STRATEGY x", "3D000", 'template database "pgd_no" does not exist'],
    ["STRATEGY x BUILTIN_LOCALE 'C'", "22023", 'invalid create database strategy "x"'],
    ["LOCALE_PROVIDER libc ICU_LOCALE 'en' BUILTIN_LOCALE 'C'", "42P17", builtinLocale],
    ["LOCALE_PROVIDER libc ICU_RULES '' ICU_LOCALE 'en'", "42P17", icuLocale],
    ["LOCALE_PROVIDER libc ICU_RULES ''", "42P17", icuRules],
    ["LOCALE_PROVIDER icu BUILTIN_LOCALE 'C'", "42P17", builtinLocale],
    ["TABLESPACE pgd_no", "42704", noTablespace],
    ["TABLESPACE pg_global", "22023", global],
  ] as const
).map(([options, sqlstate, message]): Refusal => [
  [],
  `CREATE DATABASE pgd_x ${options}`,
  sqlstate === "42704" && message.startsWith("role")
    ? "UndeclaredRole"
    : sqlstate === "42704" && message.startsWith("tablespace")
      ? "UndeclaredTablespace"
      : sqlstate === "3D000"
        ? "UndeclaredDatabase"
        : "IncompatibleChange",
  sqlstate,
  message,
]);

const refusals: readonly Refusal[] = [
  ...createRefusals,
  [[], "CREATE DATABASE postgres TABLESPACE pg_global", "IncompatibleChange", "22023", global],
  [[], "CREATE DATABASE postgres", "DuplicateDatabase", "42P04", duplicate("postgres")],
  [[x], x, "DuplicateDatabase", "42P04", duplicate("pgd_x")],
  [
    [create("pgd_x", "OID 20000")],
    "CREATE DATABASE pgd_y OID 20000",
    "IncompatibleChange",
    "22023",
    'database OID 20000 is already in use by database "pgd_x"',
  ],
  [
    [],
    "ALTER DATABASE pgd_no CONNECTION LIMIT -2",
    "IncompatibleChange",
    "22023",
    "invalid connection limit: -2",
  ],
  [
    [],
    "ALTER DATABASE pgd_no IS_TEMPLATE maybe CONNECTION LIMIT -2",
    "IncompatibleChange",
    "42601",
    "is_template requires a Boolean value",
  ],
  [
    [],
    "ALTER DATABASE pgd_no IS_TEMPLATE true IS_TEMPLATE DEFAULT",
    "IncompatibleChange",
    "42601",
    conflicting,
  ],
  ...["", "RENAME TO postgres", "OWNER TO CURRENT_USER", "REFRESH COLLATION VERSION"].map(
    (clause): Refusal => [
      [],
      `ALTER DATABASE pgd_no ${clause}`,
      "UndeclaredDatabase",
      "3D000",
      missing(),
    ],
  ),
  ...["SET TABLESPACE pgd_no", "SET work_mem = 1, 2"].map((clause): Refusal => [
    [],
    `ALTER DATABASE pgd_no ${clause}`,
    "UndeclaredDatabase",
    "3D000",
    missing(),
  ]),
  [
    [],
    "ALTER DATABASE pgd_no OWNER TO pgd_nobody",
    "UndeclaredRole",
    "42704",
    noRole("pgd_nobody"),
  ],
  ...["pgd_x", "postgres"].map((name): Refusal => [
    [x],
    `ALTER DATABASE pgd_x RENAME TO ${name}`,
    "DuplicateDatabase",
    "42P04",
    duplicate(name),
  ]),
  [
    [x],
    "ALTER DATABASE pgd_x SET TABLESPACE pgd_no",
    "UndeclaredTablespace",
    "42704",
    noTablespace,
  ],
  [[x], "ALTER DATABASE pgd_x SET TABLESPACE pg_global", "IncompatibleChange", "22023", global],
  ...(
    [
      [
        "SET work_mem = 1, 2",
        "IncompatibleChange",
        "22023",
        "SET work_mem takes only one argument",
      ],
      [
        "SET nosuch = 1",
        "UndeclaredParameter",
        "42704",
        'unrecognized configuration parameter "nosuch"',
      ],
      [
        "SET block_size = 1",
        "IncompatibleChange",
        "55P02",
        'parameter "block_size" cannot be changed',
      ],
      [
        "SET transaction_deferrable = 1",
        "IncompatibleChange",
        "25001",
        "SET TRANSACTION [NOT] DEFERRABLE must be called before any query",
      ],
    ] as const
  ).map(([clause, code, sqlstate, message]): Refusal => [
    [x],
    `ALTER DATABASE pgd_x ${clause}`,
    code,
    sqlstate,
    message,
  ]),
  [
    [x, "ALTER DATABASE pgd_x SET work_mem = '1MB'"],
    "ALTER DATABASE pgd_x RESET block_size",
    "IncompatibleChange",
    "55P02",
    'parameter "block_size" cannot be changed',
  ],
  [
    [],
    "ALTER ROLE ALL IN DATABASE pgd_no SET work_mem = 1, 2",
    "UndeclaredDatabase",
    "3D000",
    missing(),
  ],
  [[], "DROP DATABASE pgd_no", "UndeclaredDatabase", "3D000", missing()],
  [[], "DROP DATABASE template1", "IncompatibleChange", "42809", "cannot drop a template database"],
  [
    [create("pgd_x", "IS_TEMPLATE true")],
    "DROP DATABASE pgd_x",
    "IncompatibleChange",
    "42809",
    "cannot drop a template database",
  ],
  [
    [x, "DROP DATABASE pgd_x"],
    "DROP DATABASE pgd_x",
    "UndeclaredDatabase",
    "3D000",
    missing("pgd_x"),
  ],
  [
    ["CREATE ROLE pgd_o", create("pgd_x", "OWNER pgd_o")],
    "DROP ROLE pgd_o",
    "DependentObject",
    "2BP01",
    'role "pgd_o" cannot be dropped because some objects depend on it',
  ],
  [
    ["CREATE TABLESPACE pgd_t LOCATION ''", create("pgd_x", "TABLESPACE pgd_t")],
    "DROP TABLESPACE pgd_t",
    "IncompatibleChange",
    "55000",
    'tablespace "pgd_t" is not empty',
  ],
];

const names = ["pgd_x", "pgd_y", "pgd_a", "pgd_b", "pgd_c", "pgd_d"];

/** Drops what a check may have created, whatever it left of it. */
const cleanup = async (client: Client): Promise<void> => {
  const { rows } = await client.query(
    "SELECT datname::text AS name FROM pg_database WHERE datname = ANY($1)",
    [names],
  );
  for (const { name } of rows as readonly { readonly name: string }[]) {
    await client.query(`ALTER DATABASE ${name} IS_TEMPLATE false`);
    await client.query(`DROP DATABASE ${name} WITH (FORCE)`);
  }
  for (const statement of [
    "DROP TABLESPACE IF EXISTS pgd_t",
    "DROP TABLESPACE IF EXISTS pgd_u",
    "DROP ROLE IF EXISTS pgd_o",
    "DROP ROLE IF EXISTS pgd_p",
    "ALTER SYSTEM RESET ALL",
  ]) {
    await client.query(statement);
  }
};

/** Accepted forms, compared with `pg_database` and `pg_db_role_setting`. */
const script = [
  "CREATE ROLE pgd_o",
  "CREATE TABLESPACE pgd_t LOCATION ''",
  create(
    "pgd_a",
    `OWNER pgd_o ENCODING 'utf8' STRATEGY file_copy LOCALE_PROVIDER libc LOCALE 'C'
      TABLESPACE pgd_t IS_TEMPLATE true ALLOW_CONNECTIONS false CONNECTION LIMIT 5 OID 30000`,
  ),
  "CREATE DATABASE pgd_b TEMPLATE pgd_a",
  "ALTER DATABASE pgd_b OWNER TO pgd_o",
  "ALTER DATABASE pgd_b CONNECTION LIMIT 3 ALLOW_CONNECTIONS false",
  "ALTER DATABASE pgd_b ALLOW_CONNECTIONS DEFAULT",
  "ALTER DATABASE pgd_b SET statement_timeout = 100",
  "ALTER ROLE ALL IN DATABASE pgd_b SET work_mem = '1MB'",
  "ALTER ROLE pgd_o IN DATABASE pgd_b SET work_mem = '2MB'",
  "ALTER DATABASE pgd_b RENAME TO pgd_c",
  "ALTER DATABASE pgd_c REFRESH COLLATION VERSION",
  "ALTER TABLESPACE pgd_t RENAME TO pgd_u",
  "ALTER ROLE pgd_o RENAME TO pgd_p",
  create("pgd_d"),
  "ALTER ROLE ALL IN DATABASE pgd_d SET work_mem = '1MB'",
  "ALTER DATABASE pgd_d SET TABLESPACE pgd_u",
  "ALTER DATABASE pgd_d SET TABLESPACE pg_default",
  "DROP DATABASE pgd_d",
  "DROP DATABASE IF EXISTS pgd_d WITH (FORCE)",
  "ALTER DATABASE postgres CONNECTION LIMIT -1",
  "ALTER DATABASE template1 IS_TEMPLATE true",
];

const databases = `SELECT d.datname AS name, d.datallowconn AS "allowConnections",
    d.datconnlimit AS "connectionLimit", d.datistemplate AS "isTemplate",
    CASE WHEN d.datdba = current_user::regrole THEN NULL ELSE pg_get_userbyid(d.datdba) END AS owner,
    nullif(t.spcname, 'pg_default') AS tablespace
  FROM pg_database d JOIN pg_tablespace t ON t.oid = d.dattablespace
  WHERE d.datname LIKE 'pgd\\_%' ORDER BY d.datname`;
const settings = `SELECT d.datname AS database, r.rolname AS role, s.setconfig AS settings
  FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
  LEFT JOIN pg_roles r ON r.oid = s.setrole`;

interface Setting {
  readonly database?: string;
  readonly name: string;
  readonly value: string;
}

/** The settings of the model as the rows of `pg_db_role_setting` hold them, sorted. */
const settingRows = (model: Effect.Success<ReturnType<typeof replay>>): string[] => {
  const of = (definition: unknown) =>
    ((definition as { "postgresql:settings"?: readonly Setting[] })["postgresql:settings"] ??
      []) as readonly Setting[];
  return [
    ...(model.environment?.databases ?? []).flatMap(({ definition, name }) =>
      of(definition).map((item) => `${name} - ${item.name}=${item.value}`),
    ),
    ...(model.environment?.roles ?? []).flatMap(({ definition, name }) =>
      of(definition).map((item) => `${item.database} ${name} ${item.name}=${item.value}`),
    ),
  ].toSorted();
};

const parameterScript = [
  "ALTER SYSTEM SET Work_Mem = '1MB'",
  "ALTER SYSTEM SET work_mem = '2MB'",
  "ALTER SYSTEM SET search_path = a, 'B c'",
  "ALTER SYSTEM SET pgd.setting = 'x'",
  "ALTER SYSTEM SET statement_timeout = 5",
  "ALTER SYSTEM SET statement_timeout TO DEFAULT",
  "ALTER SYSTEM SET lock_timeout = 5",
  "ALTER SYSTEM RESET lock_timeout",
];

export const databaseTests = (native: Native, server: NativeServer): void => {
  const check = clusterChecks(native, server, "changes the cluster");

  const cleaned = async (client: Client, body: () => Promise<void>): Promise<void> => {
    try {
      await body();
    } finally {
      await cleanup(client);
    }
  };

  check("databases: each refusal is PostgreSQL's", async (client) => {
    for (const [setup, sql, code, sqlstate, message] of refusals) {
      await cleaned(client, async () => {
        for (const statement of setup) {
          await client.query(statement);
        }
        const error = await serverError(client, sql);
        assert.equal(error?.code, sqlstate, `${sql}: ${error?.message}`);
        assert.equal(error?.message, message, sql);
        const found = await diagnosed([...setup, sql]);
        assert.equal(found?.code, code, sql);
        assert.ok(found.message.includes(message), found.message);
      });
    }
  });

  check("databases: the cluster state matches pg_database and pg_db_role_setting", (client) =>
    cleaned(client, async () => {
      for (const statement of script) {
        await client.query(statement);
      }
      const model = await Effect.runPromise(replay(script));
      assert.deepEqual(
        (model.environment?.databases ?? []).map(({ definition, name }) => ({
          allowConnections: definition["postgresql:allowConnections"],
          connectionLimit: definition["postgresql:connectionLimit"],
          isTemplate: definition["postgresql:isTemplate"],
          name,
          owner: definition["postgresql:owner"] ?? null,
          tablespace: definition["postgresql:tablespace"] ?? null,
        })),
        (await client.query(databases)).rows,
      );
      const rows = (await client.query(settings)).rows as readonly {
        readonly database: string;
        readonly role: string | null;
        readonly settings: readonly string[];
      }[];
      assert.deepEqual(
        settingRows(model),
        rows
          .flatMap((row) =>
            row.settings.map((item) => `${row.database} ${row.role ?? "-"} ${item}`),
          )
          .toSorted(),
      );
    }),
  );

  check("databases: every encoding replay refuses, PostgreSQL refuses", async (client) => {
    const written = [
      ...Array.from({ length: 48 }, (_, code) => String(code - 2)),
      ...[...encodingNameTable.keys()].map((name) => `'${name}'`),
    ];
    for (const encoding of written) {
      // An existing name: an encoding PostgreSQL takes then fails on the name, creating nothing.
      const sql = `CREATE DATABASE postgres TEMPLATE template0 ENCODING ${encoding}`;
      const error = await serverError(client, sql);
      const found = await diagnosed([sql]);
      assert.equal(
        found?.code === "IncompatibleChange",
        error?.code === "42704",
        `${sql}: ${error?.message}; ${found?.message}`,
      );
      if (error?.code === "42704") {
        assert.ok(found!.message.endsWith(error.message), found!.message);
      }
    }
  });

  check("ALTER SYSTEM: PostgreSQL refuses the parameters replay refuses", async (client) => {
    const parameters = [
      ...builtinSettings(),
      "is_superuser",
      "role",
      "seed",
      "session_authorization",
      "ssl_renegotiation_limit",
      "sort_mem",
      "pgd.custom",
      "pgd_unknown",
    ];
    await cleaned(client, async () => {
      for (const name of parameters) {
        const sql = `ALTER SYSTEM RESET ${name}`;
        const error = await serverError(client, sql);
        const found = await diagnosed([sql]);
        assert.equal(found === undefined, error === undefined, `${sql}: ${error?.message}`);
        if (error !== undefined) {
          assert.equal(found!.message, `ALTER SYSTEM: ${error.message}`, sql);
          assert.equal(
            found!.code,
            error.code === "42704" ? "UndeclaredParameter" : "IncompatibleChange",
            sql,
          );
        }
      }
    });
  });

  check("ALTER SYSTEM: the values match postgresql.auto.conf", (client) =>
    cleaned(client, async () => {
      for (const statement of parameterScript) {
        await client.query(statement);
      }
      const model = await Effect.runPromise(replay(parameterScript));
      const stored = await client.query(
        `SELECT name, setting FROM pg_file_settings
           WHERE sourcefile LIKE '%postgresql.auto.conf' ORDER BY name`,
      );
      assert.deepEqual(
        (model.environment?.parameters ?? []).map(({ definition, name }) => ({
          name,
          setting: definition["postgresql:value"],
        })),
        stored.rows,
      );
    }),
  );
};
