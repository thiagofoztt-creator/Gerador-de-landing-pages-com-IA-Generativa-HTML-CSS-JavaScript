ALTER TABLE users ADD COLUMN account_status TEXT NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active', 'blocked'));
ALTER TABLE users ADD COLUMN blocked_reason TEXT;
ALTER TABLE billing_review_cases ADD COLUMN resolution_note TEXT;
ALTER TABLE billing_review_cases ADD COLUMN resolved_by TEXT;

CREATE TABLE admin_roles (
    user_id TEXT PRIMARY KEY,
    role TEXT NOT NULL CHECK (role IN ('admin', 'billing', 'support', 'analyst')),
    created_by TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (created_by) REFERENCES users(id)
);
CREATE TRIGGER admin_prevent_last_active_block
BEFORE UPDATE OF account_status ON users
WHEN NEW.account_status = 'blocked'
  AND EXISTS (SELECT 1 FROM admin_roles WHERE user_id = OLD.id AND role = 'admin')
  AND (
    SELECT COUNT(*) FROM users u
    JOIN admin_roles r ON r.user_id = u.id
    WHERE r.role = 'admin' AND u.account_status = 'active'
  ) <= 1
BEGIN
    SELECT RAISE(ABORT, 'cannot_block_last_active_admin');
END;

CREATE TABLE admin_audit_log (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
);
CREATE INDEX idx_admin_audit_created ON admin_audit_log(created_at DESC);
CREATE TRIGGER admin_audit_log_no_update
BEFORE UPDATE ON admin_audit_log
BEGIN
    SELECT RAISE(ABORT, 'admin_audit_log_is_append_only');
END;
CREATE TRIGGER admin_audit_log_no_delete
BEFORE DELETE ON admin_audit_log
BEGIN
    SELECT RAISE(ABORT, 'admin_audit_log_is_append_only');
END;

CREATE TABLE admin_credit_adjustments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    delta INTEGER NOT NULL CHECK (delta <> 0 AND delta BETWEEN -1000 AND 1000),
    credit_validity_days INTEGER NOT NULL DEFAULT 30 CHECK (credit_validity_days BETWEEN 1 AND 3650),
    reason TEXT NOT NULL CHECK (length(reason) BETWEEN 10 AND 500),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
);
CREATE INDEX idx_admin_credit_adjustments_user ON admin_credit_adjustments(user_id, created_at DESC);
CREATE TRIGGER admin_credit_adjustments_validate
BEFORE INSERT ON admin_credit_adjustments
WHEN NEW.delta < 0 AND (
    (SELECT COUNT(*) FROM user_credits
      WHERE user_id = NEW.user_id AND consumed_at IS NULL AND revoked_at IS NULL
        AND datetime(expires_at) > CURRENT_TIMESTAMP
        AND (reservation_id IS NULL OR reserved_until <= CURRENT_TIMESTAMP))
    +
    (SELECT COUNT(*) FROM admin_credits
      WHERE user_id = NEW.user_id AND consumed_at IS NULL AND revoked_at IS NULL
        AND datetime(expires_at) > CURRENT_TIMESTAMP
        AND (reservation_id IS NULL OR reserved_until <= CURRENT_TIMESTAMP))
) < -NEW.delta
BEGIN
    SELECT RAISE(ABORT, 'insufficient_available_credits');
END;
CREATE TRIGGER admin_credit_adjustments_revoke
AFTER INSERT ON admin_credit_adjustments
WHEN NEW.delta < 0
BEGIN
    UPDATE user_credits
    SET revoked_at = NEW.created_at,
        revocation_reason = 'admin_adjustment:' || NEW.id,
        reservation_id = NULL,
        reserved_until = NULL
    WHERE id IN (
        SELECT id FROM user_credits
        WHERE user_id = NEW.user_id AND consumed_at IS NULL AND revoked_at IS NULL
          AND datetime(expires_at) > CURRENT_TIMESTAMP
          AND (reservation_id IS NULL OR reserved_until <= CURRENT_TIMESTAMP)
        ORDER BY expires_at, created_at, id
        LIMIT -NEW.delta
    );
    INSERT OR IGNORE INTO credit_movements
        (id, user_id, order_id, credit_id, movement_type, reason, occurred_at)
    SELECT lower(hex(randomblob(16))), user_id, order_id, id, 'revoked',
           'Ajuste administrativo', revoked_at
    FROM user_credits
    WHERE user_id = NEW.user_id
      AND revocation_reason = 'admin_adjustment:' || NEW.id;

    UPDATE admin_credits
    SET revoked_at = NEW.created_at,
        revocation_reason = 'admin_adjustment:' || NEW.id,
        reservation_id = NULL,
        reserved_until = NULL
    WHERE id IN (
        SELECT id FROM admin_credits
        WHERE user_id = NEW.user_id AND consumed_at IS NULL AND revoked_at IS NULL
          AND datetime(expires_at) > CURRENT_TIMESTAMP
          AND (reservation_id IS NULL OR reserved_until <= CURRENT_TIMESTAMP)
        ORDER BY expires_at, created_at, id
        LIMIT MAX(0, -NEW.delta - (
            SELECT COUNT(*) FROM user_credits
            WHERE user_id = NEW.user_id
              AND revocation_reason = 'admin_adjustment:' || NEW.id
        ))
    );
    INSERT INTO admin_credit_events
        (id, credit_id, user_id, actor_user_id, adjustment_id, event_type, reason, occurred_at)
    SELECT lower(hex(randomblob(16))), id, user_id, NEW.actor_user_id, NEW.id,
           'revoked', 'Ajuste administrativo', revoked_at
    FROM admin_credits
    WHERE user_id = NEW.user_id
      AND revocation_reason = 'admin_adjustment:' || NEW.id;
