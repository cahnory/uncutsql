-- PostgreSQL: sequence must be in same schema as table it is linked to.
CREATE SCHEMA a;
CREATE TABLE a.t (id integer);
CREATE SEQUENCE s OWNED BY a.t.id;
