-- Sellers can post one public reply to each review.
ALTER TABLE reviews ADD COLUMN reply TEXT;
ALTER TABLE reviews ADD COLUMN replied_at TEXT;
