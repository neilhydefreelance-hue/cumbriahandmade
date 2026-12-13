-- An admin can suspend a single listing. A suspended listing is taken off sale (status 'draft')
-- and the seller cannot put it back on sale until an admin restores it.
ALTER TABLE listings ADD COLUMN suspended INTEGER NOT NULL DEFAULT 0;
ALTER TABLE listings ADD COLUMN suspended_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE listings ADD COLUMN suspended_at TEXT;
