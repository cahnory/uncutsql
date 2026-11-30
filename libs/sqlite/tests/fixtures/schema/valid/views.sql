-- Views with column lists, joins, aggregates, a CTE, VALUES and a view over a view.
CREATE TABLE authors (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE books (
  id INTEGER PRIMARY KEY,
  author_id INTEGER NOT NULL REFERENCES authors(id),
  title TEXT NOT NULL,
  pages INTEGER
);

CREATE VIEW book_titles(author, title) AS
  SELECT authors.name, books.title FROM books JOIN authors ON authors.id = books.author_id;
CREATE VIEW prolific AS
  SELECT author_id, count(*) AS total FROM books GROUP BY author_id HAVING count(*) > 2;
CREATE VIEW long_books AS
  WITH sized(id, pages) AS (SELECT id, pages FROM books) SELECT id FROM sized WHERE pages > 500;
CREATE VIEW prolific_names AS SELECT name FROM authors WHERE id IN (SELECT author_id FROM prolific);
CREATE VIEW constants AS VALUES (1, 'one'), (2, 'two');
