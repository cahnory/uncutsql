CREATE TABLE item (id bigserial PRIMARY KEY, note text);
CREATE SEQUENCE counter START 100 INCREMENT 5 MAXVALUE 1000 CYCLE;
CREATE TABLE u (n bigint, m bigint DEFAULT nextval('counter'));
CREATE SEQUENCE loose;
CREATE SEQUENCE fresh AS smallint START 10 OWNED BY u.n;
