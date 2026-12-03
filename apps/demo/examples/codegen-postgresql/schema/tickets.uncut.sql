CREATE SEQUENCE ticket_reference_seq AS bigint START WITH 1000;

CREATE TABLE tickets (
  id serial PRIMARY KEY,
  reference bigint NOT NULL DEFAULT nextval('ticket_reference_seq'),
  subject text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN NEW.updated_at := now(); RETURN NEW; END$$;

CREATE TRIGGER tickets_set_updated_at BEFORE UPDATE ON tickets FOR EACH ROW EXECUTE FUNCTION set_updated_at();
