import { consultarPlanoD1 } from "./plans.js";
import { isJsonContentType, readJsonBody } from "../http/json-body.js";
import {
  applyPaymentSnapshot,
  getBillingAccount,
  hashBillingRequestId,
  isWebhookRequestProcessed,
  reconcilePayments,
  registerChargebackReview
} from "./lifecycle.js";

const MERCADO_PAGO_API = "https://api.mercadopago.com";
export { getBillingAccount, reconcilePayments } from "./lifecycle.js";

function isMercadoPagoUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      (url.hostname === "mercadopago.com.br" ||
        url.hostname.endsWith(".mercadopago.com.br") ||
        url.hostname === "mercadopago.com" ||
        url.hostname.endsWith(".mercadopago.com"));
  } catch {
    return false;
  }
}

export async function createPaymentCheckout({ db, env, origin, user, planId, fetchImpl = fetch }) {
  if (env.ENABLE_CHECKOUT !== "true" || !env.MP_ACCESS_TOKEN || !env.MP_WEBHOOK_SECRET || !db) {
    return { status: 503, body: { erro: "O checkout ainda não está configurado." } };
  }
  const plan = await consultarPlanoD1(db, planId);
  if (!plan) return { status: 400, body: { erro: "Pacote inválido." } };
  if (typeof user?.id !== "string" || typeof user?.email !== "string") {
    return { status: 401, body: { erro: "Entre na sua conta para continuar." } };
  }

  const orderId = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO payment_orders
      (id, user_id, plan_id, amount_cents, credits, credit_validity_days, status)
    VALUES (?, ?, ?, ?, ?, ?, 'pending')
  `).bind(
    orderId,
    user.id,
    plan.id,
    plan.priceCents,
    plan.credits,
    plan.creditValidityDays
  ).run();

  const amount = (plan.priceCents / 100).toFixed(2);
  let response;
  try {
    response = await fetchImpl(`${MERCADO_PAGO_API}/checkout/preferences`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        items: [{
          id: plan.id,
          title: `Thiago IA - Pacote ${plan.name} (${plan.credits} créditos)`,
          quantity: 1,
          currency_id: "BRL",
          unit_price: Number(amount)
        }],
        payer: { email: user.email },
        external_reference: orderId,
        metadata: { order_id: orderId, plan_id: plan.id },
        payment_methods: { installments: 12 },
        notification_url: `${origin}/api/billing/webhook`,
        back_urls: {
          success: `${origin}/pagamento.html?order=${orderId}`,
          pending: `${origin}/pagamento.html?order=${orderId}`,
          failure: `${origin}/pagamento.html?order=${orderId}`
        },
        auto_return: "approved"
      }),
      signal: AbortSignal.timeout(15000)
    });
  } catch (error) {
    await db.prepare(`
      UPDATE payment_orders SET status = 'rejected', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'pending'
    `).bind(orderId).run();
    console.error("Falha de conexão com Mercado Pago ao criar checkout:", error?.name || "erro");
    return { status: 502, body: { erro: "Não foi possível iniciar o pagamento. Tente novamente." } };
  }

  if (!response.ok) {
    await db.prepare(`
      UPDATE payment_orders SET status = 'rejected', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'pending'
    `).bind(orderId).run();
    console.error("Mercado Pago recusou a criação do checkout:", response.status);
    return { status: 502, body: { erro: "Não foi possível iniciar o pagamento. Tente novamente." } };
  }

  let preference;
  try {
    preference = await response.json();
  } catch {
    await db.prepare(`
      UPDATE payment_orders SET status = 'rejected', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'pending'
    `).bind(orderId).run();
    return { status: 502, body: { erro: "O provedor retornou uma resposta inválida." } };
  }

  if (typeof preference?.id !== "string" || !isMercadoPagoUrl(preference.init_point)) {
    await db.prepare(`
      UPDATE payment_orders SET status = 'rejected', updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'pending'
    `).bind(orderId).run();
    console.error("Resposta do Mercado Pago sem URL de checkout válida.");
    return { status: 502, body: { erro: "Não foi possível iniciar o pagamento. Tente novamente." } };
  }

  await db.prepare(`
    UPDATE payment_orders
    SET provider_preference_id = ?, checkout_url = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ? AND status = 'pending'
  `).bind(preference.id, preference.init_point, orderId).run();

  return { status: 201, body: { checkoutUrl: preference.init_point, orderId } };
}

export async function verifyMercadoPagoSignature({
  signature,
  requestId,
  dataId,
  secret,
  now = Date.now()
}) {
  if (typeof signature !== "string" || typeof requestId !== "string" ||
      typeof dataId !== "string" || !dataId || typeof secret !== "string" || !secret) return false;

  const parts = Object.fromEntries(signature.split(",").map(part => {
    const separator = part.indexOf("=");
    return separator < 0 ? ["", ""] : [part.slice(0, separator).trim(), part.slice(separator + 1).trim()];
  }));
  if (!/^\d+$/.test(parts.ts || "") || !/^[a-f\d]{64}$/i.test(parts.v1 || "")) return false;
  const timestamp = Number(parts.ts) * 1000;
  if (!Number.isSafeInteger(timestamp) || timestamp > now + 5 * 60 * 1000) return false;

  const manifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${parts.ts};`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(manifest)));
  const expected = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  let difference = expected.length ^ parts.v1.length;
  for (let index = 0; index < expected.length; index++) {
    difference |= expected.charCodeAt(index) ^ (parts.v1.toLowerCase().charCodeAt(index) || 0);
  }
  return difference === 0;
}

