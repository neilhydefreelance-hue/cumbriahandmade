-- One optional video per listing, stored in R2 alongside the photos.
ALTER TABLE listings ADD COLUMN video_key TEXT;
