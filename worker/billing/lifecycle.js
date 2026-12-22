const MERCADO_PAGO_API = "https://api.mercadopago.com";
const MAX_RECONCILIATION_ORDERS = 10;

function toHex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function hashBillingRequestId(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

export async function isWebhookRequestProcessed(db, requestIdHash) {
  const row = await db.prepare(`
    SELECT id FROM payment_status_events WHERE request_id_hash = ? LIMIT 1
  `).bind(requestIdHash).first();
  return Boolean(row);
}

function statusRankSql(statusExpression) {
  return `CASE ${statusExpression}
    WHEN 'pending' THEN 0
    WHEN 'in_process' THEN 1
    WHEN 'authorized' THEN 2
    WHEN 'approved' THEN 3
    WHEN 'in_mediation' THEN 4
    WHEN 'rejected' THEN 5
    WHEN 'cancelled' THEN 5
    WHEN 'refunded' THEN 6
    WHEN 'charged_back' THEN 7
    ELSE 1
  END`;
}

function cents(value) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? Math.round(amount * 100) : null;
}

function validDate(value) {
  if (typeof value !== "string") return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null;
}

export async function applyPaymentSnapshot({
  db,
  payment,
  requestIdHash,
  source = "webhook",
  signatureTimestamp = null,
  now = new Date().toISOString()
}) {
  const paymentId = payment?.id == null ? "" : String(payment.id);
  const orderId = payment?.external_reference;
  const preferenceId = payment?.preference_id;
  const paymentAmount = cents(payment?.transaction_amount);
  const refundedAmount = cents(payment?.transaction_amount_refunded ?? 0);
  const paymentStatus = payment?.status;
  const providerUpdatedAt = validDate(payment?.date_last_updated);

  if (!paymentId || typeof orderId !== "string" || typeof preferenceId !== "string" ||
      typeof paymentStatus !== "string" || paymentAmount === null || refundedAmount === null ||
      !providerUpdatedAt || !requestIdHash || !["webhook", "reconciliation"].includes(source)) {
    return { status: 502, applied: false };
  }

  const order = await db.prepare(`
    SELECT id, user_id, amount_cents, credits, credit_validity_days, provider_preference_id,
           provider_payment_id, created_at
    FROM payment_orders
    WHERE id = ?
    LIMIT 1
  `).bind(orderId).first();
  if (!order) return { status: 200, applied: false };
  if (order.amount_cents !== paymentAmount || order.provider_preference_id !== preferenceId ||
      payment.currency_id !== "BRL" || refundedAmount > paymentAmount) {
    return { status: 400, applied: false };
  }

  if (signatureTimestamp !== null) {
    const createdAt = Date.parse(order.created_at);
    if (!Number.isFinite(createdAt) || signatureTimestamp < createdAt - 5 * 60 * 1000) {
      return { status: 401, applied: false };
    }
  }

  const existingAttempt = await db.prepare(`
    SELECT order_id FROM payment_attempts WHERE provider_payment_id = ? LIMIT 1
  `).bind(paymentId).first();
  if (existingAttempt && existingAttempt.order_id !== orderId) {
    return { status: 400, applied: false };
  }

  const approvedAt = validDate(payment.date_approved);
  const creditExpiresAt = new Date(
    Date.parse(approvedAt || now) + order.credit_validity_days * 24 * 60 * 60 * 1000
  ).toISOString();
  const updatedAt = providerUpdatedAt;
  const attemptsRank = statusRankSql("payment_attempts.status");
  const incomingRank = statusRankSql("excluded.status");
  const canUpdateOrder = `(
    p.provider_payment_id = a.provider_payment_id
    OR (
      p.provider_payment_id IS NULL
      AND (
        a.status IN ('approved', 'in_mediation', 'refunded', 'charged_back')
        OR p.provider_updated_at IS NULL
        OR a.provider_updated_at >= p.provider_updated_at
      )
    )
  )`;

  const statements = [
    db.prepare(`
      INSERT INTO payment_attempts
        (provider_payment_id, order_id, status, status_detail, provider_updated_at,
         amount_cents, refunded_amount_cents, currency, approved_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider_payment_id) DO UPDATE SET
        status = excluded.status,
        status_detail = excluded.status_detail,
        provider_updated_at = excluded.provider_updated_at,
        amount_cents = excluded.amount_cents,
        refunded_amount_cents = excluded.refunded_amount_cents,
        currency = excluded.currency,
        approved_at = excluded.approved_at,
        last_seen_at = excluded.last_seen_at
      WHERE payment_attempts.order_id = excluded.order_id
        AND (
          excluded.provider_updated_at > payment_attempts.provider_updated_at
          OR (
            excluded.provider_updated_at = payment_attempts.provider_updated_at
            AND ${incomingRank} >= ${attemptsRank}
          )
        )
    `).bind(
      paymentId,
      orderId,
      paymentStatus,
      typeof payment.status_detail === "string" ? payment.status_detail : null,
      updatedAt,
      paymentAmount,
      refundedAmount,
      payment.currency_id,
      approvedAt,
      now
    ),
    db.prepare(`
      WITH incoming AS (
        SELECT ? AS payment_id, ? AS order_id, ? AS preference_id,
               ? AS amount_cents, ? AS source, ? AS observed_at,
               ? AS credit_expires_at
      )
      UPDATE payment_orders AS p
      SET provider_payment_id = CASE
            WHEN p.provider_payment_id IS NULL
              AND a.status IN ('approved', 'in_mediation', 'refunded', 'charged_back')
            THEN i.payment_id ELSE p.provider_payment_id END,
          provider_status = CASE WHEN ${canUpdateOrder} THEN a.status ELSE p.provider_status END,
          provider_status_detail = CASE WHEN ${canUpdateOrder} THEN a.status_detail ELSE p.provider_status_detail END,
          provider_updated_at = CASE WHEN ${canUpdateOrder} THEN a.provider_updated_at ELSE p.provider_updated_at END,
          refunded_amount_cents = CASE WHEN ${canUpdateOrder}
            THEN a.refunded_amount_cents ELSE p.refunded_amount_cents END,
          approved_at = CASE WHEN ${canUpdateOrder} AND a.status = 'approved'
            THEN COALESCE(a.approved_at, p.approved_at) ELSE p.approved_at END,
          credit_expires_at = CASE WHEN ${canUpdateOrder} AND a.status = 'approved'
            THEN COALESCE(p.credit_expires_at, i.credit_expires_at) ELSE p.credit_expires_at END,
          status = CASE
            WHEN ${canUpdateOrder} AND a.status = 'approved' THEN 'approved'
            WHEN ${canUpdateOrder}
              AND a.status IN ('refunded', 'charged_back', 'cancelled', 'rejected')
            THEN 'rejected'
            ELSE p.status END,
          updated_at = CURRENT_TIMESTAMP,
          last_reconciled_at = CASE WHEN i.source = 'reconciliation'
            THEN i.observed_at ELSE p.last_reconciled_at END
      FROM incoming i
      JOIN payment_attempts a
        ON a.provider_payment_id = i.payment_id AND a.order_id = i.order_id
      WHERE p.id = i.order_id
        AND p.provider_preference_id = i.preference_id
        AND p.amount_cents = i.amount_cents
    `).bind(paymentId, orderId, preferenceId, paymentAmount, source, now, creditExpiresAt),
    db.prepare(`
      WITH RECURSIVE seq(n) AS (
        SELECT 1 WHERE (
          SELECT credits FROM payment_orders
          WHERE id = ? AND provider_payment_id = ? AND provider_status = 'approved'
            AND refunded_amount_cents < amount_cents
        ) >= 1
        UNION ALL
        SELECT n + 1 FROM seq
        WHERE n < (
          SELECT credits FROM payment_orders
          WHERE id = ? AND provider_payment_id = ? AND provider_status = 'approved'
            AND refunded_amount_cents < amount_cents
        )
      )
      INSERT OR IGNORE INTO user_credits
        (id, order_id, user_id, credit_number, expires_at)
      SELECT lower(hex(randomblob(16))), p.id, p.user_id, seq.n, p.credit_expires_at
      FROM payment_orders p CROSS JOIN seq
      WHERE p.id = ? AND p.provider_payment_id = ?
        AND p.provider_status = 'approved'
        AND p.refunded_amount_cents < p.amount_cents
    `).bind(orderId, paymentId, orderId, paymentId, orderId, paymentId),
    db.prepare(`
      INSERT OR IGNORE INTO credit_movements
        (id, user_id, order_id, credit_id, movement_type, occurred_at)
      SELECT lower(hex(randomblob(16))), c.user_id, c.order_id, c.id, 'granted', c.created_at
      FROM user_credits c
      WHERE c.order_id = ? AND c.revoked_at IS NULL
    `).bind(orderId),
    db.prepare(`
      UPDATE user_credits
      SET revoked_at = COALESCE(revoked_at, ?),
          revocation_reason = COALESCE(revocation_reason, ?),
          reservation_id = NULL,
          reserved_until = NULL
      WHERE order_id = ? AND consumed_at IS NULL AND revoked_at IS NULL
        AND EXISTS (
          SELECT 1 FROM payment_orders p
          WHERE p.id = user_credits.order_id
            AND p.provider_payment_id = ?
            AND (p.provider_status IN ('refunded', 'charged_back', 'cancelled', 'rejected')
              OR p.refunded_amount_cents >= p.amount_cents)
        )
    `).bind(now, paymentStatus, orderId, paymentId),
    db.prepare(`
      INSERT OR IGNORE INTO credit_movements
        (id, user_id, order_id, credit_id, movement_type, reason, occurred_at)
      SELECT lower(hex(randomblob(16))), c.user_id, c.order_id, c.id,
             'revoked', c.revocation_reason, c.revoked_at
      FROM user_credits c
      WHERE c.order_id = ? AND c.revoked_at IS NOT NULL
    `).bind(orderId),
    db.prepare(`
      INSERT OR IGNORE INTO billing_review_cases
        (id, order_id, user_id, provider_payment_id, review_type, affected_credits)
      SELECT lower(hex(randomblob(16))), p.id, p.user_id, ?, 'refund_after_consumption',
             (SELECT COUNT(*) FROM user_credits c
              WHERE c.order_id = p.id AND c.consumed_at IS NOT NULL)
      FROM payment_orders p
      WHERE p.id = ? AND p.provider_payment_id = ?
        AND (p.provider_status IN ('refunded', 'charged_back', 'cancelled', 'rejected')
          OR p.refunded_amount_cents >= p.amount_cents)
        AND EXISTS (
          SELECT 1 FROM user_credits c
          WHERE c.order_id = p.id AND c.consumed_at IS NOT NULL
        )
    `).bind(paymentId, orderId, paymentId),
    db.prepare(`
      INSERT OR IGNORE INTO billing_review_cases
        (id, order_id, user_id, provider_payment_id, review_type)
      SELECT lower(hex(randomblob(16))), p.id, p.user_id, ?, 'payment_in_mediation'
      FROM payment_orders p
      WHERE p.id = ? AND p.provider_payment_id = ?
        AND p.provider_status = 'in_mediation'
    `).bind(paymentId, orderId, paymentId),
    db.prepare(`
      INSERT OR IGNORE INTO billing_review_cases
        (id, order_id, user_id, provider_payment_id, review_type)
      SELECT lower(hex(randomblob(16))), p.id, p.user_id, ?, 'partial_refund'
      FROM payment_orders p
      WHERE p.id = ? AND p.provider_payment_id = ?
        AND p.provider_status = 'approved'
        AND p.refunded_amount_cents > 0
        AND p.refunded_amount_cents < p.amount_cents
    `).bind(paymentId, orderId, paymentId),
    db.prepare(`
      UPDATE billing_review_cases
      SET status = 'resolved', updated_at = CURRENT_TIMESTAMP
      WHERE order_id = ? AND provider_payment_id = ?
        AND review_type = 'payment_in_mediation' AND status = 'open'
        AND EXISTS (
          SELECT 1 FROM payment_orders p
          WHERE p.id = ? AND p.provider_payment_id = ?
            AND p.provider_status = 'approved'
        )
    `).bind(orderId, paymentId, orderId, paymentId),
    db.prepare(`
      INSERT OR IGNORE INTO billing_review_cases
        (id, order_id, user_id, provider_payment_id, review_type)
      SELECT lower(hex(randomblob(16))), p.id, p.user_id, ?, 'duplicate_approved_payment'
      FROM payment_orders p
      JOIN payment_attempts a ON a.order_id = p.id AND a.provider_payment_id = ?
      WHERE p.id = ? AND p.provider_payment_id IS NOT NULL
        AND p.provider_payment_id <> ? AND a.status = 'approved'
    `).bind(paymentId, paymentId, orderId, paymentId),
    db.prepare(`
      INSERT OR IGNORE INTO payment_status_events
        (id, order_id, provider_payment_id, request_id_hash, provider_status,
         provider_status_detail, provider_updated_at, source, applied)
      SELECT ?, p.id, ?, ?, a.status, a.status_detail, a.provider_updated_at, ?,
        CASE WHEN p.provider_payment_id = a.provider_payment_id
          AND p.provider_status = a.status
          AND p.provider_updated_at = a.provider_updated_at THEN 1 ELSE 0 END
      FROM payment_orders p
      JOIN payment_attempts a ON a.order_id = p.id AND a.provider_payment_id = ?
      WHERE p.id = ?
    `).bind(crypto.randomUUID(), paymentId, requestIdHash, source, orderId, paymentId)
  ];

  await db.batch(statements);
  return { status: 200, applied: true, orderId, paymentId };
}

