---
"@uncutsql/query": patch
---

`connect` through a link table is refused. When the foreign key it would write is in a key of the related rows (`article_tags(article_id, tag_id)`), connecting took existing links from the row they belonged to instead of adding new ones. Create the links instead, with `onConflict: { on: [...], set: "nothing" }` to keep those already there. The reads and writes docs gain a many-to-many section.
