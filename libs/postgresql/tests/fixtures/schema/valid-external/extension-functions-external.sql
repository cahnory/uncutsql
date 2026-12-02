DECLARE EXTERNAL EXTENSION "uuid-ossp" WITH SCHEMA extensions;
CREATE TABLE entries (
  id uuid PRIMARY KEY DEFAULT extensions.uuid_generate_v4(),
  namespaced uuid DEFAULT extensions.uuid_generate_v5(extensions.uuid_ns_url(), 'x')
);
