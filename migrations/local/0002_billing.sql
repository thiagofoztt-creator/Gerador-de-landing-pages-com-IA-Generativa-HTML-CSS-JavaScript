CREATE TABLE payment_orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    plan_id TEXT NOT NULL,
    amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
    credits INTEGER NOT NULL CHECK (credits > 0),
    provider_preference_id TEXT,
    provider_payment_id TEXT UNIQUE,
    checkout_url TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    approved_at TEXT,
    credit_expires_at TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX idx_payment_orders_user_created ON payment_orders(user_id, created_at DESC);
CREATE TABLE user_credits (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    credit_number INTEGER NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    reservation_id TEXT,
    reserved_until TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(order_id, credit_number),
    FOREIGN KEY (order_id) REFERENCES payment_orders(id),
    FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX idx_user_credits_available ON user_credits(user_id, expires_at, consumed_at);
