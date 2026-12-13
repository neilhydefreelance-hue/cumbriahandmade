-- Collection in person: a shop can offer it, a buyer can choose it per shop in the basket,
-- and the seller's part of the order records that it is to be collected (no postage).
ALTER TABLE shops ADD COLUMN collection_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shops ADD COLUMN collection_info TEXT NOT NULL DEFAULT '';
ALTER TABLE shop_orders ADD COLUMN collection INTEGER NOT NULL DEFAULT 0;
CREATE TABLE cart_collect (
  cart_id TEXT NOT NULL,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  PRIMARY KEY (cart_id, shop_id)
);
