CREATE TABLE parents (
  id INTEGER PRIMARY KEY,
  code VARCHAR UNIQUE
);

CREATE TABLE children (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER REFERENCES parents (id),
  parent_code VARCHAR REFERENCES parents (code),
  default_parent INTEGER REFERENCES parents,
  sibling_id INTEGER REFERENCES children (id),
  FOREIGN KEY (parent_id) REFERENCES parents
);

CREATE SCHEMA billing;

CREATE TABLE billing.invoices (
  id INTEGER,
  revision INTEGER,
  PRIMARY KEY (id, revision)
);

CREATE TABLE billing.lines (
  invoice_id INTEGER,
  invoice_revision INTEGER,
  FOREIGN KEY (invoice_id, invoice_revision) REFERENCES billing.invoices (id, revision),
  FOREIGN KEY (invoice_id, invoice_revision) REFERENCES invoices
);
