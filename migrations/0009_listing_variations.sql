-- Variations (e.g. Size: Small / Large, each with its own price and stock) and custom options
-- (extra choices or personalisation text the buyer gives) on listings.
ALTER TABLE listings ADD COLUMN variation_label TEXT NOT NULL DEFAULT '';
-- 1 when the variations do not all cost the same, so the price is shown as "From £x".
ALTER TABLE listings ADD COLUMN price_varies INTEGER NOT NULL DEFAULT 0;
-- JSON array of { label, kind: 'choice' | 'text', choices: string[], required: boolean }.
ALTER TABLE listings ADD COLUMN options_json TEXT NOT NULL DEFAULT '';

-- When a listing has variations, listings.price_pence is the lowest variation price and listings.stock is their total.
CREATE TABLE listing_variations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price_pence INTEGER NOT NULL CHECK (price_pence > 0),
  stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_listing_variations_listing ON listing_variations(listing_id);

-- A basket can now hold the same listing more than once with different choices, so its key changes.
CREATE TABLE cart_items_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cart_id TEXT NOT NULL,
  listing_id INTEGER NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  variation_id INTEGER NOT NULL DEFAULT 0, -- 0 = listing has no variations
  choices TEXT NOT NULL DEFAULT '',        -- JSON array of [label, value] pairs for custom options
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (cart_id, listing_id, variation_id, choices)
);
INSERT INTO cart_items_new (cart_id, listing_id, quantity, updated_at) SELECT cart_id, listing_id, quantity, updated_at FROM cart_items;
DROP TABLE cart_items;
ALTER TABLE cart_items_new RENAME TO cart_items;

-- What the buyer chose, kept with the order as plain text ("Size: Large" on one line each).
ALTER TABLE order_items ADD COLUMN variation_id INTEGER;
ALTER TABLE order_items ADD COLUMN options TEXT NOT NULL DEFAULT '';