END;
CREATE TRIGGER admin_credit_adjustments_no_update
BEFORE UPDATE ON admin_credit_adjustments
BEGIN
    SELECT RAISE(ABORT, 'admin_credit_adjustments_are_append_only');
END;
CREATE TRIGGER admin_credit_adjustments_no_delete
BEFORE DELETE ON admin_credit_adjustments
BEGIN
    SELECT RAISE(ABORT, 'admin_credit_adjustments_are_append_only');
END;

CREATE TABLE admin_credits (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    adjustment_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    reservation_id TEXT,
    reserved_until TEXT,
    revoked_at TEXT,
    revocation_reason TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (adjustment_id) REFERENCES admin_credit_adjustments(id)
);
CREATE INDEX idx_admin_credits_available
ON admin_credits(user_id, expires_at, consumed_at, revoked_at);

CREATE TABLE admin_credit_events (
    id TEXT PRIMARY KEY,
    credit_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    actor_user_id TEXT,
    adjustment_id TEXT,
    event_type TEXT NOT NULL CHECK (event_type IN ('granted', 'consumed', 'revoked')),
    reason TEXT,
    occurred_at TEXT NOT NULL,
    FOREIGN KEY (credit_id) REFERENCES admin_credits(id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (actor_user_id) REFERENCES users(id),
    FOREIGN KEY (adjustment_id) REFERENCES admin_credit_adjustments(id)
);
CREATE INDEX idx_admin_credit_events_user_date
ON admin_credit_events(user_id, occurred_at DESC);
CREATE TRIGGER admin_credit_events_no_update
BEFORE UPDATE ON admin_credit_events
BEGIN
    SELECT RAISE(ABORT, 'admin_credit_events_are_append_only');
END;
CREATE TRIGGER admin_credit_events_no_delete
BEFORE DELETE ON admin_credit_events
BEGIN
    SELECT RAISE(ABORT, 'admin_credit_events_are_append_only');
END;

CREATE TABLE billing_plans (
    plan_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    price_cents INTEGER NOT NULL CHECK (price_cents > 0),
    credits INTEGER NOT NULL CHECK (credits > 0),
    credit_validity_days INTEGER NOT NULL CHECK (credit_validity_days BETWEEN 1 AND 3650),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    updated_by TEXT,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (updated_by) REFERENCES users(id)
);
INSERT INTO billing_plans
    (plan_id, name, price_cents, credits, credit_validity_days)
VALUES
    ('inicial', 'Inicial', 3000, 10, 30),
    ('profissional', 'Profissional', 6000, 40, 30),
    ('agencia', 'Agencia', 16000, 100, 30);

CREATE TABLE admin_webhook_events (
    id TEXT PRIMARY KEY,
    request_id_hash TEXT NOT NULL,
    data_id_hash TEXT,
    topic TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('processed', 'ignored', 'failed')),
    http_status INTEGER NOT NULL,
    received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_admin_webhook_events_received
ON admin_webhook_events(received_at DESC);

CREATE TABLE gemini_usage_events (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    model TEXT NOT NULL,
    input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
    output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
    http_status INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX idx_gemini_usage_created ON gemini_usage_events(created_at DESC);

CREATE TRIGGER credit_movements_no_update
BEFORE UPDATE ON credit_movements
BEGIN
    SELECT RAISE(ABORT, 'credit_movements_are_append_only');
END;
CREATE TRIGGER credit_movements_no_delete
BEFORE DELETE ON credit_movements
BEGIN
    SELECT RAISE(ABORT, 'credit_movements_are_append_only');
END;
CREATE TRIGGER payment_status_events_no_update
BEFORE UPDATE ON payment_status_events
BEGIN
    SELECT RAISE(ABORT, 'payment_status_events_are_append_only');
END;
CREATE TRIGGER payment_status_events_no_delete
BEFORE DELETE ON payment_status_events
BEGIN
    SELECT RAISE(ABORT, 'payment_status_events_are_append_only');
END;

CREATE TRIGGER admin_roles_prevent_last_admin_demotion
BEFORE UPDATE OF role ON admin_roles
WHEN OLD.role = 'admin' AND NEW.role <> 'admin'
  AND EXISTS (
    SELECT 1 FROM users
    WHERE id = OLD.user_id AND account_status = 'active'
  )
  AND (
    SELECT COUNT(*) FROM admin_roles r
    JOIN users u ON u.id = r.user_id
    WHERE r.role = 'admin' AND u.account_status = 'active'
  ) <= 1
BEGIN
    SELECT RAISE(ABORT, 'cannot_remove_last_active_admin');
END;

CREATE TRIGGER admin_roles_prevent_last_admin_removal
BEFORE DELETE ON admin_roles
WHEN OLD.role = 'admin'
  AND EXISTS (
    SELECT 1 FROM users
    WHERE id = OLD.user_id AND account_status = 'active'
  )
  AND (
    SELECT COUNT(*) FROM admin_roles r
    JOIN users u ON u.id = r.user_id
    WHERE r.role = 'admin' AND u.account_status = 'active'
  ) <= 1
BEGIN
    SELECT RAISE(ABORT, 'cannot_remove_last_active_admin');
END;
