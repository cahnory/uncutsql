CREATE TABLE customers (id integer NOT NULL PRIMARY KEY, country text NOT NULL);
CREATE TABLE invoices (id integer NOT NULL PRIMARY KEY, customer_id integer NOT NULL, total_cents integer NOT NULL);
