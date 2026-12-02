-- PostgreSQL: function uuid_generate_v4() does not exist.
CREATE TABLE t (a uuid DEFAULT uuid_generate_v4());
