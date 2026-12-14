// The forms and refusals of the clones of foreign keys and row triggers on partitions, and of the trigger states on a
// partition tree (ADR 0056 Decisions 5.8 and 8.4, PGT-08-7), shared by `partition-clones.test.ts` and
// `native/partition-clones.ts`. A form is statements; the native test compares the replayed model with PostgreSQL's
// catalog (`conparentid`, `tgparentid`, `tgenabled`, the marks) and writes it back, `false` for a form the write-back
// cannot express. A refusal is the statements and `Code: <what replay says before PostgreSQL's message>: <PostgreSQL
// 18's message>`.
const fn = "CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; ";
export const referenced = "CREATE TABLE r (id integer PRIMARY KEY, x integer UNIQUE); ";
/** A partitioned table with a foreign key, a partition and a sub-partitioned partition. */
export const tree = `${referenced}CREATE TABLE p (a integer, r integer, CONSTRAINT p_r FOREIGN KEY (r) REFERENCES r (id)) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10); CREATE TABLE p2 PARTITION OF p FOR VALUES FROM (10) TO (20) PARTITION BY RANGE (a); CREATE TABLE p2a PARTITION OF p2 FOR VALUES FROM (10) TO (15); `;
/** A table that references a partitioned table with a partition and a sub-partitioned one. */
export const target =
  "CREATE TABLE q (a integer PRIMARY KEY) PARTITION BY RANGE (a); CREATE TABLE q1 PARTITION OF q FOR VALUES FROM (0) TO (10); CREATE TABLE q2 PARTITION OF q FOR VALUES FROM (10) TO (20) PARTITION BY RANGE (a); CREATE TABLE q2a PARTITION OF q2 FOR VALUES FROM (10) TO (15); ";
export const trigger = `${fn}CREATE TABLE t (a integer PRIMARY KEY, b integer) PARTITION BY RANGE (a); CREATE TABLE t1 PARTITION OF t FOR VALUES FROM (0) TO (10); CREATE TABLE t2 PARTITION OF t FOR VALUES FROM (10) TO (20) PARTITION BY RANGE (a); CREATE TABLE t2a PARTITION OF t2 FOR VALUES FROM (10) TO (15); `;

