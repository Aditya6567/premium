-- Erbium Exclusive: database tables (Cloudflare D1 / SQLite)
-- Run once:  npx wrangler d1 execute erbium-db --remote --file=schema.sql
-- Users table ko touch nahi karna hai. Sab naye tables hain.

-- 1. Premium: sirf kharidne wale users ki row. Row nahi = free user.
CREATE TABLE IF NOT EXISTS premium (
  user_id TEXT PRIMARY KEY,
  premium_until INTEGER NOT NULL,          -- epoch milliseconds
  created_at INTEGER NOT NULL
);

-- 2. Manual UPI payments
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  plan TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,           -- 4937 = Rs 49.37
  method TEXT NOT NULL DEFAULT 'upi_manual',
  utr TEXT UNIQUE,                         -- ek UTR sirf ek baar
  status TEXT NOT NULL DEFAULT 'created',  -- created / pending / approved / rejected / expired
  note TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status, created_at);
CREATE INDEX IF NOT EXISTS idx_payments_user ON payments(user_id, created_at);

-- 3. Free limits (receipts mahine mein, scans din mein)
CREATE TABLE IF NOT EXISTS receipt_usage (
  user_id TEXT NOT NULL,
  month TEXT NOT NULL,                     -- 2026-12
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, month)
);
CREATE TABLE IF NOT EXISTS scan_usage (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,                       -- 2026-12-19
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

-- 4. Theme (users table ke bajay alag table)
CREATE TABLE IF NOT EXISTS user_settings (
  user_id TEXT PRIMARY KEY,
  theme TEXT NOT NULL DEFAULT 'default'
);

-- 5. Squad Boost, Trips, Budget Meter
CREATE TABLE IF NOT EXISTS boosts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  boosted_by TEXT NOT NULL,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_boosts_group ON boosts(group_id, ends_at);
CREATE INDEX IF NOT EXISTS idx_boosts_user ON boosts(boosted_by, starts_at);

CREATE TABLE IF NOT EXISTS trips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  start_date TEXT,
  end_date TEXT,
  budget REAL NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trips_group ON trips(group_id);

CREATE TABLE IF NOT EXISTS trip_alerts (
  trip_id INTEGER NOT NULL,
  level TEXT NOT NULL,                     -- warn80 / over100
  PRIMARY KEY (trip_id, level)
);

-- 6. Personal Spending Guard
CREATE TABLE IF NOT EXISTS spending_limits (
  user_id TEXT NOT NULL,
  category TEXT NOT NULL,
  monthly_limit REAL NOT NULL,
  PRIMARY KEY (user_id, category)
);
CREATE TABLE IF NOT EXISTS guard_alerts (
  user_id TEXT NOT NULL,
  category TEXT NOT NULL,
  month TEXT NOT NULL,
  level TEXT NOT NULL,                     -- warn / over
  PRIMARY KEY (user_id, category, month, level)
);

-- 7. Reminder cards
CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  target_user_id TEXT,
  type TEXT NOT NULL DEFAULT 'custom',     -- custom / settle / bill
  text TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  repeat TEXT NOT NULL DEFAULT 'none',     -- none / daily / weekly / monthly
  status TEXT NOT NULL DEFAULT 'pending'   -- pending / sent / done
);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, due_at);
CREATE INDEX IF NOT EXISTS idx_reminders_user ON reminders(user_id, status);

-- 8. In-app notifications (approve, alerts, reminders, wrapped)
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  data TEXT,
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read, id);

-- 9. Wrapped
CREATE TABLE IF NOT EXISTS wrapped (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,                     -- group / personal
  owner_id TEXT NOT NULL,                  -- group id ya user id
  period TEXT NOT NULL,                    -- 2026-11  ya  2026-10_2026-12
  data TEXT NOT NULL,                      -- JSON
  created_at INTEGER NOT NULL,
  UNIQUE (scope, owner_id, period)
);

-- 10. Trips ke liye: apni expenses table mein ek column add karo (SQLite mein ye turant hota hai)
-- Sirf ek baar chalao, aur table ka naam apne hisaab se badlo:
-- ALTER TABLE expenses ADD COLUMN trip_id INTEGER;
