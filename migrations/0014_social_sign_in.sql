-- Sign in with Google, Facebook or Apple: which outside accounts belong to which user.
-- Accounts opened this way have an empty password_hash until the owner sets a password.
CREATE TABLE user_identities (
  provider TEXT NOT NULL CHECK (provider IN ('google', 'facebook', 'apple')),
  subject TEXT NOT NULL, -- the provider's own id for the person
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (provider, subject)
);
CREATE INDEX idx_user_identities_user ON user_identities(user_id);