export async function processPaymentNotification({ request, env, db, fetchImpl = fetch }) {
  if (!db || !env.MP_ACCESS_TOKEN || !env.MP_WEBHOOK_SECRET) return { status: 503 };
  if (!isJsonContentType(request)) return { status: 415 };
  let notification;
  try { notification = await readJsonBody(request); }
  catch (error) { return { status: error.status || 400 }; }

  const url = new URL(request.url);
  const type = url.searchParams.get("type") || url.searchParams.get("topic") || notification.type;
  const dataId = url.searchParams.get("data.id") || notification.data?.id;
  if (type !== "payment" && type !== "topic_chargebacks_wh") return { status: 200 };
  if ((typeof dataId !== "string" && typeof dataId !== "number") || !/^\d+$/.test(String(dataId))) {
    return { status: 400 };
  }
  const requestId = request.headers.get("x-request-id");
  const validSignature = await verifyMercadoPagoSignature({
    signature: request.headers.get("x-signature"),
    requestId,
    dataId: String(dataId),
    secret: env.MP_WEBHOOK_SECRET
  });
  if (!validSignature) return { status: 401 };

  if (type === "topic_chargebacks_wh") {
    return processChargebackNotification({
      dataId: String(dataId),
      requestId,
      request,
      env,
      db,
      fetchImpl
    });
  }

  const requestIdHash = await hashBillingRequestId(`webhook:${requestId}:${dataId}`);
  if (await isWebhookRequestProcessed(db, requestIdHash)) return { status: 200, duplicate: true };

  let providerResponse;
  try {
    providerResponse = await fetchImpl(`${MERCADO_PAGO_API}/v1/payments/${encodeURIComponent(dataId)}`, {
      headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(10000)
    });
  } catch (error) {
    console.error("Falha ao consultar pagamento Mercado Pago:", error?.name || "erro");
    return { status: 502 };
  }
  if (!providerResponse.ok) {
    console.error("Mercado Pago falhou ao consultar pagamento:", providerResponse.status);
    return { status: 502 };
  }

  let payment;
  try {
    payment = await providerResponse.json();
  } catch {
    return { status: 502 };
  }
  if (String(payment?.id) !== String(dataId)) return { status: 502 };

  const timestamp = Number(
    new URLSearchParams(request.headers.get("x-signature")).get("ts")
  ) * 1000;
  const result = await applyPaymentSnapshot({
    db,
    payment,
    requestIdHash,
    source: "webhook",
    signatureTimestamp: timestamp
  });
  if (result.status !== 200) {
    console.error("Falha ao aplicar estado de pagamento validado:", result.status);
  }
  return result;
}

