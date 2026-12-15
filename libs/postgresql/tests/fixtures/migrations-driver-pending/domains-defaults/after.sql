CREATE DOMAIN changed_default AS integer DEFAULT 10;
CREATE DOMAIN dropped_default AS integer;
CREATE DOMAIN added_default AS integer DEFAULT 3;
CREATE DOMAIN added_not_null AS integer CONSTRAINT added_not_null_nn NOT NULL;
CREATE DOMAIN dropped_not_null AS integer;
CREATE DOMAIN renamed_not_null AS integer CONSTRAINT new_name NOT NULL;
CREATE TABLE t (
  id integer PRIMARY KEY,
  a changed_default,
  b dropped_default,
  c added_default,
  d added_not_null,
  e dropped_not_null,
  f renamed_not_null
);
