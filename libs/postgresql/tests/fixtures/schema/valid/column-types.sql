-- Every built-in column type family of PostgreSQL 18, in the spellings the grammar accepts.
CREATE TABLE numbers (
  a numeric(2, -3),
  b dec(10, 2),
  c money,
  d oid,
  e xid8,
  f pg_lsn
);
CREATE TABLE texts (
  a char varying(10),
  b national character(10),
  c national char varying(10),
  d nchar varying(3),
  e bpchar,
  f "char",
  g name,
  h pg_catalog.varchar(5),
  i "int8",
  j pg_catalog."char",
  k bit(8),
  l bit varying(8),
  m varbit,
  o pg_catalog.int4[],
  p pg_catalog.bit,
  q "bit"
);
CREATE TABLE intervals (
  a interval year,
  b interval month,
  c interval day to hour,
  d interval day to minute,
  e interval day to second(3),
  f interval hour to second,
  g interval minute to second(0),
  h interval second(2),
  i interval(4)
);
CREATE TABLE shapes (
  a point,
  b line,
  c lseg,
  d box,
  e path,
  f polygon,
  g circle
);
CREATE TABLE networks (a inet, b cidr, c macaddr, d macaddr8);
CREATE TABLE searches (a tsquery, b xml, c jsonpath);
CREATE TABLE registers (
  a regclass,
  b regcollation,
  c regconfig,
  d regdictionary,
  e regnamespace,
  f regoper,
  g regoperator,
  h regproc,
  i regprocedure,
  j regrole,
  k regtype
);
CREATE TABLE identifiers (a xid, b cid, c tid, d pg_snapshot, e txid_snapshot);
CREATE TABLE catalog_rows (a pg_class, b pg_stat_activity);
