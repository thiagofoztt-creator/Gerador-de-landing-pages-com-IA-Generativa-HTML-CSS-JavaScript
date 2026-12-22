ALTER TABLE payment_orders ADD COLUMN provider_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE payment_orders ADD COLUMN provider_status_detail TEXT;
ALTER TABLE payment_orders ADD COLUMN provider_updated_at TEXT;
ALTER TABLE payment_orders ADD COLUMN last_reconciled_at TEXT;
ALTER TABLE payment_orders ADD COLUMN refunded_amount_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payment_orders ADD COLUMN credit_validity_days INTEGER NOT NULL DEFAULT 30
    CHECK (credit_validity_days > 0);
ALTER TABLE user_credits ADD COLUMN revoked_at TEXT;
ALTER TABLE user_credits ADD COLUMN revocation_reason TEXT;

UPDATE payment_orders
SET provider_status = CASE status
    WHEN 'approved' THEN 'approved'
    WHEN 'rejected' THEN 'rejected'
    ELSE 'pending'
END;

CREATE TABLE payment_attempts (
    provider_payment_id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    status TEXT NOT NULL,
    status_detail TEXT,
    provider_updated_at TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    refunded_amount_cents INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL,
    approved_at TEXT,
    last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (order_id) REFERENCES payment_orders(id)
);
CREATE INDEX idx_payment_attempts_order_updated
ON payment_attempts(order_id, provider_updated_at DESC);

CREATE TABLE payment_status_events (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    provider_payment_id TEXT NOT NULL,
    request_id_hash TEXT NOT NULL UNIQUE,
    provider_status TEXT NOT NULL,
    provider_status_detail TEXT,
    provider_updated_at TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('webhook', 'reconciliation')),
    applied INTEGER NOT NULL CHECK (applied IN (0, 1)),
    received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (order_id) REFERENCES payment_orders(id),
    UNIQUE(provider_payment_id, provider_updated_at, provider_status)
);
CREATE INDEX idx_payment_status_events_order_received
ON payment_status_events(order_id, received_at DESC);

CREATE TABLE billing_review_cases (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    provider_payment_id TEXT,
    review_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    affected_credits INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (order_id) REFERENCES payment_orders(id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    UNIQUE(order_id, provider_payment_id, review_type)
);
CREATE INDEX idx_billing_review_cases_open
ON billing_review_cases(status, created_at);

CREATE TABLE credit_movements (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    order_id TEXT NOT NULL,
    credit_id TEXT NOT NULL,
    movement_type TEXT NOT NULL CHECK (movement_type IN ('granted', 'consumed', 'revoked')),
    reason TEXT,
    occurred_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (order_id) REFERENCES payment_orders(id),
    FOREIGN KEY (credit_id) REFERENCES user_credits(id),
    UNIQUE(credit_id, movement_type)
);
CREATE INDEX idx_credit_movements_user_date
ON credit_movements(user_id, occurred_at DESC);

INSERT OR IGNORE INTO payment_attempts
    (provider_payment_id, order_id, status, provider_updated_at, amount_cents,
     refunded_amount_cents, currency, approved_at)
SELECT provider_payment_id, id, provider_status,
       COALESCE(provider_updated_at, approved_at, updated_at, created_at),
       amount_cents, refunded_amount_cents, 'BRL', approved_at
FROM payment_orders
WHERE provider_payment_id IS NOT NULL;

INSERT OR IGNORE INTO credit_movements
    (id, user_id, order_id, credit_id, movement_type, occurred_at)
SELECT lower(hex(randomblob(16))), user_id, order_id, id, 'granted', created_at
FROM user_credits;
