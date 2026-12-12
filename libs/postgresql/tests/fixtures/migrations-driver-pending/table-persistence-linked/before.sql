CREATE TABLE parent (id integer PRIMARY KEY);
CREATE TABLE child (id integer PRIMARY KEY, parent integer REFERENCES parent);
CREATE TABLE grandchild (id integer PRIMARY KEY, child integer REFERENCES child);
CREATE TABLE pending (id integer PRIMARY KEY);
