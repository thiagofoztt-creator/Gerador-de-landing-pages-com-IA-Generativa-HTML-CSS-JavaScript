-- Dados ficticios para D1 local; nunca executar em banco remoto.
PRAGMA foreign_keys = ON;

INSERT INTO users (id, email, display_name)
VALUES ('billing-ci-user', 'billing-ci@example.test', 'Cliente de teste');

INSERT INTO payment_orders
  (id, user_id, plan_id, amount_cents, credits, credit_validity_days,
   provider_preference_id, status, provider_status, approved_at, credit_expires_at)
VALUES
  ('billing-ci-order-1', 'usuario-ci-001', 'inicial', 3000, 10, 30,
   'billing-ci-preference-1', 'approved', 'approved',
   '2099-12-01T00:00:00.000Z', '2100-01-01T00:00:00.000Z'),
  ('billing-ci-order-2', 'billing-ci-user', 'profissional', 6000, 40, 30,
   'billing-ci-preference-2', 'approved', 'approved',
   '2099-12-01T00:00:00.000Z', '2100-01-01T00:00:00.000Z');

WITH RECURSIVE credits(number) AS (
  SELECT 1
  UNION ALL
  SELECT number + 1 FROM credits WHERE number < 10
)
INSERT INTO user_credits (id, order_id, user_id, credit_number, expires_at)
SELECT printf('billing-ci-credit-1-%02d', number), 'billing-ci-order-1',
       'usuario-ci-001', number, '2100-01-01T00:00:00.000Z'
FROM credits;

WITH RECURSIVE credits(number) AS (
  SELECT 1
  UNION ALL
  SELECT number + 1 FROM credits WHERE number < 40
)
INSERT INTO user_credits (id, order_id, user_id, credit_number, expires_at)
SELECT printf('billing-ci-credit-2-%02d', number), 'billing-ci-order-2',
       'billing-ci-user', number, '2100-01-01T00:00:00.000Z'
FROM credits;

INSERT INTO credit_movements
  (id, user_id, order_id, credit_id, movement_type, occurred_at)
SELECT lower(hex(randomblob(16))), user_id, order_id, id, 'granted', created_at
FROM user_credits;

UPDATE user_credits
SET consumed_at = CURRENT_TIMESTAMP
WHERE id = 'billing-ci-credit-1-01';

INSERT INTO credit_movements
  (id, user_id, order_id, credit_id, movement_type, occurred_at)
SELECT lower(hex(randomblob(16))), user_id, order_id, id, 'consumed', consumed_at
FROM user_credits
WHERE id = 'billing-ci-credit-1-01';
