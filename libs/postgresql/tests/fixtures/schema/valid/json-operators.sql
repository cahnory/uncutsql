-- JSON operators -> and ->> in a CHECK and in an expression index.
CREATE TABLE events (
  id bigint GENERATED ALWAYS AS IDENTITY,
  payload jsonb NOT NULL,
  CONSTRAINT events_kind CHECK (payload ->> 'kind' <> '')
);
CREATE INDEX events_kind ON events ((payload ->> 'kind'));
