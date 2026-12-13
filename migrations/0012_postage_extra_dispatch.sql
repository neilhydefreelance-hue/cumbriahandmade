-- Postage for each extra item in the same order, and a shop's dispatch time and delivery information.
ALTER TABLE listings ADD COLUMN postage_extra_pence INTEGER NOT NULL DEFAULT 0;
-- Working days the seller takes to post an order (NULL = not stated).
ALTER TABLE shops ADD COLUMN dispatch_days INTEGER;
ALTER TABLE shops ADD COLUMN delivery_info TEXT NOT NULL DEFAULT '';
