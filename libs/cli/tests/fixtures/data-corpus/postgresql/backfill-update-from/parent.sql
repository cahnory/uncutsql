CREATE TABLE customers (id bigint PRIMARY KEY, country text NOT NULL);
CREATE TABLE invoices (id bigint PRIMARY KEY, customer_id bigint NOT NULL, total_cents integer NOT NULL);
