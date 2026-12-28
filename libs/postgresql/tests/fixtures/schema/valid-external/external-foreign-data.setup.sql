-- Created outside UncutSQL: a wrapper, a server on it and a publication that a platform owns.
CREATE FOREIGN DATA WRAPPER ext_wrapper;
CREATE SERVER ext_server FOREIGN DATA WRAPPER ext_wrapper;
CREATE PUBLICATION ext_publication;
