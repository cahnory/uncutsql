CREATE SEQUENCE ticket_reference_seq AS bigint START WITH 1000;

CREATE TABLE tickets (
  id serial PRIMARY KEY,
  reference bigint NOT NULL DEFAULT nextval('ticket_reference_seq'),
  subject text NOT NULL
);