async function processChargebackNotification({ dataId, requestId, env, db, fetchImpl }) {
  if (!env.MP_SELLER_ID) return { status: 503 };
  const requestIdHash = await hashBillingRequestId(`chargeback:${requestId}:${dataId}`);
  let response;
  try {
    response = await fetchImpl(`${MERCADO_PAGO_API}/v1/chargebacks/${encodeURIComponent(dataId)}`, {
      headers: {
        Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`,
        "X-Caller-Id": env.MP_SELLER_ID
      },
      signal: AbortSignal.timeout(8000)
    });
  } catch (error) {
    console.error("Falha de rede ao consultar contestação:", error?.name || "erro");
    return { status: 502 };
  }
  if (!response.ok) return { status: 502 };

  let chargeback;
  try {
    chargeback = await response.json();
  } catch {
    return { status: 502 };
  }
  if (String(chargeback?.id) !== dataId || !Array.isArray(chargeback.payments) ||
      chargeback.payments.length === 0 || chargeback.payments.length > 10) {
    return { status: 502 };
  }

  const paymentIds = chargeback.payments.map(paymentReference =>
    typeof paymentReference === "object" && paymentReference !== null
      ? String(paymentReference.id ?? "")
      : String(paymentReference)
  );
  if (paymentIds.some(paymentId => !/^\d+$/.test(paymentId))) return { status: 502 };

  let paymentResponses;
  try {
    paymentResponses = await Promise.all(paymentIds.map(async paymentId => ({
      paymentId,
      response: await fetchImpl(
        `${MERCADO_PAGO_API}/v1/payments/${encodeURIComponent(paymentId)}`,
        {
          headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` },
          signal: AbortSignal.timeout(8000)
        }
      )
    })));
  } catch (error) {
    console.error("Falha de rede ao consultar pagamento contestado:", error?.name || "erro");
    return { status: 502 };
  }
  if (paymentResponses.some(({ response }) => !response.ok)) return { status: 502 };

  let payments;
  try {
    payments = await Promise.all(paymentResponses.map(async ({ paymentId, response }) => ({
      paymentId,
      payment: await response.json()
    })));
  } catch {
    return { status: 502 };
  }
  if (payments.some(({ paymentId, payment }) => String(payment?.id) !== paymentId)) {
    return { status: 502 };
  }

  for (const { paymentId, payment } of payments) {
    const paymentRequestHash = await hashBillingRequestId(
      `${requestIdHash}:${paymentId}`
    );
    const result = await applyPaymentSnapshot({
      db, payment, requestIdHash: paymentRequestHash, source: "webhook"
    });
    if (result.status !== 200) return result;
    if (result.orderId) await registerChargebackReview(db, result.orderId, paymentId);
  }
  return { status: 200 };
}

export async function getOrderForUser(db, orderId, userId) {
  if (typeof orderId !== "string" || !/^[0-9a-f-]{36}$/i.test(orderId)) return null;
  return db.prepare(`
    SELECT id, plan_id, amount_cents, credits, status,
           provider_status, provider_status_detail, created_at, approved_at,
           credit_expires_at, refunded_amount_cents,
           EXISTS (
             SELECT 1 FROM billing_review_cases r
             WHERE r.order_id = payment_orders.id AND r.status = 'open'
           ) AS review_required
    FROM payment_orders
    WHERE id = ? AND user_id = ?
    LIMIT 1
  `).bind(orderId, userId).first();
}

export async function getCreditBalance(db, userId, now = new Date().toISOString()) {
  const [purchased, administrative] = await Promise.all([
    db.prepare(`
    SELECT COUNT(*) AS available
    FROM user_credits
    WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      AND (reservation_id IS NULL OR reserved_until <= ?)
    `).bind(userId, now, now).first(),
    db.prepare(`
      SELECT COUNT(*) AS available
      FROM admin_credits
      WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
        AND (reservation_id IS NULL OR reserved_until <= ?)
    `).bind(userId, now, now).first()
  ]);
  return Number(purchased?.available || 0) + Number(administrative?.available || 0);
}