export async function registerChargebackReview(db, orderId, paymentId) {
  const result = await db.prepare(`
    INSERT OR IGNORE INTO billing_review_cases
      (id, order_id, user_id, provider_payment_id, review_type)
    SELECT lower(hex(randomblob(16))), p.id, p.user_id, ?, 'chargeback_notification'
    FROM payment_orders p
    JOIN payment_attempts a ON a.order_id = p.id AND a.provider_payment_id = ?
    WHERE p.id = ?
  `).bind(paymentId, paymentId, orderId).run();
  return (result.meta?.changes || 0) > 0;
}

export async function getBillingAccount(db, userId, now = new Date().toISOString()) {
  const [balanceRow, adminBalanceRow, ordersResult, movementsResult] = await Promise.all([
    db.prepare(`
      SELECT COUNT(*) AS available
      FROM user_credits
      WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL
        AND expires_at > ? AND (reservation_id IS NULL OR reserved_until <= ?)
    `).bind(userId, now, now).first(),
    db.prepare(`
      SELECT COUNT(*) AS available
      FROM admin_credits
      WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL
        AND expires_at > ? AND (reservation_id IS NULL OR reserved_until <= ?)
    `).bind(userId, now, now).first(),
    db.prepare(`
      SELECT p.id, p.plan_id, p.amount_cents, p.credits, p.status,
             p.provider_status, p.provider_status_detail, p.created_at,
             p.approved_at, p.credit_expires_at, p.refunded_amount_cents,
             EXISTS (
               SELECT 1 FROM billing_review_cases r
               WHERE r.order_id = p.id AND r.status = 'open'
             ) AS review_required
      FROM payment_orders p
      WHERE p.user_id = ?
      ORDER BY p.created_at DESC
      LIMIT 50
    `).bind(userId).all(),
    db.prepare(`
      SELECT id, order_id, credit_id, movement_type, reason, occurred_at, expires_at, plan_id
      FROM (
        SELECT m.id, m.order_id, m.credit_id, m.movement_type, m.reason,
               m.occurred_at, c.expires_at, p.plan_id
        FROM credit_movements m
        JOIN user_credits c ON c.id = m.credit_id
        JOIN payment_orders p ON p.id = m.order_id
        WHERE m.user_id = ?
        UNION ALL
        SELECT e.id, e.adjustment_id AS order_id, e.credit_id, e.event_type AS movement_type,
               e.reason, e.occurred_at, c.expires_at, NULL AS plan_id
        FROM admin_credit_events e
        JOIN admin_credits c ON c.id = e.credit_id
        WHERE e.user_id = ?
      )
      ORDER BY occurred_at DESC
      LIMIT 100
    `).bind(userId, userId).all()
  ]);
  return {
    creditsAvailable: Number(balanceRow?.available || 0) +
      Number(adminBalanceRow?.available || 0),
    orders: ordersResult.results || [],
    creditMovements: movementsResult.results || []
  };
}

