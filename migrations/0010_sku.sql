-- The seller's own stock code (SKU), on a listing and on each variation, copied onto the order when sold.
ALTER TABLE listings ADD COLUMN sku TEXT NOT NULL DEFAULT '';
ALTER TABLE listing_variations ADD COLUMN sku TEXT NOT NULL DEFAULT '';
ALTER TABLE order_items ADD COLUMN sku TEXT NOT NULL DEFAULT '';