export const forms: readonly (readonly [name: string, sql: string, writable?: boolean])[] = [
  ["a foreign key of a partitioned table is cloned to every partition, recursively", tree],
  [
    "a column foreign key is cloned as a table constraint",
    `${referenced}CREATE TABLE p (a integer PRIMARY KEY, r integer REFERENCES r (id) ON DELETE CASCADE) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10)`,
  ],
  [
    "ADD CONSTRAINT FOREIGN KEY clones to the partitions that exist",
    `${referenced}CREATE TABLE p (a integer, r integer, PRIMARY KEY (a)) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10) PARTITION BY RANGE (a); CREATE TABLE p1a PARTITION OF p1 FOR VALUES FROM (0) TO (5); ALTER TABLE p ADD CONSTRAINT f FOREIGN KEY (r) REFERENCES r (id) ON UPDATE CASCADE DEFERRABLE`,
  ],
  [
    "a NOT VALID foreign key is cloned NOT VALID, and VALIDATE CONSTRAINT follows",
    `${referenced}CREATE TABLE p (a integer, r integer, PRIMARY KEY (a)) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10); ALTER TABLE p ADD CONSTRAINT f FOREIGN KEY (r) REFERENCES r (id) NOT VALID; ALTER TABLE p VALIDATE CONSTRAINT f`,
    false,
  ],
  [
    "ALTER CONSTRAINT of a foreign key reaches the clones",
    `${tree}ALTER TABLE p ALTER CONSTRAINT p_r DEFERRABLE INITIALLY DEFERRED`,
  ],
  [
    "ATTACH clones the foreign key, and adopts an equal one under its own name",
    `${tree}CREATE TABLE p3 (a integer PRIMARY KEY, r integer); ALTER TABLE p ATTACH PARTITION p3 FOR VALUES FROM (20) TO (30); CREATE TABLE p4 (a integer PRIMARY KEY, r integer, CONSTRAINT own FOREIGN KEY (r) REFERENCES r (id)); ALTER TABLE p ATTACH PARTITION p4 FOR VALUES FROM (30) TO (40)`,
    false,
  ],
  [
    "ATTACH does not adopt a foreign key that differs, and the clone takes a counter",
    `${tree}CREATE TABLE p3 (a integer PRIMARY KEY, r integer, CONSTRAINT p_r FOREIGN KEY (r) REFERENCES r (x)); ALTER TABLE p ATTACH PARTITION p3 FOR VALUES FROM (20) TO (30); CREATE TABLE p4 (a integer PRIMARY KEY, r integer, CONSTRAINT p_r CHECK (r > 0)); ALTER TABLE p ATTACH PARTITION p4 FOR VALUES FROM (30) TO (40)`,
    false,
  ],
  ["DETACH keeps the foreign key as the table's own", `${tree}ALTER TABLE p DETACH PARTITION p2`],
  [
    "DETACH, then ATTACH again",
    `${tree}ALTER TABLE p DETACH PARTITION p2; ALTER TABLE p ATTACH PARTITION p2 FOR VALUES FROM (10) TO (20)`,
  ],
  [
    "DROP CONSTRAINT of the foreign key drops the clones",
    `${tree}ALTER TABLE p DROP CONSTRAINT p_r`,
  ],
  [
    "a clone can be renamed on its own",
    `${tree}ALTER TABLE p1 RENAME CONSTRAINT p_r TO p1_r`,
    false,
  ],
  [
    "a foreign key to a partitioned table gets a constraint per partition, depth first",
    `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer REFERENCES q (a))`,
  ],
  [
    "a foreign key added later gets them too, and its action",
    `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer); ALTER TABLE c ADD CONSTRAINT c_q FOREIGN KEY (q) REFERENCES q (a) ON DELETE CASCADE`,
  ],
  [
    "a partition created later adds a constraint, and DETACH removes it",
    `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer REFERENCES q (a)); CREATE TABLE q3 PARTITION OF q FOR VALUES FROM (20) TO (30); ALTER TABLE q DETACH PARTITION q1; ALTER TABLE q ATTACH PARTITION q1 FOR VALUES FROM (0) TO (10)`,
    false,
  ],
  [
    "the counter of a constraint per partition skips a name that is taken",
    `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer, CONSTRAINT c_q_fkey_1 CHECK (a > 0)); ALTER TABLE c ADD FOREIGN KEY (q) REFERENCES q (a)`,
  ],
  [
    "DROP TABLE … CASCADE of a referenced partition drops the key and every constraint per partition",
    `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer REFERENCES q (a)); DROP TABLE q2a CASCADE`,
  ],
  [
    "both tables partitioned: the clones and the constraints per partition do not combine",
    `${target}CREATE TABLE c (a integer, q integer, PRIMARY KEY (a)) PARTITION BY RANGE (a); CREATE TABLE c1 PARTITION OF c FOR VALUES FROM (0) TO (10); ALTER TABLE c ADD CONSTRAINT f FOREIGN KEY (q) REFERENCES q (a)`,
  ],
  [
    "a row trigger is cloned to every partition, recursively, and a statement trigger is not",
    `${trigger}CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); CREATE TRIGGER s AFTER INSERT ON t FOR EACH STATEMENT EXECUTE FUNCTION f()`,
  ],
  [
    "a constraint trigger is cloned",
    `${trigger}CREATE CONSTRAINT TRIGGER c AFTER INSERT ON t DEFERRABLE FOR EACH ROW EXECUTE FUNCTION f()`,
  ],
  [
    "CREATE OR REPLACE TRIGGER replaces the clones",
    `${trigger}CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE t DISABLE TRIGGER r; CREATE OR REPLACE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f()`,
  ],
  [
    "PARTITION OF and ATTACH clone the triggers with their state, DETACH drops them",
    `${trigger}CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE t DISABLE TRIGGER r; CREATE TRIGGER u BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE t ENABLE ALWAYS TRIGGER u; CREATE TABLE t3 PARTITION OF t FOR VALUES FROM (20) TO (30); CREATE TABLE t4 (a integer PRIMARY KEY, b integer); ALTER TABLE t ATTACH PARTITION t4 FOR VALUES FROM (30) TO (40); ALTER TABLE t DETACH PARTITION t1`,
    false,
  ],
  [
    "DROP TRIGGER of the parent drops the clones",
    `${trigger}CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); DROP TRIGGER r ON t`,
  ],
  [
    "ENABLE and DISABLE TRIGGER name follow the clones, ONLY does not",
    `${trigger}CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE t DISABLE TRIGGER r; ALTER TABLE ONLY t ENABLE REPLICA TRIGGER r; ALTER TABLE t2 ENABLE ALWAYS TRIGGER r`,
  ],
  [
    "DISABLE TRIGGER ALL on a partitioned table reaches the clones of its foreign keys, and USER its triggers",
    `${tree}CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; CREATE TRIGGER r AFTER INSERT ON p FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE p DISABLE TRIGGER ALL; ALTER TABLE p2 ENABLE TRIGGER USER`,
    false,
  ],
  [
    "TRIGGER ALL on a partition reaches the check side of its clones, not its parent's",
    `${tree}ALTER TABLE p2 DISABLE TRIGGER ALL`,
    false,
  ],
  [
    "TRIGGER ALL on the referenced table reaches only the key of the root",
    `${tree}ALTER TABLE r DISABLE TRIGGER ALL; ALTER TABLE ONLY p1 DISABLE TRIGGER ALL`,
    false,
  ],
  [
    "TRIGGER ALL on a partitioned table reaches the constraints per partition",
    `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer REFERENCES q (a)); ALTER TABLE q DISABLE TRIGGER ALL; ALTER TABLE q2a ENABLE TRIGGER ALL`,
    false,
  ],
  [
    "TRIGGER ALL on a partition that is referenced reaches the action side of its constraint",
    `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer REFERENCES q (a)); ALTER TABLE q1 DISABLE TRIGGER ALL`,
    false,
  ],
  [
    "a partition created after TRIGGER ALL starts in origin mode",
    `${tree}ALTER TABLE p DISABLE TRIGGER ALL; CREATE TABLE p3 PARTITION OF p FOR VALUES FROM (20) TO (30)`,
    false,
  ],
  [
    "DETACH keeps the check states of a clone and gives it new action triggers",
    `${tree}ALTER TABLE r DISABLE TRIGGER ALL; ALTER TABLE p2 DISABLE TRIGGER ALL; ALTER TABLE p DETACH PARTITION p2`,
    false,
  ],
  [
    "a partition declared its own foreign key, which TRIGGER ALL on the parent does not reach",
    `${tree}ALTER TABLE p1 ADD CONSTRAINT own FOREIGN KEY (r) REFERENCES r (id); ALTER TABLE p DISABLE TRIGGER ALL`,
    false,
  ],
  [
    "a deferrable key keeps its recheck trigger apart on every partition",
    `CREATE TABLE p (a integer, PRIMARY KEY (a) DEFERRABLE) PARTITION BY RANGE (a); CREATE TABLE p1 PARTITION OF p FOR VALUES FROM (0) TO (10); ALTER TABLE p DISABLE TRIGGER ALL`,
    false,
  ],
];

