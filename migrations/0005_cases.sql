-- Returns and disputes raised by buyers about one shop's part of an order.
CREATE TABLE cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_order_id INTEGER NOT NULL REFERENCES shop_orders(id) ON DELETE CASCADE,
  shop_id INTEGER NOT NULL REFERENCES shops(id),
  buyer_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('return', 'dispute')),
  reason TEXT NOT NULL,
  wanted TEXT NOT NULL DEFAULT 'refund',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'declined', 'escalated', 'closed')),
  waiting_on TEXT NOT NULL DEFAULT 'seller' CHECK (waiting_on IN ('seller', 'buyer', 'admin', 'none')),
  outcome TEXT NOT NULL DEFAULT '',
  refund_pence INTEGER NOT NULL DEFAULT 0,
  refund_status TEXT NOT NULL DEFAULT '' CHECK (refund_status IN ('', 'awaiting_return', 'due', 'sent')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT
);
CREATE INDEX idx_cases_shop ON cases(shop_id, status);
CREATE INDEX idx_cases_buyer ON cases(buyer_id);
-- Only one case can be in progress for each shop order.
CREATE UNIQUE INDEX idx_cases_one_active ON cases(shop_order_id) WHERE status != 'closed';

CREATE TABLE case_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id INTEGER NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id),
  author_role TEXT NOT NULL CHECK (author_role IN ('buyer', 'seller', 'admin')),
  event TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_case_messages_case ON case_messages(case_id);
