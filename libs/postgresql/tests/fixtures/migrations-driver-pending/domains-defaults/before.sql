CREATE DOMAIN changed_default AS integer DEFAULT 1;
CREATE DOMAIN dropped_default AS integer DEFAULT 2;
CREATE DOMAIN added_default AS integer;
CREATE DOMAIN added_not_null AS integer;
CREATE DOMAIN dropped_not_null AS integer CONSTRAINT kept_name NOT NULL;
CREATE DOMAIN renamed_not_null AS integer CONSTRAINT old_name NOT NULL;
CREATE TABLE t (
  id integer PRIMARY KEY,
  a changed_default,
  b dropped_default,
  c added_default,
  d added_not_null,
  e dropped_not_null,
  f renamed_not_null
);
