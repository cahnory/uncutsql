/* Names keep their spelling; keywords and other names are quoted. */
create schema "Mixed Case";

create table "Mixed Case"."Order" (
  "select" integer primary key,
  "Name" varchar,
  `back tick` varchar,
  "quote""d" boolean,
  generated integer,
  "key" struct("from" integer, "Type" varchar)
);

CREATE TABLE "Mixed Case".lower_case (
  "Id" INTEGER REFERENCES "Order" ("select")
)
