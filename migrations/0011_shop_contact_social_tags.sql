-- A public contact email and social media links on the shop front, favourite shops, and tags on listings.
ALTER TABLE shops ADD COLUMN contact_email TEXT NOT NULL DEFAULT '';
-- JSON object of platform key -> link, e.g. {"instagram":"https://www.instagram.com/yourshop"}.
ALTER TABLE shops ADD COLUMN social_json TEXT NOT NULL DEFAULT '';

CREATE TABLE shop_favourites (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, shop_id)
);

-- Up to 10 tags, lower case, stored with a comma either side of each: ",wool,blue,".
ALTER TABLE listings ADD COLUMN tags TEXT NOT NULL DEFAULT '';
