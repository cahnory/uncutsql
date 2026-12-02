-- PostgreSQL: sequence must be in same schema as table it is linked to.
CREATE SCHEMA o;
CREATE TABLE o.t (a integer);
CREATE SEQUENCE s;
ALTER SEQUENCE s OWNED BY o.t.a;
