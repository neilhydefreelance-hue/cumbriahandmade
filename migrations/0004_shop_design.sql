-- Seller-chosen shop page design. NULL colours mean "use the site defaults".
ALTER TABLE shops ADD COLUMN logo_key TEXT;
ALTER TABLE shops ADD COLUMN design_style TEXT NOT NULL DEFAULT 'classic';
ALTER TABLE shops ADD COLUMN accent_color TEXT;
ALTER TABLE shops ADD COLUMN bg_color TEXT;
ALTER TABLE shops ADD COLUMN text_color TEXT;
ALTER TABLE shops ADD COLUMN maker_name TEXT NOT NULL DEFAULT '';
ALTER TABLE shops ADD COLUMN maker_bio TEXT NOT NULL DEFAULT '';
ALTER TABLE shops ADD COLUMN maker_photo_key TEXT;