export async function reconcilePayments({ db, env, fetchImpl = fetch, now = new Date().toISOString() }) {
  if (!db || !env.MP_ACCESS_TOKEN) return { status: 503, checked: 0, updated: 0 };
  const { results = [] } = await db.prepare(`
    SELECT id, provider_payment_id, provider_preference_id
    FROM payment_orders
    WHERE provider_status NOT IN ('refunded', 'charged_back', 'cancelled', 'rejected')
      AND (last_reconciled_at IS NULL
        OR datetime(last_reconciled_at) <= datetime('now', '-10 minutes'))
    ORDER BY COALESCE(last_reconciled_at, created_at) ASC
    LIMIT ?
  `).bind(MAX_RECONCILIATION_ORDERS).all();

  let checked = 0;
  let updated = 0;
  let failed = 0;
  for (const order of results) {
    checked++;
    const path = order.provider_payment_id
      ? `/v1/payments/${encodeURIComponent(order.provider_payment_id)}`
      : `/v1/payments/search?external_reference=${encodeURIComponent(order.id)}&sort=date_created&criteria=desc`;
    let response;
    try {
      response = await fetchImpl(`${MERCADO_PAGO_API}${path}`, {
        headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` },
        signal: AbortSignal.timeout(10000)
      });
    } catch (error) {
      console.error("Falha de rede na reconciliação de pagamento:", error?.name || "erro");
      failed++;
      continue;
    }
    if (!response.ok) {
      console.error("Mercado Pago recusou a reconciliação:", response.status);
      failed++;
      continue;
    }

    let body;
    try {
      body = await response.json();
    } catch {
      console.error("Resposta inválida na reconciliação de pagamento.");
      failed++;
      continue;
    }
    const payments = order.provider_payment_id
      ? [body]
      : Array.isArray(body?.results) ? body.results : [];
    for (const payment of payments) {
      if (payment?.external_reference !== order.id) continue;
      const requestIdHash = await hashBillingRequestId(
        `reconciliation:${payment.id}:${payment.date_last_updated}:${payment.status}`
      );
      const result = await applyPaymentSnapshot({
        db, payment, requestIdHash, source: "reconciliation", now
      });
      if (result.status >= 500) failed++;
      else if (result.applied) updated++;
    }
    await db.prepare(`
      UPDATE payment_orders SET last_reconciled_at = ?
      WHERE id = ?
    `).bind(now, order.id).run();
  }
  return { status: failed ? 502 : 200, checked, updated, failed };
}
