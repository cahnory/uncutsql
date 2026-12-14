CREATE UNLOGGED TABLE parent (id integer PRIMARY KEY);
CREATE UNLOGGED TABLE child (id integer PRIMARY KEY, parent integer REFERENCES parent);
CREATE UNLOGGED TABLE grandchild (id integer PRIMARY KEY, child integer REFERENCES child);
CREATE TABLE pending (id integer PRIMARY KEY);