export const refusals: readonly (
  | readonly [name: string, sql: string, expected: string]
  | readonly [name: string, sql: string, expected: string, sameMessage: boolean]
)[] = [
  [
    "DROP CONSTRAINT of a cloned foreign key",
    `${tree}ALTER TABLE p1 DROP CONSTRAINT p_r`,
    'IncompatibleChange: ALTER TABLE public.p1 DROP CONSTRAINT p_r: cannot drop inherited constraint "p_r" of relation "p1"',
  ],
  [
    "DROP CONSTRAINT of a constraint per referenced partition",
    `${target}CREATE TABLE c (a integer PRIMARY KEY, q integer, CONSTRAINT c_q FOREIGN KEY (q) REFERENCES q (a)); ALTER TABLE c DROP CONSTRAINT c_q_1`,
    'IncompatibleChange: ALTER TABLE public.c DROP CONSTRAINT c_q_1: cannot drop inherited constraint "c_q_1" of relation "c"',
  ],
  [
    "DROP TRIGGER of a cloned trigger",
    `${trigger}CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); DROP TRIGGER r ON t1`,
    "DependentObject: DROP TRIGGER r ON public.t1: cannot drop trigger r on table t1 because trigger r on table t requires it",
  ],
  [
    "CREATE TRIGGER on a table whose partition has a trigger of that name",
    `${trigger}CREATE TRIGGER r AFTER INSERT ON t1 FOR EACH ROW EXECUTE FUNCTION f(); CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f()`,
    'DuplicateTrigger: Trigger r on public.t: trigger "r" for relation "t1" already exists',
  ],
  [
    "ATTACH of a table that has a trigger of the name of a clone",
    `${trigger}CREATE TRIGGER r AFTER INSERT ON t FOR EACH ROW EXECUTE FUNCTION f(); CREATE TABLE t3 (a integer PRIMARY KEY, b integer); CREATE TRIGGER r AFTER INSERT ON t3 FOR EACH ROW EXECUTE FUNCTION f(); ALTER TABLE t ATTACH PARTITION t3 FOR VALUES FROM (20) TO (30)`,
    'DuplicateTrigger: ALTER TABLE public.t ATTACH PARTITION t3 FOR VALUES FROM (20) TO (30): trigger "r" for relation "t3" already exists',
  ],
  [
    "PARTITION OF with a constraint of the name of a foreign key of the parent",
    `${tree}CREATE TABLE p3 PARTITION OF p (CONSTRAINT p_r CHECK (r > 0)) FOR VALUES FROM (20) TO (30)`,
    'DuplicateConstraintName: CREATE TABLE public.p3: constraint "p_r" for relation "p3" already exists',
  ],
  [
    "a row trigger with a transition table on a partitioned table",
    `${trigger}CREATE TRIGGER r AFTER INSERT ON t REFERENCING NEW TABLE AS n FOR EACH ROW EXECUTE FUNCTION f()`,
    'InvalidTrigger: Trigger r on public.t: "t" is a partitioned table',
    false,
  ],
];
