// Triggers that PostgreSQL and the model both reject (ADR 0027 Decisions 2 and 3). The model
// tests assert the diagnostic and native.test.ts that PostgreSQL refuses the same document.

export const triggerSetup = `CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE FUNCTION plain() RETURNS integer LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION defaulted(a integer DEFAULT 1) RETURNS integer LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION many() RETURNS SETOF boolean LANGUAGE sql AS 'SELECT true';
CREATE TABLE t (a integer, b integer, g integer GENERATED ALWAYS AS (a + 1) STORED, CONSTRAINT k CHECK (a > 0));
CREATE VIEW v AS SELECT a, b FROM t;
CREATE MATERIALIZED VIEW m AS SELECT a FROM t;
`;

export interface RejectedTrigger {
  readonly code: string;
  /** A part of the model's message. */
  readonly message: string;
  /** PostgreSQL creates the trigger and only fails when it fires: the model alone refuses it. */
  readonly postgresAccepts?: true;
  /** The statements after `triggerSetup`. */
  readonly sql: string;
}

const row = (timing: string, events: string, when: string, relation = "t") =>
  `CREATE TRIGGER x ${timing} ${events} ON ${relation} FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION f();`;

const plainTrigger = (head: string, call = "f()") =>
  `CREATE TRIGGER x ${head} EXECUTE FUNCTION ${call};`;

const rule = (sql: string, message: string): RejectedTrigger => ({
  code: "InvalidTrigger",
  message,
  sql,
});

