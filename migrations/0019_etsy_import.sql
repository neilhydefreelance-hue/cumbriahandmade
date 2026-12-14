-- Photos waiting to be copied across for listings brought in from an Etsy file.
CREATE TABLE listing_import_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'copied', 'failed'))
);
CREATE INDEX idx_import_images_shop ON listing_import_images(shop_id, state, id);
