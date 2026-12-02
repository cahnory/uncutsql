CREATE TABLE t (id serial PRIMARY KEY, note text);
CREATE TABLE old (id serial, ref bigint);
CREATE SEQUENCE counter;
CREATE SEQUENCE gone;
CREATE TABLE u (n bigint DEFAULT nextval('gone'), m bigint DEFAULT nextval('counter'));
CREATE SEQUENCE loose OWNED BY old.ref;
