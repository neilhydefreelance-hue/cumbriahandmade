-- Membership plans: the plan sets the monthly price and how many listings a shop can have on sale.
-- Existing shops were paying £5 a month, which is the Starter plan.
ALTER TABLE shops ADD COLUMN plan TEXT NOT NULL DEFAULT 'starter';
