-- Contact email given on the stall booking form (may differ from the account's sign-in email).
ALTER TABLE stall_bookings ADD COLUMN contact_email TEXT NOT NULL DEFAULT '';
