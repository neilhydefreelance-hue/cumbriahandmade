-- Events (craft fairs and markets) listed by the admin, with stalls that makers can book and pay for.
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  venue TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  event_date TEXT NOT NULL,            -- YYYY-MM-DD
  start_time TEXT NOT NULL DEFAULT '', -- HH:MM
  end_time TEXT NOT NULL DEFAULT '',
  booking_closes TEXT,                 -- YYYY-MM-DD, last day stalls can be booked (NULL = until the day)
  image_key TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'cancelled')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_events_date ON events(status, event_date);

CREATE TABLE event_stalls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_pence INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_event_stalls_event ON event_stalls(event_id);

CREATE TABLE stall_bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES events(id),
  stall_id INTEGER NOT NULL REFERENCES event_stalls(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  business_name TEXT NOT NULL,
  sells TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  price_pence INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'cancelled')),
  payment_ref TEXT,
  refund_status TEXT NOT NULL DEFAULT '' CHECK (refund_status IN ('', 'due', 'sent')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT,
  cancelled_at TEXT
);
CREATE INDEX idx_stall_bookings_event ON stall_bookings(event_id, status);
CREATE INDEX idx_stall_bookings_user ON stall_bookings(user_id);
-- One live booking per person per event.
CREATE UNIQUE INDEX idx_stall_bookings_one ON stall_bookings(event_id, user_id) WHERE status IN ('pending', 'paid');
