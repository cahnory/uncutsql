CREATE TYPE status AS ENUM ('open', 'archived'); CREATE TABLE ticket (status status DEFAULT 'archived');
