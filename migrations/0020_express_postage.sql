-- Express postage: a listing can offer it as well as standard postage (NULL means it does not), a buyer can choose it
-- per shop in the basket, and the seller's part of the order records that it is to go by express.
ALTER TABLE listings ADD COLUMN express_postage_pence INTEGER CHECK (express_postage_pence >= 0);
ALTER TABLE shop_orders ADD COLUMN express INTEGER NOT NULL DEFAULT 0;
CREATE TABLE cart_express (
  cart_id TEXT NOT NULL,
  shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  PRIMARY KEY (cart_id, shop_id)
);
