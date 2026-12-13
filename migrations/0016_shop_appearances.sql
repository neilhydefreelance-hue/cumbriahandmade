-- Events a maker will be at that the site does not organise (fairs, markets, open studios).
CREATE TABLE shop_appearances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  venue TEXT NOT NULL,
  starts_on TEXT NOT NULL,            -- YYYY-MM-DD
  ends_on TEXT NOT NULL,              -- same as starts_on for a one-day event
  times TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_shop_appearances_shop ON shop_appearances(shop_id, ends_on);
CREATE INDEX idx_shop_appearances_dates ON shop_appearances(ends_on, starts_on);