export async function consumeCredit(db, userId, now = new Date().toISOString()) {
  const reservationId = crypto.randomUUID();
  const reservedUntil = new Date(Date.parse(now) + 2 * 60 * 1000).toISOString();
  const row = await db.prepare(`
    UPDATE user_credits
    SET reservation_id = ?, reserved_until = ?
    WHERE id = (
      SELECT id FROM user_credits
      WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
        AND (reservation_id IS NULL OR reserved_until <= ?)
      ORDER BY expires_at, created_at, id
      LIMIT 1
    )
    AND user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      AND (reservation_id IS NULL OR reserved_until <= ?)
    RETURNING id
  `).bind(reservationId, reservedUntil, userId, now, now, userId, now, now).first();
  if (row) return { id: row.id, reservationId, source: "purchase" };
  const administrativeCredit = await db.prepare(`
    UPDATE admin_credits
    SET reservation_id = ?, reserved_until = ?
    WHERE id = (
      SELECT id FROM admin_credits
      WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
        AND (reservation_id IS NULL OR reserved_until <= ?)
      ORDER BY expires_at, created_at, id
      LIMIT 1
    )
    AND user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > ?
      AND (reservation_id IS NULL OR reserved_until <= ?)
    RETURNING id
  `).bind(reservationId, reservedUntil, userId, now, now, userId, now, now).first();
  return administrativeCredit
    ? { id: administrativeCredit.id, reservationId, source: "admin" }
    : null;
}

export async function confirmCredit(
  db, creditId, reservationId, userId, now = new Date().toISOString(), source = "purchase"
) {
  if (source === "admin") {
    const [result] = await db.batch([
      db.prepare(`
        UPDATE admin_credits
        SET consumed_at = ?, reservation_id = NULL, reserved_until = NULL
        WHERE id = ? AND user_id = ? AND reservation_id = ?
          AND consumed_at IS NULL AND reserved_until > ?
        RETURNING id
      `).bind(now, creditId, userId, reservationId, now),
      db.prepare(`
        INSERT INTO admin_credit_events
          (id, credit_id, user_id, event_type, occurred_at)
        SELECT lower(hex(randomblob(16))), id, user_id, 'consumed', consumed_at
        FROM admin_credits
        WHERE id = ? AND user_id = ? AND consumed_at = ?
      `).bind(creditId, userId, now)
    ]);
    return Boolean(result.results?.length);
  }
  const [result] = await db.batch([
    db.prepare(`
    UPDATE user_credits
    SET consumed_at = ?, reservation_id = NULL, reserved_until = NULL
    WHERE id = ? AND user_id = ? AND reservation_id = ?
      AND consumed_at IS NULL AND reserved_until > ?
    RETURNING id
    `).bind(now, creditId, userId, reservationId, now),
    db.prepare(`
      INSERT OR IGNORE INTO credit_movements
        (id, user_id, order_id, credit_id, movement_type, occurred_at)
      SELECT lower(hex(randomblob(16))), user_id, order_id, id, 'consumed', consumed_at
      FROM user_credits
      WHERE id = ? AND user_id = ? AND consumed_at = ?
    `).bind(creditId, userId, now)
  ]);
  return Boolean(result.results?.length);
}

export async function refundCredit(db, creditId, reservationId, userId, source = "purchase") {
  if (!creditId || !reservationId) return;
  if (source === "admin") {
    await db.prepare(`
      UPDATE admin_credits
      SET reservation_id = NULL, reserved_until = NULL
      WHERE id = ? AND user_id = ? AND reservation_id = ? AND consumed_at IS NULL
    `).bind(creditId, userId, reservationId).run();
    return;
  }
  await db.prepare(`
    UPDATE user_credits
    SET reservation_id = NULL, reserved_until = NULL
    WHERE id = ? AND user_id = ? AND reservation_id = ? AND consumed_at IS NULL
  `).bind(creditId, userId, reservationId).run();
}