export const rejectedTriggers: readonly RejectedTrigger[] = [
  rule(
    plainTrigger("BEFORE TRUNCATE ON t FOR EACH ROW"),
    "TRUNCATE triggers cannot be FOR EACH ROW",
  ),
  rule(plainTrigger("INSTEAD OF INSERT ON t FOR EACH ROW"), "tables cannot have INSTEAD OF"),
  rule(plainTrigger("INSTEAD OF INSERT ON v"), "INSTEAD OF triggers must be FOR EACH ROW"),
  rule(plainTrigger("INSTEAD OF UPDATE OF a ON v FOR EACH ROW"), "cannot have column lists"),
  rule(row("INSTEAD OF", "UPDATE", "new.a > 0", "v"), "cannot have WHEN conditions"),
  rule(plainTrigger("BEFORE INSERT ON v FOR EACH ROW"), "row-level BEFORE or AFTER"),
  rule(plainTrigger("AFTER INSERT ON v FOR EACH ROW"), "row-level BEFORE or AFTER"),
  rule(plainTrigger("BEFORE TRUNCATE ON v"), "views cannot have TRUNCATE triggers"),
  rule(
    plainTrigger("AFTER INSERT ON v REFERENCING NEW TABLE AS n"),
    "cannot have transition tables",
  ),
  rule(
    plainTrigger("BEFORE INSERT ON t REFERENCING NEW TABLE AS n"),
    "only be specified for an AFTER",
  ),
  rule(plainTrigger("AFTER UPDATE OF a ON t REFERENCING NEW TABLE AS n"), "with column lists"),
  rule(
    plainTrigger("AFTER INSERT OR UPDATE ON t REFERENCING NEW TABLE AS n"),
    "more than one event",
  ),
  rule(
    plainTrigger("AFTER INSERT ON t REFERENCING OLD TABLE AS o"),
    "OLD TABLE can only be specified",
  ),
  rule(
    plainTrigger("AFTER DELETE ON t REFERENCING NEW TABLE AS n"),
    "NEW TABLE can only be specified",
  ),
  rule(
    plainTrigger("AFTER TRUNCATE ON t REFERENCING OLD TABLE AS o"),
    "OLD TABLE can only be specified",
  ),
  rule(
    plainTrigger("AFTER UPDATE ON t REFERENCING OLD TABLE AS n NEW TABLE AS n"),
    "cannot be the same",
  ),
  rule(
    "CREATE TRIGGER x AFTER UPDATE ON t WHEN (new.a > 0) EXECUTE FUNCTION f();",
    "statement trigger cannot reference column values",
  ),
  rule(row("AFTER", "INSERT", "old.a > 0"), "INSERT trigger cannot reference OLD"),
  rule(row("AFTER", "INSERT OR UPDATE", "old.a > 0"), "INSERT trigger cannot reference OLD"),
  rule(row("AFTER", "DELETE", "new.a > 0"), "DELETE trigger cannot reference NEW"),
  rule(row("AFTER", "UPDATE OR DELETE", "new.a > 0"), "DELETE trigger cannot reference NEW"),
  rule(row("BEFORE", "UPDATE", "new.ctid IS NULL"), "NEW system columns"),
  rule(row("BEFORE", "UPDATE", "new.tableoid IS NULL"), "NEW system columns"),
  rule(row("BEFORE", "UPDATE", "new.g > 0"), "NEW.g, a generated column"),
  // The placement check of the call reports it first, in PostgreSQL's words.
  {
    code: "IncompatibleChange",
    message: "aggregate functions are not allowed in trigger WHEN conditions",
    sql: row("BEFORE", "UPDATE", "count(new.a) > 0"),
  },
  {
    code: "IncompatibleChange",
    message: "aggregate functions are not allowed in trigger WHEN conditions",
    sql: row("BEFORE", "UPDATE", "pg_catalog.count(*) > 0"),
  },
  rule(row("BEFORE", "UPDATE", "a > 0"), "only reference columns as OLD.column or NEW.column"),
  rule(row("BEFORE", "UPDATE", "t.a > 0"), "only reference columns as OLD.column or NEW.column"),
  rule(plainTrigger("BEFORE INSERT ON m"), "materialized view, which cannot have triggers"),
  {
    code: "UndeclaredTable",
    message: "no earlier CREATE TABLE or CREATE VIEW declares public.nope",
    sql: plainTrigger("BEFORE INSERT ON nope"),
  },
  {
    code: "UndeclaredTable",
    message: "public.later is declared later",
    sql: `${plainTrigger("BEFORE INSERT ON later")} CREATE TABLE later (a integer);`,
  },
  {
    code: "UndeclaredColumn",
    message: "public.t does not declare column nope",
    sql: plainTrigger("BEFORE UPDATE OF nope ON t"),
  },
  {
    code: "UndeclaredColumn",
    message: "public.t does not declare column ctid",
    sql: plainTrigger("BEFORE UPDATE OF ctid ON t"),
  },
  {
    code: "UndeclaredColumn",
    message: "public.v does not declare column nope",
    sql: plainTrigger("BEFORE UPDATE OF nope ON v"),
  },
  {
    code: "UndeclaredColumn",
    message: "public.t does not declare column nope",
    sql: row("BEFORE", "UPDATE", "new.nope > 0"),
  },
  {
    code: "UndeclaredFunction",
    message: "declares public.nope without arguments",
    sql: plainTrigger("BEFORE INSERT ON t", "nope()"),
  },
  {
    code: "UndeclaredFunction",
    message: "declared overloads: public.defaulted(integer)",
    sql: plainTrigger("BEFORE INSERT ON t", "defaulted()"),
  },
  {
    code: "UndeclaredFunction",
    message: "pg_catalog has no function of that name",
    sql: plainTrigger("BEFORE INSERT ON t", "pg_catalog.nope()"),
  },
  {
    code: "UndeclaredFunction",
    message: "public.late is also declared later",
    sql: `${plainTrigger("BEFORE INSERT ON t", "late()")}
      CREATE FUNCTION late() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';`,
  },
  {
    code: "InvalidTriggerFunction",
    message: "function plain must return type trigger",
    sql: plainTrigger("BEFORE INSERT ON t", "plain()"),
  },
  {
    code: "InvalidTriggerFunction",
    message: "function now must return type trigger",
    sql: plainTrigger("BEFORE INSERT ON t", "now()"),
  },
  {
    code: "InvalidTriggerFunction",
    message: "unique_key_recheck is internal to PostgreSQL",
    postgresAccepts: true,
    sql: plainTrigger("BEFORE INSERT ON t", "unique_key_recheck()"),
  },
  {
    code: "InvalidTriggerFunction",
    message: "RI_FKey_check_ins is internal to PostgreSQL",
    postgresAccepts: true,
    sql: plainTrigger("BEFORE INSERT ON t", 'pg_catalog."RI_FKey_check_ins"()'),
  },
  {
    code: "AmbiguousFunctionCall",
    message: "qualify it as public.now or pg_catalog.now",
    sql: `CREATE FUNCTION now() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      ${plainTrigger("BEFORE INSERT ON t", "now()")}`,
  },
  {
    code: "TriggerFunctionCall",
    message: "only a trigger can call it",
    postgresAccepts: true,
    sql: row("BEFORE", "UPDATE", "f() IS NULL"),
  },
  {
    code: "SetReturningFunctionCall",
    message: "returns a set",
    sql: row("BEFORE", "UPDATE", "many()"),
  },
  {
    code: "UndeclaredFunction",
    message: "no earlier CREATE FUNCTION declares public.nope",
    sql: row("BEFORE", "UPDATE", "nope(new.a)"),
  },
  {
    code: "DuplicateTrigger",
    message: 'trigger "x" for relation "t" already exists',
    sql: `${plainTrigger("BEFORE INSERT ON t")} ${plainTrigger("BEFORE INSERT ON t")}`,
  },
  {
    code: "DuplicateConstraintName",
    message: "Constraint trigger k on public.t",
    sql: "CREATE CONSTRAINT TRIGGER k AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f();",
  },
];
