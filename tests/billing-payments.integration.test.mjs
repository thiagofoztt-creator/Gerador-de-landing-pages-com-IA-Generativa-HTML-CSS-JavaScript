import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import { createSession } from "../worker/auth/session.js";
import worker from "../worker/index.js";
import {
  consumeCredit,
  confirmCredit,
  createPaymentCheckout,
  getCreditBalance,
  getOrderForUser,
  refundCredit,
  verifyMercadoPagoSignature
} from "../worker/billing/payments.js";
import {
  applyPaymentSnapshot,
  hashBillingRequestId,
  reconcilePayments
} from "../worker/billing/lifecycle.js";
import { recordGeminiUsage, recordWebhookDelivery } from "../worker/admin/telemetry.js";

const BASE = "https://billing-test.example";
const SECRET = "webhook-secret-test";
const MP_ENV = {
  ENABLE_CHECKOUT: "true",
  MP_ACCESS_TOKEN: "access-token-test",
  MP_WEBHOOK_SECRET: SECRET,
  AUTH_RATE_LIMIT: { limit: async () => ({ success: true }) }
};

async function setupSchema() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, display_name TEXT,
      account_status TEXT NOT NULL DEFAULT 'active', blocked_reason TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS user_sessions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, expires_at TEXT NOT NULL,
      revoked_at TEXT, FOREIGN KEY (user_id) REFERENCES users(id)
    )`,
    `CREATE TABLE IF NOT EXISTS payment_orders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, plan_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL, credits INTEGER NOT NULL,
      credit_validity_days INTEGER NOT NULL DEFAULT 30 CHECK (credit_validity_days > 0),
      provider_preference_id TEXT, provider_payment_id TEXT UNIQUE,
      checkout_url TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      approved_at TEXT, credit_expires_at TEXT,
      provider_status TEXT NOT NULL DEFAULT 'pending',
      provider_status_detail TEXT, provider_updated_at TEXT,
      last_reconciled_at TEXT,
      refunded_amount_cents INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`,
    `CREATE TABLE IF NOT EXISTS user_credits (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL, user_id TEXT NOT NULL,
      credit_number INTEGER NOT NULL, expires_at TEXT NOT NULL,
      consumed_at TEXT, reservation_id TEXT, reserved_until TEXT,
      revoked_at TEXT, revocation_reason TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(order_id, credit_number),
      FOREIGN KEY (order_id) REFERENCES payment_orders(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`,
    `CREATE TABLE IF NOT EXISTS payment_attempts (
      provider_payment_id TEXT PRIMARY KEY, order_id TEXT NOT NULL,
      status TEXT NOT NULL, status_detail TEXT, provider_updated_at TEXT NOT NULL,
      amount_cents INTEGER NOT NULL, refunded_amount_cents INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL, approved_at TEXT, last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (order_id) REFERENCES payment_orders(id)
    )`,
    `CREATE TABLE IF NOT EXISTS payment_status_events (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL, provider_payment_id TEXT NOT NULL,
      request_id_hash TEXT NOT NULL UNIQUE, provider_status TEXT NOT NULL,
      provider_status_detail TEXT, provider_updated_at TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('webhook', 'reconciliation')),
      applied INTEGER NOT NULL CHECK (applied IN (0, 1)),
      received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(provider_payment_id, provider_updated_at, provider_status),
      FOREIGN KEY (order_id) REFERENCES payment_orders(id)
    )`,
    `CREATE TABLE IF NOT EXISTS billing_review_cases (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL, user_id TEXT NOT NULL,
      provider_payment_id TEXT, review_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
      resolution_note TEXT, resolved_by TEXT,
      affected_credits INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(order_id, provider_payment_id, review_type),
      FOREIGN KEY (order_id) REFERENCES payment_orders(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`,
    `CREATE TABLE IF NOT EXISTS credit_movements (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, order_id TEXT NOT NULL,
      credit_id TEXT NOT NULL,
      movement_type TEXT NOT NULL CHECK (movement_type IN ('granted', 'consumed', 'revoked')),
      reason TEXT, occurred_at TEXT NOT NULL,
      UNIQUE(credit_id, movement_type),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (order_id) REFERENCES payment_orders(id),
      FOREIGN KEY (credit_id) REFERENCES user_credits(id)
    )`,
    `CREATE TABLE IF NOT EXISTS admin_roles (
      user_id TEXT PRIMARY KEY, role TEXT NOT NULL, created_by TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )`,
    `CREATE TABLE IF NOT EXISTS admin_audit_log (
      id TEXT PRIMARY KEY, actor_user_id TEXT NOT NULL, action TEXT NOT NULL,
      target_type TEXT NOT NULL, target_id TEXT, details_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (actor_user_id) REFERENCES users(id)
    )`,
    `CREATE TABLE IF NOT EXISTS admin_credit_adjustments (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, actor_user_id TEXT NOT NULL,
      delta INTEGER NOT NULL, credit_validity_days INTEGER NOT NULL DEFAULT 30,
      reason TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (actor_user_id) REFERENCES users(id)
    )`,
    `CREATE TABLE IF NOT EXISTS admin_credits (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, adjustment_id TEXT NOT NULL,
      expires_at TEXT NOT NULL, consumed_at TEXT, reservation_id TEXT, reserved_until TEXT,
      revoked_at TEXT, revocation_reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (adjustment_id) REFERENCES admin_credit_adjustments(id)
    )`,
    `CREATE TABLE IF NOT EXISTS admin_credit_events (
      id TEXT PRIMARY KEY, credit_id TEXT NOT NULL, user_id TEXT NOT NULL,
      actor_user_id TEXT, adjustment_id TEXT, event_type TEXT NOT NULL, reason TEXT,
      occurred_at TEXT NOT NULL,
      FOREIGN KEY (credit_id) REFERENCES admin_credits(id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (adjustment_id) REFERENCES admin_credit_adjustments(id)
    )`,
    `CREATE TABLE IF NOT EXISTS billing_plans (
      plan_id TEXT PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL,
      credits INTEGER NOT NULL, credit_validity_days INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1, updated_by TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS admin_webhook_events (
      id TEXT PRIMARY KEY, request_id_hash TEXT NOT NULL, data_id_hash TEXT,
      topic TEXT NOT NULL, outcome TEXT NOT NULL, http_status INTEGER NOT NULL,
      received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS gemini_usage_events (
      id TEXT PRIMARY KEY, user_id TEXT, model TEXT NOT NULL,
      input_tokens INTEGER, output_tokens INTEGER, http_status INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`
  ];
  for (const sql of statements) await env.DB.prepare(sql).run();
  await env.DB.prepare(`
    CREATE TRIGGER IF NOT EXISTS admin_credit_adjustments_validate_test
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
    END
  `).run();
  await env.DB.prepare(`
    CREATE TRIGGER IF NOT EXISTS admin_credit_adjustments_revoke_test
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
    END
  `).run();
  await env.DB.prepare(`
    CREATE TRIGGER IF NOT EXISTS admin_roles_prevent_last_admin_demotion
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
    END
  `).run();
  await env.DB.prepare(`
    CREATE TRIGGER IF NOT EXISTS admin_roles_prevent_last_admin_removal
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
    END
  `).run();
  for (const plan of [
    ["inicial", "Inicial", 3000, 10, 30],
    ["profissional", "Profissional", 6000, 40, 30],
    ["agencia", "Agencia", 16000, 100, 30]
  ]) {
    await env.DB.prepare(`
      INSERT OR IGNORE INTO billing_plans
        (plan_id, name, price_cents, credits, credit_validity_days)
      VALUES (?, ?, ?, ?, ?)
    `).bind(...plan).run();
  }
}

async function createUser() {
  const id = crypto.randomUUID();
  const email = `${id}@example.test`;
  await env.DB.prepare("INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)")
    .bind(id, email, "Comprador teste").run();
  const session = await createSession(env.DB, id);
  return { id, email, cookie: session.cookie.split(";")[0] };
}

function request(path, method, body, headers = {}) {
  return new Request(`${BASE}${path}`, {
    method,
    headers: {
      Origin: BASE,
      "Content-Type": "application/json",
      "CF-Connecting-IP": "192.0.2.42",
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

async function webhookSignature(
  dataId,
  requestId = "request-123",
  timestamp = String(Math.floor(Date.now() / 1000))
) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const manifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${timestamp};`;
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(manifest)));
  const digest = Array.from(signature, byte => byte.toString(16).padStart(2, "0")).join("");
  return `ts=${timestamp},v1=${digest}`;
}

async function createPendingOrder(userId, options = {}) {
  const id = crypto.randomUUID();
  await env.DB.prepare(`
    INSERT INTO payment_orders
      (id, user_id, plan_id, amount_cents, credits, provider_preference_id, status)
    VALUES (?, ?, 'inicial', 3000, 10, ?, 'pending')
  `).bind(id, userId, options.preferenceId || `preference-${id}`).run();
  return { id, preferenceId: options.preferenceId || `preference-${id}` };
}

async function notifyPayment(order, payment, requestId) {
  const paymentId = String(payment.id);
  const signature = await webhookSignature(paymentId, requestId);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(payment)));
  return worker.fetch(
    request(`/api/billing/webhook?type=payment&data.id=${paymentId}`, "POST", {
      type: "payment",
      data: { id: paymentId }
    }, { "x-request-id": requestId, "x-signature": signature }),
    { ...MP_ENV, DB: env.DB }
  );
}

async function notifySignedPayment(paymentId, requestId, fetchImpl, envOverrides = {}) {
  const signature = await webhookSignature(paymentId, requestId);
  vi.stubGlobal("fetch", fetchImpl);
  return worker.fetch(
    request(`/api/billing/webhook?type=payment&data.id=${paymentId}`, "POST", {
      type: "payment",
      data: { id: paymentId }
    }, { "x-request-id": requestId, "x-signature": signature }),
    {
      ...MP_ENV,
      DB: env.DB,
      ...envOverrides
    }
  );
}

async function notifyChargeback(dataId, requestId, fetchImpl, envOverrides = {}) {
  const signature = await webhookSignature(dataId, requestId);
  vi.stubGlobal("fetch", fetchImpl);
  return worker.fetch(
    request(`/api/billing/webhook?type=topic_chargebacks_wh&data.id=${dataId}`, "POST", {
      type: "topic_chargebacks_wh",
      data: { id: dataId }
    }, { "x-request-id": requestId, "x-signature": signature }),
    {
      ...MP_ENV,
      DB: env.DB,
      MP_SELLER_ID: "seller-id-test",
      ...envOverrides
    }
  );
}

beforeAll(setupSchema);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Checkout Mercado Pago e créditos avulsos", () => {
  it("persiste telemetria minimizada e faz hash de identificadores de webhook", async () => {
    const requestId = "synthetic-request-telemetry";
    await recordGeminiUsage(env.DB, {
      userId: null,
      model: "m".repeat(120),
      inputTokens: 0,
      outputTokens: -1,
      httpStatus: 200
    });
    const usage = await env.DB.prepare(`
      SELECT model, input_tokens, output_tokens FROM gemini_usage_events
      WHERE model LIKE 'mmmm%' ORDER BY created_at DESC LIMIT 1
    `).first();
    expect(usage.model).toHaveLength(100);
    expect(usage.input_tokens).toBe(0);
    expect(usage.output_tokens).toBeNull();

    await recordWebhookDelivery(env.DB, new Request(
      `${BASE}/api/billing/webhook?type=payment&data.id=123456789`,
      { headers: { "x-request-id": requestId } }
    ), 200);
    const delivery = await env.DB.prepare(`
      SELECT request_id_hash, data_id_hash, topic, outcome
      FROM admin_webhook_events WHERE request_id_hash = ?
    `).bind(await hashBillingRequestId(requestId)).first();
    expect(delivery.topic).toBe("payment");
    expect(delivery.outcome).toBe("processed");
    expect(delivery.request_id_hash).not.toContain(requestId);
    expect(delivery.data_id_hash).not.toContain("123456789");

    const unknownRequestId = "synthetic-unknown-request";
    await recordWebhookDelivery(env.DB, new Request(
      `${BASE}/api/billing/webhook?type=untrusted&data.id=`,
      { headers: { "x-request-id": unknownRequestId } }
    ), 500);
    const unknownDelivery = await env.DB.prepare(`
      SELECT data_id_hash, topic, outcome, http_status
      FROM admin_webhook_events WHERE request_id_hash = ?
    `).bind(await hashBillingRequestId(unknownRequestId)).first();
    expect(unknownDelivery).toMatchObject({
      data_id_hash: null, topic: "unknown", outcome: "failed", http_status: 500
    });
  });

  it("ignora telemetria inválida e não propaga falhas de persistência", async () => {
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    await recordGeminiUsage(null, { model: "x", httpStatus: 200 });
    await recordGeminiUsage(env.DB, { model: "", httpStatus: "200" });
    const brokenDb = {
      prepare: () => ({ bind: () => ({ run: async () => { throw new Error("sensitive"); } }) })
    };
    await recordGeminiUsage(brokenDb, {
      model: "gemini-test", inputTokens: 1.5, outputTokens: 2, httpStatus: 503
    });
    await recordWebhookDelivery(brokenDb, new Request(`${BASE}/webhook`), 200);
    expect(logger).toHaveBeenCalledTimes(2);
  });

  it("consulta webhooks administrativos com RBAC, paginação e fingerprints minimizados", async () => {
    const analyst = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'analyst')")
      .bind(analyst.id).run();
    await recordWebhookDelivery(env.DB, new Request(
      `${BASE}/api/billing/webhook?type=payment&data.id=synthetic-payment-one`,
      { headers: { "x-request-id": "synthetic-webhook-one" } }
    ), 200);
    await recordWebhookDelivery(env.DB, new Request(
      `${BASE}/api/billing/webhook?type=unknown&data.id=synthetic-payment-two`,
      { headers: { "x-request-id": "synthetic-webhook-two" } }
    ), 500);

    const pageOne = await worker.fetch(request(
      "/api/admin/webhooks?page=1&limit=1", "GET", undefined, { Cookie: analyst.cookie }
    ), { ...MP_ENV, DB: env.DB });
    const first = await pageOne.json();
    expect(pageOne.status).toBe(200);
    expect(first.events).toHaveLength(1);
    expect(first.failed).toBeGreaterThanOrEqual(1);
    expect(first.events[0]).toHaveProperty("requestFingerprint");
    expect(first.events[0]).not.toHaveProperty("requestId");
    expect(JSON.stringify(first)).not.toContain("synthetic-webhook");

    const pageTwo = await worker.fetch(request(
      "/api/admin/webhooks?page=2&limit=1", "GET", undefined, { Cookie: analyst.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect((await pageTwo.json()).events).toHaveLength(1);

    for (const query of ["?page=0", "?page=1.5", "?limit=0", "?limit=101"]) {
      const invalid = await worker.fetch(request(
        `/api/admin/webhooks${query}`, "GET", undefined, { Cookie: analyst.cookie }
      ), { ...MP_ENV, DB: env.DB });
      expect(invalid.status).toBe(400);
      expect((await invalid.json()).erro).toBe("Paginação inválida.");
    }

    const wrongMethod = await worker.fetch(request(
      "/api/admin/webhooks", "POST", {}, { Cookie: analyst.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(wrongMethod.status).toBe(404);
  });

  it("nega telemetria administrativa a cliente e retorna erro neutro em falha D1", async () => {
    const user = await createUser();
    const denied = await worker.fetch(request(
      "/api/admin/webhooks", "GET", undefined, { Cookie: user.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(denied.status).toBe(403);

    const admin = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'analyst')")
      .bind(admin.id).run();
    const brokenDb = {
      prepare(sql) {
        if (sql.includes("FROM admin_webhook_events")) {
          throw new Error("sensitive database detail");
        }
        return env.DB.prepare(sql);
      }
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await worker.fetch(request(
      "/api/admin/webhooks", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: brokenDb });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({
      erro: "Operação administrativa temporariamente indisponível."
    });
    expect(log).toHaveBeenCalledWith(
      "Falha na API administrativa:",
      "Error"
    );
  });

  it("cria preferência somente com preço e pacote definidos no servidor", async () => {
    const user = await createUser();
    const fetchMock = vi.fn(async (_url, options) => {
      const body = JSON.parse(options.body);
      expect(body.items[0].unit_price).toBe(60);
      expect(body.items[0].quantity).toBe(1);
      expect(body.payment_methods.installments).toBe(12);
      expect(body.payer.email).toBe(user.email);
      expect(body.external_reference).toMatch(/^[0-9a-f-]{36}$/i);
      return Response.json({
        id: "pref-123",
        init_point: "https://www.mercadopago.com.br/checkout/v1/redirect?order_id=123"
      });
    });

    vi.stubGlobal("fetch", fetchMock);
    const response = await worker.fetch(request("/api/billing/checkout", "POST", {
      planId: "profissional",
      amountCents: 1,
      credits: 9999
    }, { Cookie: user.cookie }), { ...MP_ENV, DB: env.DB });

    expect(response.status).toBe(201);
    expect((await response.json()).checkoutUrl).toContain("mercadopago.com.br");
    const order = await env.DB.prepare(`
      SELECT amount_cents, credits, credit_validity_days, provider_preference_id FROM payment_orders
      WHERE provider_preference_id = 'pref-123'
    `).first();
    expect(order).toEqual({
      amount_cents: 6000,
      credits: 40,
      credit_validity_days: 30,
      provider_preference_id: "pref-123"
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });

  it("falha fechado quando checkout não tem configuração, pacote ou usuário válido", async () => {
    const user = await createUser();
    const configured = {
      ENABLE_CHECKOUT: "true",
      MP_ACCESS_TOKEN: "synthetic-token",
      MP_WEBHOOK_SECRET: "synthetic-webhook-secret"
    };
    for (const options of [
      { ENABLE_CHECKOUT: "false" },
      { MP_ACCESS_TOKEN: "" },
      { MP_WEBHOOK_SECRET: "" },
      { DB: null }
    ]) {
      const result = await createPaymentCheckout({
        db: options.DB === null ? null : env.DB,
        env: { ...configured, ...options },
        origin: BASE,
        user,
        planId: "inicial",
        fetchImpl: vi.fn()
      });
      expect(result.status).toBe(503);
    }

    const unknownPlan = await createPaymentCheckout({
      db: env.DB,
      env: configured,
      origin: BASE,
      user,
      planId: "not-a-plan",
      fetchImpl: vi.fn()
    });
    expect(unknownPlan.status).toBe(400);

    const invalidUser = await createPaymentCheckout({
      db: env.DB,
      env: configured,
      origin: BASE,
      user: { id: 123, email: user.email },
      planId: "inicial",
      fetchImpl: vi.fn()
    });
    expect(invalidUser.status).toBe(401);
  });

  it("impede checkout para conta bloqueada sem consultar o provedor", async () => {
    const user = await createUser();
    await env.DB.prepare("UPDATE users SET account_status = 'blocked' WHERE id = ?")
      .bind(user.id).run();
    const provider = vi.fn();
    vi.stubGlobal("fetch", provider);

    const response = await worker.fetch(request(
      "/api/billing/checkout", "POST", { planId: "inicial" }, { Cookie: user.cookie }
    ), { ...MP_ENV, DB: env.DB });

    expect(response.status).toBe(401);
    expect(provider).not.toHaveBeenCalled();
    expect(await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM payment_orders WHERE user_id = ?"
    ).bind(user.id).first()).toMatchObject({ count: 0 });
  });

  it("nega contas ausentes, bloqueadas e sessões expiradas e reporta revogação não confirmada", async () => {
    const user = await createUser();
    const missingUserDb = {
      prepare: sql => sql.includes("FROM users")
        ? { bind: () => ({ first: async () => null }) }
        : env.DB.prepare(sql)
    };
    const missingUser = await worker.fetch(request(
      "/api/auth/me", "GET", undefined, { Cookie: user.cookie }
    ), { ...MP_ENV, DB: missingUserDb });
    expect(missingUser.status).toBe(401);

    await env.DB.prepare("UPDATE users SET account_status = 'blocked' WHERE id = ?")
      .bind(user.id).run();
    const blockedUser = await worker.fetch(request(
      "/api/auth/me", "GET", undefined, { Cookie: user.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(blockedUser.status).toBe(403);

    const expired = await createUser();
    await env.DB.prepare(`
      UPDATE user_sessions SET expires_at = '2000-01-01T00:00:00.000Z'
      WHERE user_id = ?
    `).bind(expired.id).run();
    const expiredSession = await worker.fetch(request(
      "/api/auth/me", "GET", undefined, { Cookie: expired.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(expiredSession.status).toBe(401);

    const failedRevocationDb = {
      prepare: sql => sql.includes("UPDATE user_sessions")
        ? { bind: () => ({ run: async () => ({ meta: { changes: 0 } }) }) }
        : env.DB.prepare(sql)
    };
    const activeLogout = await createUser();
    const logout = await worker.fetch(request(
      "/api/auth/logout", "POST", undefined, { Cookie: activeLogout.cookie }
    ), { ...MP_ENV, DB: failedRevocationDb });
    expect(logout.status).toBe(503);
  });

  it("recusa compra sem sessão e mantém checkout fechado sem configuração", async () => {
    const unauthenticated = await worker.fetch(
      request("/api/billing/checkout", "POST", { planId: "inicial" }),
      { ...MP_ENV, DB: env.DB }
    );
    expect(unauthenticated.status).toBe(401);
    const disabled = await worker.fetch(
      request("/api/billing/checkout", "POST", { planId: "inicial" }),
      { DB: env.DB }
    );
    expect(disabled.status).toBe(503);

    const user = await createUser();
    const unsupportedContentType = await worker.fetch(request(
      "/api/billing/checkout", "POST", {},
      { Cookie: user.cookie, "Content-Type": "text/plain" }
    ), { ...MP_ENV, DB: env.DB });
    expect(unsupportedContentType.status).toBe(415);
  });

  it.each([
    ["falha de rede", async () => { throw new Error("rede indisponível"); }],
    ["erro HTTP do provedor", async () => new Response("", { status: 503 })],
    ["JSON inválido", async () => new Response("{", {
      headers: { "Content-Type": "application/json" }
    })],
    ["URL de checkout externa", async () => Response.json({
      id: "pref-insegura",
      init_point: "https://checkout-malicioso.example/pagar"
    })],
    ["URL de checkout malformada", async () => Response.json({
      id: "pref-malformada",
      init_point: "not a URL"
    })]
  ])("encerra pedido com segurança diante de %s", async (_scenario, providerResponse) => {
    const user = await createUser();
    vi.stubGlobal("fetch", vi.fn(providerResponse));

    const response = await worker.fetch(request(
      "/api/billing/checkout",
      "POST",
      { planId: "inicial" },
      { Cookie: user.cookie }
    ), { ...MP_ENV, DB: env.DB });

    expect(response.status).toBe(502);
    const rejected = await env.DB.prepare(`
      SELECT COUNT(*) AS count FROM payment_orders
      WHERE user_id = ? AND status = 'rejected'
    `).bind(user.id).first();
    expect(rejected.count).toBe(1);
  });

  it("rejeita assinatura falsa antes de consultar o Mercado Pago", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await worker.fetch(
      request("/api/billing/webhook?type=payment&data.id=101", "POST", { type: "payment", data: { id: "101" } }, {
        "x-request-id": "request-123",
        "x-signature": "ts=1704908010,v1=" + "0".repeat(64)
      }),
      { ...MP_ENV, DB: env.DB }
    );
    expect(response.status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
    const delivery = await env.DB.prepare(`
      SELECT outcome, http_status, data_id_hash
      FROM admin_webhook_events
      WHERE request_id_hash = ? AND data_id_hash = ?
    `).bind(
      await hashBillingRequestId("request-123"),
      await hashBillingRequestId("101")
    ).first();
    expect(delivery).toMatchObject({ outcome: "failed", http_status: 401 });
    expect(delivery.data_id_hash).not.toBe("101");
    vi.unstubAllGlobals();
  });

  it("rejeita método não permitido no endpoint de webhook", async () => {
    const response = await worker.fetch(
      request("/api/billing/webhook", "GET"),
      { ...MP_ENV, DB: env.DB }
    );
    expect(response.status).toBe(405);
  });

  it("rejeita assinaturas com campos ausentes ou timestamp malformado", async () => {
    for (const invalid of [
      { signature: null, requestId: "request-1", dataId: "payment-1", secret: SECRET },
      { signature: "signature", requestId: null, dataId: "payment-1", secret: SECRET },
      { signature: "signature", requestId: "request-1", dataId: "", secret: SECRET },
      { signature: "signature", requestId: "request-1", dataId: "payment-1", secret: "" }
    ]) {
      expect(await verifyMercadoPagoSignature(invalid)).toBe(false);
    }
    expect(await verifyMercadoPagoSignature({
      signature: `ts=invalid,v1=${"a".repeat(64)}`,
      requestId: "request-1",
      dataId: "payment-1",
      secret: SECRET
    })).toBe(false);
    expect(await verifyMercadoPagoSignature({
      signature: `ts=1704908010,v1=${"z".repeat(64)}`,
      requestId: "request-1",
      dataId: "101",
      secret: SECRET
    })).toBe(false);
    expect(await verifyMercadoPagoSignature({
      signature: `ts=9007199254740992,v1=${"a".repeat(64)}`,
      requestId: "request-1",
      dataId: "101",
      secret: SECRET
    })).toBe(false);
    const futureTimestamp = String(Math.floor(Date.now() / 1000) + 3600);
    const futureSignature = await webhookSignature("101", "request-future", futureTimestamp);
    expect(await verifyMercadoPagoSignature({
      signature: futureSignature,
      requestId: "request-future",
      dataId: "101",
      secret: SECRET
    })).toBe(false);
    const retryTimestamp = String(Math.floor(Date.now() / 1000) - 24 * 60 * 60);
    const retrySignature = await webhookSignature("101", "request-retry", retryTimestamp);
    expect(await verifyMercadoPagoSignature({
      signature: retrySignature,
      requestId: "request-retry",
      dataId: "101",
      secret: SECRET
    })).toBe(true);
    expect(await verifyMercadoPagoSignature({
      signature: retrySignature + ",malformed-field",
      requestId: "request-retry",
      dataId: "101",
      secret: SECRET
    })).toBe(true);
  });

  it("valida contrato de webhook e reporta falhas do provedor sem liberar créditos", async () => {
    const user = await createUser();
    const order = await createPendingOrder(user.id);

    const unavailable = await worker.fetch(request(
      `/api/billing/webhook?type=payment&data.id=777000501`, "POST",
      { type: "payment", data: { id: "777000501" } },
      { "x-request-id": "webhook-no-secret" }
    ), { ...MP_ENV, DB: env.DB, MP_WEBHOOK_SECRET: "" });
    expect(unavailable.status).toBe(503);

    const unsupportedContentType = await worker.fetch(new Request(
      `${BASE}/api/billing/webhook?type=payment&data.id=777000501`,
      {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
          "CF-Connecting-IP": "192.0.2.42",
          "x-request-id": "webhook-plain"
        },
        body: "not json"
      }
    ), { ...MP_ENV, DB: env.DB });
    expect(unsupportedContentType.status).toBe(415);

    const invalidJson = await worker.fetch(new Request(
      `${BASE}/api/billing/webhook`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "192.0.2.42",
          "x-request-id": "webhook-invalid-json"
        },
        body: "{"
      }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalidJson.status).toBe(400);

    const ignored = await worker.fetch(request(
      "/api/billing/webhook", "POST", { type: "merchant_order", data: { id: "777000501" } }
    ), { ...MP_ENV, DB: env.DB });
    expect(ignored.status).toBe(200);
    const invalidId = await worker.fetch(request(
      "/api/billing/webhook?type=payment&data.id=not-numeric",
      "POST", { type: "payment", data: { id: "not-numeric" } }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalidId.status).toBe(400);

    const invalidSignature = await worker.fetch(request(
      "/api/billing/webhook?type=payment&data.id=777000501",
      "POST", { type: "payment", data: { id: "777000501" } },
      { "x-request-id": "webhook-missing-signature" }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalidSignature.status).toBe(401);

    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [scenario, response] of [
      ["network", async () => { throw new Error("network detail"); }],
      ["http", async () => new Response("", { status: 503 })],
      ["json", async () => new Response("{", {
        headers: { "Content-Type": "application/json" }
      })],
      ["id-mismatch", async () => Response.json({ id: "777000599" })]
    ]) {
      const result = await notifySignedPayment(
        "777000502",
        `webhook-${scenario}`,
        vi.fn(response)
      );
      expect(result.status, scenario).toBe(502);
    }

    const wrongAmount = await notifySignedPayment(
      "777000503",
      "webhook-invalid-snapshot",
      vi.fn(async () => Response.json({
        id: "777000503",
        status: "approved",
        external_reference: order.id,
        preference_id: order.preferenceId,
        transaction_amount: 31,
        currency_id: "BRL",
        date_last_updated: new Date().toISOString()
      }))
    );
    expect(wrongAmount.status).toBe(400);
    expect(await getCreditBalance(env.DB, user.id)).toBe(0);
    expect(logger).toHaveBeenCalled();
  });

  it("retorna somente pedidos de pagamento pertencentes ao usuário", async () => {
    const owner = await createUser();
    const otherUser = await createUser();
    const order = await createPendingOrder(owner.id);

    expect(await getOrderForUser(env.DB, order.id, owner.id)).toMatchObject({
      id: order.id,
      status: "pending"
    });
    expect(await getOrderForUser(env.DB, order.id, otherUser.id)).toBeNull();
    expect(await getOrderForUser(env.DB, "id-inválido", owner.id)).toBeNull();
  });

  it("retorna saldo, histórico e movimentos somente da conta autenticada", async () => {
    const owner = await createUser();
    const otherUser = await createUser();
    const order = await createPendingOrder(owner.id);
    const paymentId = "123456795";
    const approvedAt = new Date().toISOString();
    const approved = await notifyPayment(order, {
      id: paymentId,
      status: "approved",
      external_reference: order.id,
      preference_id: order.preferenceId,
      transaction_amount: 30,
      currency_id: "BRL",
      date_approved: approvedAt,
      date_last_updated: approvedAt
    }, "request-account-history");
    expect(approved.status).toBe(200);

    const ownerResponse = await worker.fetch(request(
      `/api/billing/account?order=${order.id}`,
      "GET",
      undefined,
      { Cookie: owner.cookie }
    ), { DB: env.DB });
    const ownerAccount = await ownerResponse.json();
    expect(ownerResponse.status).toBe(200);
    expect(ownerAccount.creditsAvailable).toBe(10);
    expect(ownerAccount.orders).toHaveLength(1);
    expect(ownerAccount.orders[0]).toMatchObject({
      id: order.id,
      planName: "Inicial",
      amountCents: 3000,
      credits: 10,
      status: "approved"
    });
    expect(ownerAccount.order.id).toBe(order.id);
    expect(ownerAccount.creditMovements).toHaveLength(10);
    expect(ownerAccount.creditMovements[0]).toMatchObject({
      planName: "Inicial",
      type: "granted"
    });

    const otherResponse = await worker.fetch(request(
      "/api/billing/history",
      "GET",
      undefined,
      { Cookie: otherUser.cookie }
    ), { DB: env.DB });
    const otherAccount = await otherResponse.json();
    expect(otherResponse.status).toBe(200);
    expect(otherAccount.orders).toEqual([]);
    expect(otherAccount.creditMovements).toEqual([]);
    expect(otherAccount.creditsAvailable).toBe(0);
  });

  it("valida HMAC oficial e credita apenas pagamento aprovado e correspondente", async () => {
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    const paymentId = "123456789";
    const requestId = "request-approved";
    const signature = await webhookSignature(paymentId, requestId);
    const approvedAt = new Date().toISOString();
    const providerFetch = vi.fn(async () => Response.json({
      id: paymentId,
      status: "approved",
      external_reference: order.id,
      preference_id: order.preferenceId,
      transaction_amount: 30,
      currency_id: "BRL",
      date_approved: approvedAt,
      date_last_updated: approvedAt
    }));
    vi.stubGlobal("fetch", providerFetch);

    const response = await worker.fetch(
      request(`/api/billing/webhook?type=payment&data.id=${paymentId}`, "POST", {
        type: "payment", data: { id: paymentId }
      }, { "x-request-id": requestId, "x-signature": signature }),
      { ...MP_ENV, DB: env.DB }
    );
    expect(response.status).toBe(200);
    expect(await getCreditBalance(env.DB, user.id)).toBe(10);
    const approvedOrder = await env.DB.prepare(`
      SELECT credit_expires_at FROM payment_orders WHERE id = ?
    `).bind(order.id).first();
    expect(Date.parse(approvedOrder.credit_expires_at) - Date.parse(approvedAt))
      .toBe(30 * 24 * 60 * 60 * 1000);

    const duplicate = await worker.fetch(
      request(`/api/billing/webhook?type=payment&data.id=${paymentId}`, "POST", {
        type: "payment", data: { id: paymentId }
      }, { "x-request-id": requestId, "x-signature": signature }),
      { ...MP_ENV, DB: env.DB }
    );
    expect(duplicate.status).toBe(200);
    expect(await getCreditBalance(env.DB, user.id)).toBe(10);
    expect(await verifyMercadoPagoSignature({
      signature, requestId, dataId: paymentId.toUpperCase(), secret: SECRET
    })).toBe(true);
    vi.unstubAllGlobals();
  });

  it("revoga créditos não usados após estorno e encaminha consumo prévio para revisão", async () => {
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    const paymentId = "123456791";
    const approvedAt = new Date().toISOString();
    const approved = await notifyPayment(order, {
      id: paymentId,
      status: "approved",
      external_reference: order.id,
      preference_id: order.preferenceId,
      transaction_amount: 30,
      transaction_amount_refunded: 0,
      currency_id: "BRL",
      date_approved: approvedAt,
      date_last_updated: approvedAt
    }, "request-refund-approved");
    expect(approved.status).toBe(200);

    const consumed = await env.DB.prepare(`
      SELECT id FROM user_credits WHERE order_id = ? ORDER BY credit_number LIMIT 1
    `).bind(order.id).first();
    const consumedAt = new Date().toISOString();
    await env.DB.prepare("UPDATE user_credits SET consumed_at = ? WHERE id = ?")
      .bind(consumedAt, consumed.id).run();
    await env.DB.prepare(`
      INSERT INTO credit_movements
        (id, user_id, order_id, credit_id, movement_type, occurred_at)
      VALUES (?, ?, ?, ?, 'consumed', ?)
    `).bind(crypto.randomUUID(), user.id, order.id, consumed.id, consumedAt).run();

    const refundedAt = new Date(Date.now() + 1000).toISOString();
    const refunded = await notifyPayment(order, {
      id: paymentId,
      status: "refunded",
      external_reference: order.id,
      preference_id: order.preferenceId,
      transaction_amount: 30,
      transaction_amount_refunded: 30,
      currency_id: "BRL",
      date_approved: approvedAt,
      date_last_updated: refundedAt
    }, "request-refund-final");
    expect(refunded.status).toBe(200);
    expect(await getCreditBalance(env.DB, user.id)).toBe(0);

    const credits = await env.DB.prepare(`
      SELECT consumed_at, revoked_at FROM user_credits WHERE order_id = ?
    `).bind(order.id).all();
    expect(credits.results.filter(credit => credit.revoked_at)).toHaveLength(9);
    expect(credits.results.find(credit => credit.consumed_at).revoked_at).toBeNull();
    const review = await env.DB.prepare(`
      SELECT review_type, affected_credits, status
      FROM billing_review_cases WHERE order_id = ?
    `).bind(order.id).first();
    expect(review).toEqual({
      review_type: "refund_after_consumption",
      affected_credits: 1,
      status: "open"
    });
  });

  it("encaminha mediação e reembolso parcial para revisão sem liberar ou revogar indevidamente", async () => {
    const user = await createUser();
    const mediationOrder = await createPendingOrder(user.id);
    const mediationPaymentId = "123456798";
    const mediationAt = new Date().toISOString();
    expect((await notifyPayment(mediationOrder, {
      id: mediationPaymentId,
      status: "in_mediation",
      external_reference: mediationOrder.id,
      preference_id: mediationOrder.preferenceId,
      transaction_amount: 30,
      currency_id: "BRL",
      date_last_updated: mediationAt
    }, "request-mediation")).status).toBe(200);
    expect(await getCreditBalance(env.DB, user.id)).toBe(0);

    const approvedAt = new Date(Date.now() + 1000).toISOString();
    expect((await notifyPayment(mediationOrder, {
      id: mediationPaymentId,
      status: "approved",
      external_reference: mediationOrder.id,
      preference_id: mediationOrder.preferenceId,
      transaction_amount: 30,
      currency_id: "BRL",
      date_approved: approvedAt,
      date_last_updated: approvedAt
    }, "request-mediation-resolved")).status).toBe(200);
    const mediationReview = await env.DB.prepare(`
      SELECT status FROM billing_review_cases
      WHERE order_id = ? AND review_type = 'payment_in_mediation'
    `).bind(mediationOrder.id).first();
    expect(mediationReview.status).toBe("resolved");
    expect(await getCreditBalance(env.DB, user.id)).toBe(10);

    const partialOrder = await createPendingOrder(user.id);
    const partialAt = new Date(Date.now() + 2000).toISOString();
    expect((await notifyPayment(partialOrder, {
      id: "123456799",
      status: "approved",
      external_reference: partialOrder.id,
      preference_id: partialOrder.preferenceId,
      transaction_amount: 30,
      transaction_amount_refunded: 1,
      currency_id: "BRL",
      date_approved: partialAt,
      date_last_updated: partialAt
    }, "request-partial-refund")).status).toBe(200);
    const partialReview = await env.DB.prepare(`
      SELECT review_type, status FROM billing_review_cases WHERE order_id = ?
    `).bind(partialOrder.id).first();
    expect(partialReview).toEqual({ review_type: "partial_refund", status: "open" });
    expect(await getCreditBalance(env.DB, user.id)).toBe(20);
  });

  it("ignora estado antigo após aprovação e suporta notificações concorrentes idempotentes", async () => {
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    const paymentId = "123456792";
    const approvedAt = new Date().toISOString();
    const approved = {
      id: paymentId,
      status: "approved",
      external_reference: order.id,
      preference_id: order.preferenceId,
      transaction_amount: 30,
      currency_id: "BRL",
      date_approved: approvedAt,
      date_last_updated: approvedAt
    };
    const results = await Promise.all([
      notifyPayment(order, approved, "request-concurrent-a"),
      notifyPayment(order, approved, "request-concurrent-b")
    ]);
    expect(results.map(response => response.status)).toEqual([200, 200]);
    expect(await getCreditBalance(env.DB, user.id)).toBe(10);

    const stale = await notifyPayment(order, {
      ...approved,
      status: "rejected",
      date_last_updated: new Date(Date.parse(approvedAt) - 1000).toISOString()
    }, "request-stale-rejected");
    expect(stale.status).toBe(200);
    const current = await env.DB.prepare(`
      SELECT provider_status FROM payment_orders WHERE id = ?
    `).bind(order.id).first();
    expect(current.provider_status).toBe("approved");
    expect(await getCreditBalance(env.DB, user.id)).toBe(10);
  });

  it("libera apenas a reserva correspondente de crédito comprado ou administrativo", async () => {
    const user = await createUser();
    const otherUser = await createUser();
    const order = await createPendingOrder(user.id);
    const approvedAt = new Date().toISOString();
    const paymentId = String(Date.now()) +
      String(Math.floor(Math.random() * 1_000_000)).padStart(6, "0");
    expect((await notifyPayment(order, {
      id: paymentId,
      status: "approved",
      external_reference: order.id,
      preference_id: order.preferenceId,
      transaction_amount: 30,
      currency_id: "BRL",
      date_approved: approvedAt,
      date_last_updated: approvedAt
    }, "request-refund-credit-reservation")).status).toBe(200);

    const purchaseCredit = await env.DB.prepare(`
      SELECT id FROM user_credits WHERE order_id = ? ORDER BY credit_number LIMIT 1
    `).bind(order.id).first();
    await env.DB.prepare(`
      UPDATE user_credits SET reservation_id = ?, reserved_until = ?, expires_at = ?
      WHERE id = ?
    `).bind("purchase-reservation", new Date(Date.now() + 60000).toISOString(),
      new Date(Date.now() - 60000).toISOString(), purchaseCredit.id).run();

    await refundCredit(env.DB, null, "purchase-reservation", user.id);
    await refundCredit(env.DB, purchaseCredit.id, null, user.id);
    await refundCredit(env.DB, purchaseCredit.id, "wrong-reservation", user.id);
    await refundCredit(env.DB, purchaseCredit.id, "purchase-reservation", otherUser.id);
    expect(await env.DB.prepare(`
      SELECT reservation_id FROM user_credits WHERE id = ?
    `).bind(purchaseCredit.id).first()).toMatchObject({
      reservation_id: "purchase-reservation"
    });

    await refundCredit(env.DB, purchaseCredit.id, "purchase-reservation", user.id);
    expect(await env.DB.prepare(`
      SELECT reservation_id, reserved_until FROM user_credits WHERE id = ?
    `).bind(purchaseCredit.id).first()).toEqual({
      reservation_id: null,
      reserved_until: null
    });

    const adjustmentId = crypto.randomUUID();
    const administrativeCreditId = crypto.randomUUID();
    const future = new Date(Date.now() + 60000).toISOString();
    await env.DB.prepare(`
      INSERT INTO admin_credit_adjustments
        (id, user_id, actor_user_id, delta, reason)
      VALUES (?, ?, ?, 1, 'teste de reserva')
    `).bind(adjustmentId, user.id, otherUser.id).run();
    await env.DB.prepare(`
      INSERT INTO admin_credits (id, user_id, adjustment_id, expires_at, reservation_id, reserved_until)
      VALUES (?, ?, ?, ?, 'admin-reservation', ?)
    `).bind(administrativeCreditId, user.id, adjustmentId, future, future).run();
    await refundCredit(env.DB, administrativeCreditId, "admin-reservation", user.id, "admin");
    expect(await env.DB.prepare(`
      SELECT reservation_id, reserved_until FROM admin_credits WHERE id = ?
    `).bind(administrativeCreditId).first()).toEqual({
      reservation_id: null,
      reserved_until: null
    });

    const consumedId = crypto.randomUUID();
    await env.DB.prepare(`
      INSERT INTO admin_credits
        (id, user_id, adjustment_id, expires_at, consumed_at, reservation_id, reserved_until)
      VALUES (?, ?, ?, ?, ?, 'consumed-reservation', ?)
    `).bind(consumedId, user.id, adjustmentId, future, approvedAt, future).run();
    await refundCredit(env.DB, consumedId, "consumed-reservation", user.id, "admin");
    expect(await env.DB.prepare(`
      SELECT reservation_id FROM admin_credits WHERE id = ?
    `).bind(consumedId).first()).toMatchObject({ reservation_id: "consumed-reservation" });
  });

  it("propaga falha do banco ao tentar liberar uma reserva", async () => {
    const databaseError = new Error("database unavailable");
    const db = {
      prepare: vi.fn(() => ({
        bind: vi.fn(() => ({
          run: vi.fn(async () => { throw databaseError; })
        }))
      }))
    };
    await expect(refundCredit(db, "credit-id", "reservation-id", "user-id"))
      .rejects.toBe(databaseError);
    expect(db.prepare).toHaveBeenCalledOnce();
    expect(await refundCredit(db, "", "reservation-id", "user-id")).toBeUndefined();
  });

  it.each(["rejected", "cancelled"])("não credita pedido com status %s", async status => {
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    const paymentId = status === "rejected" ? "123456793" : "123456794";
    const updatedAt = new Date().toISOString();
    const response = await notifyPayment(order, {
      id: paymentId,
      status,
      external_reference: order.id,
      preference_id: order.preferenceId,
      transaction_amount: 30,
      currency_id: "BRL",
      date_last_updated: updatedAt
    }, `request-${status}`);
    expect(response.status).toBe(200);
    expect(await getCreditBalance(env.DB, user.id)).toBe(0);
  });

  it("mantém a reconciliação desativada e exige token administrativo quando habilitada", async () => {
    const disabled = await worker.fetch(
      request("/api/billing/reconcile", "POST", {}),
      { DB: env.DB }
    );
    expect(disabled.status).toBe(503);

    const unauthorized = await worker.fetch(
      request("/api/billing/reconcile", "POST", {}, { Authorization: "Bearer incorreto" }),
      {
        DB: env.DB,
        ENABLE_BILLING_RECONCILIATION: "true",
        MP_ACCESS_TOKEN: "access-token-test",
        BILLING_RECONCILIATION_SECRET: "token-administrativo-teste"
      }
    );
    expect(unauthorized.status).toBe(401);
  });

  it("reconcilia pagamentos pendentes consultando busca do Mercado Pago", async () => {
    const user = await createUser();
    await env.DB.prepare("UPDATE payment_orders SET last_reconciled_at = CURRENT_TIMESTAMP").run();
    const order = await createPendingOrder(user.id);
    const updatedAt = new Date().toISOString();
    const payment = {
      id: "123456796",
      status: "approved",
      external_reference: order.id,
      preference_id: order.preferenceId,
      transaction_amount: 30,
      currency_id: "BRL",
      date_approved: updatedAt,
      date_last_updated: updatedAt
    };
    const fetchImpl = vi.fn(async url => {
      expect(String(url)).toContain("/v1/payments/search?external_reference=");
      return Response.json({ results: [payment] });
    });
    const result = await reconcilePayments({
      db: env.DB,
      env: { MP_ACCESS_TOKEN: "access-token-test" },
      fetchImpl,
      now: updatedAt
    });

    expect(result).toEqual({ status: 200, checked: 1, updated: 1, failed: 0 });
    expect(await getCreditBalance(env.DB, user.id)).toBe(10);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(await reconcilePayments({ db: env.DB, env: {} })).toMatchObject({ status: 503 });
  });

  it("rejeita snapshots inválidos antes de consultar D1", async () => {
    const validPayment = {
      id: "snapshot-1",
      external_reference: "order-id",
      preference_id: "preference-id",
      status: "approved",
      transaction_amount: 30,
      transaction_amount_refunded: 0,
      currency_id: "BRL",
      date_last_updated: "2026-11-07T10:00:00.000Z"
    };
    const invalidSnapshots = [
      { payment: null },
      { payment: { ...validPayment, id: null } },
      { payment: { ...validPayment, external_reference: 123 } },
      { payment: { ...validPayment, preference_id: null } },
      { payment: { ...validPayment, status: 1 } },
      { payment: { ...validPayment, transaction_amount: Number.NaN } },
      { payment: { ...validPayment, transaction_amount_refunded: -1 } },
      { payment: { ...validPayment, date_last_updated: "not-a-date" } },
      { payment: validPayment, requestIdHash: "" },
      { payment: validPayment, source: "unsupported" }
    ];
    const db = { prepare: vi.fn() };
    for (const testCase of invalidSnapshots) {
      const result = await applyPaymentSnapshot({
        db,
        payment: testCase.payment === undefined ? validPayment : testCase.payment,
        requestIdHash: testCase.requestIdHash ?? "request-hash",
        source: testCase.source ?? "webhook"
      });
      expect(result).toEqual({ status: 502, applied: false });
    }
    expect(db.prepare).not.toHaveBeenCalled();
  });

  it("valida pedido, valores, moeda, assinatura temporal e vínculo do pagamento", async () => {
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    const updatedAt = "2026-11-07T10:00:00.000Z";
    const payment = {
      id: "snapshot-payment",
      external_reference: order.id,
      preference_id: order.preferenceId,
      status: "pending",
      transaction_amount: 30,
      transaction_amount_refunded: 0,
      currency_id: "BRL",
      date_last_updated: updatedAt
    };
    expect(await applyPaymentSnapshot({
      db: env.DB,
      payment: { ...payment, external_reference: "unknown-order" },
      requestIdHash: "unknown-order-hash"
    })).toEqual({ status: 200, applied: false });
    for (const altered of [
      { transaction_amount: 31 },
      { preference_id: "other-preference" },
      { currency_id: "USD" },
      { transaction_amount_refunded: 31 }
    ]) {
      expect(await applyPaymentSnapshot({
        db: env.DB,
        payment: { ...payment, ...altered },
        requestIdHash: crypto.randomUUID()
      })).toEqual({ status: 400, applied: false });
    }

    const created = Date.parse((await env.DB.prepare(
      "SELECT created_at FROM payment_orders WHERE id = ?"
    ).bind(order.id).first()).created_at);
    expect(await applyPaymentSnapshot({
      db: env.DB,
      payment,
      requestIdHash: "late-signed-snapshot",
      signatureTimestamp: created - 6 * 60 * 1000
    })).toEqual({ status: 401, applied: false });

    const conflictingOrder = await createPendingOrder(user.id);
    await env.DB.prepare(`
      INSERT INTO payment_attempts
        (provider_payment_id, order_id, status, provider_updated_at, amount_cents, currency, last_seen_at)
      VALUES (?, ?, 'pending', ?, 3000, 'BRL', ?)
    `).bind("snapshot-payment", conflictingOrder.id, updatedAt, updatedAt).run();
    expect(await applyPaymentSnapshot({
      db: env.DB,
      payment,
      requestIdHash: "conflicting-payment-link"
    })).toEqual({ status: 400, applied: false });
  });

  it("contabiliza falhas de reconciliação e ignora snapshots de outros pedidos", async () => {
    const user = await createUser();
    await env.DB.prepare(
      "UPDATE payment_orders SET last_reconciled_at = CURRENT_TIMESTAMP"
    ).run();
    const orders = [];
    for (let index = 0; index < 6; index++) {
      orders.push(await createPendingOrder(user.id));
    }
    await env.DB.prepare(`
      UPDATE payment_orders SET provider_payment_id = ?
      WHERE id = ?
    `).bind("existing-payment-777", orders[0].id).run();
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchImpl = vi.fn(async url => {
      const target = orders.find(order => String(url).includes(order.id));
      if (String(url).endsWith("/v1/payments/existing-payment-777")) {
        return Response.json({ external_reference: "different-order" });
      }
      if (target === orders[1]) return new Response("unavailable", { status: 503 });
      if (target === orders[2]) throw new Error("offline");
      if (target === orders[3]) {
        return { ok: true, status: 200, json: async () => { throw new Error("bad json"); } };
      }
      if (target === orders[4]) {
        return Response.json({ results: [{
          id: "malformed-snapshot",
          external_reference: target.id,
          preference_id: "preference",
          status: "approved",
          transaction_amount: "invalid",
          date_last_updated: "2026-11-07T10:00:00.000Z"
        }] });
      }
      return Response.json({ results: { not: "an array" } });
    });
    const result = await reconcilePayments({
      db: env.DB,
      env: { MP_ACCESS_TOKEN: "synthetic-token" },
      fetchImpl,
      now: "2026-11-07T10:00:00.000Z"
    });

    expect(result).toEqual({ status: 502, checked: 6, updated: 0, failed: 4 });
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(logger).toHaveBeenCalledTimes(3);
    const reconciliation = await env.DB.prepare(`
      SELECT COUNT(*) AS count FROM payment_orders WHERE last_reconciled_at IS NOT NULL
    `).first();
    expect(reconciliation.count).toBeGreaterThanOrEqual(6);
  });

  it("conta falhas transientes de rede sem interromper a reconciliação", async () => {
    const user = await createUser();
    await env.DB.prepare("UPDATE payment_orders SET last_reconciled_at = CURRENT_TIMESTAMP").run();
    await createPendingOrder(user.id);
    const result = await reconcilePayments({
      db: env.DB,
      env: { MP_ACCESS_TOKEN: "access-token-test" },
      fetchImpl: vi.fn(async () => { throw new Error("offline"); })
    });
    expect(result).toMatchObject({ status: 502, checked: 1, updated: 0, failed: 1 });
  });

  it("processa notificações de chargeback e cria revisão sem cobrança automática", async () => {
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    const paymentId = "123456797";
    const approvedAt = new Date().toISOString();
    expect((await notifyPayment(order, {
      id: paymentId,
      status: "approved",
      external_reference: order.id,
      preference_id: order.preferenceId,
      transaction_amount: 30,
      currency_id: "BRL",
      date_approved: approvedAt,
      date_last_updated: approvedAt
    }, "request-chargeback-approved")).status).toBe(200);

    const chargebackId = "987654321";
    const requestId = "request-chargeback-notification";
    const signature = await webhookSignature(chargebackId, requestId);
    const updatedAt = new Date(Date.now() + 1000).toISOString();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ id: chargebackId, payments: [{ id: paymentId }] }))
      .mockResolvedValueOnce(Response.json({
        id: paymentId,
        status: "charged_back",
        external_reference: order.id,
        preference_id: order.preferenceId,
        transaction_amount: 30,
        currency_id: "BRL",
        date_approved: approvedAt,
        date_last_updated: updatedAt
      })));

    const response = await worker.fetch(request(
      `/api/billing/webhook?type=topic_chargebacks_wh&data.id=${chargebackId}`,
      "POST",
      { type: "topic_chargebacks_wh", data: { id: chargebackId } },
      { "x-request-id": requestId, "x-signature": signature }
    ), { ...MP_ENV, MP_SELLER_ID: "seller-id-test", DB: env.DB });

    expect(response.status).toBe(200);
    expect(await getCreditBalance(env.DB, user.id)).toBe(0);
    const review = await env.DB.prepare(`
      SELECT review_type, status FROM billing_review_cases
      WHERE order_id = ? AND provider_payment_id = ?
    `).bind(order.id, paymentId).first();
    expect(review).toEqual({ review_type: "chargeback_notification", status: "open" });
  });

  it("não libera crédito quando moeda ou valor pago diverge do pedido", async () => {
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    const paymentId = "123456790";
    const requestId = "request-wrong";
    const signature = await webhookSignature(paymentId, requestId);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      id: paymentId,
      status: "approved",
      external_reference: order.id,
      preference_id: order.preferenceId,
      transaction_amount: 60,
      currency_id: "BRL",
      date_last_updated: new Date().toISOString()
    })));
    const response = await worker.fetch(
      request(`/api/billing/webhook?type=payment&data.id=${paymentId}`, "POST", {
        type: "payment", data: { id: paymentId }
      }, { "x-request-id": requestId, "x-signature": signature }),
      { ...MP_ENV, DB: env.DB }
    );
    expect(response.status).toBe(400);
    expect(await getCreditBalance(env.DB, user.id)).toBe(0);
    vi.unstubAllGlobals();
  });

  it("debita um crédito somente ao concluir a geração autenticada", async () => {
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    await env.DB.prepare(`
      UPDATE payment_orders SET status = 'approved', credit_expires_at = ?
      WHERE id = ?
    `).bind(new Date(Date.now() + 86400000).toISOString(), order.id).run();
    await env.DB.prepare(`
      INSERT INTO user_credits (id, order_id, user_id, credit_number, expires_at)
      VALUES (?, ?, ?, 1, ?)
    `).bind(crypto.randomUUID(), order.id, user.id, new Date(Date.now() + 86400000).toISOString()).run();

    const quota = {
      reservar: vi.fn(async () => ({ permitido: true, reservaId: "reservation-1", utilizadas: 1, limite: 50 })),
      confirmar: vi.fn(async () => ({ confirmada: true })),
      cancelar: vi.fn(async () => ({ cancelada: true }))
    };
    vi.stubGlobal("fetch", vi.fn(async url => {
      if (String(url).includes("siteverify")) {
        return Response.json({ success: true, hostname: "billing-test.example" });
      }
      return Response.json({
        candidates: [{
          finishReason: "STOP",
          content: { parts: [{ text: "<html><body>Gerado</body></html>" }] }
        }]
      });
    }));

    const response = await worker.fetch(request("/gerar", "POST", {
      descricao: "Uma página para uma cafeteria",
      turnstileToken: "turnstile-test"
    }, { Cookie: user.cookie }), {
      ...MP_ENV,
      DB: env.DB,
      ENABLE_GENERATION: "true",
      GEMINI_API_KEY: "gemini-token-test",
      TURNSTILE_SECRET_KEY: "turnstile-secret-test",
      LIMITE_GERACAO: { limit: async () => ({ success: true }) },
      COTA_DIARIA: { getByName: () => quota }
    });

    expect(response.status).toBe(200);
    expect(await getCreditBalance(env.DB, user.id)).toBe(0);
    expect(quota.confirmar).toHaveBeenCalledOnce();
    expect(quota.cancelar).not.toHaveBeenCalled();
  });

  it("não chama a IA nem consome cota diária se não houver crédito", async () => {
    const user = await createUser();
    const quota = {
      reservar: vi.fn(async () => ({ permitido: true, reservaId: "reservation-empty", utilizadas: 1, limite: 50 })),
      confirmar: vi.fn(),
      cancelar: vi.fn(async () => ({ cancelada: true }))
    };
    const fetchMock = vi.fn(async () =>
      Response.json({ success: true, hostname: "billing-test.example" })
    );
    vi.stubGlobal("fetch", fetchMock);
    const response = await worker.fetch(request("/gerar", "POST", {
      descricao: "Uma página para uma cafeteria",
      turnstileToken: "turnstile-test"
    }, { Cookie: user.cookie }), {
      ...MP_ENV,
      DB: env.DB,
      ENABLE_GENERATION: "true",
      GEMINI_API_KEY: "gemini-token-test",
      TURNSTILE_SECRET_KEY: "turnstile-secret-test",
      LIMITE_GERACAO: { limit: async () => ({ success: true }) },
      COTA_DIARIA: { getByName: () => quota }
    });

    expect(response.status).toBe(402);
    expect((await response.json()).erro).toContain("não tem créditos");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(quota.cancelar).toHaveBeenCalledOnce();
    expect(quota.confirmar).not.toHaveBeenCalled();
  });

  it("nega API administrativa para clientes sem papel e exige origem nos comandos", async () => {
    const user = await createUser();
    const forbidden = await worker.fetch(request(
      "/api/admin/dashboard", "GET", undefined, { Cookie: user.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(forbidden.status).toBe(403);

    const admin = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    const csrf = await worker.fetch(new Request(`${BASE}/api/admin/credits/adjust`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "192.0.2.42",
        Cookie: admin.cookie
      },
      body: JSON.stringify({ userId: user.id, delta: 1, reason: "Ajuste autorizado" })
    }), { ...MP_ENV, DB: env.DB });
    expect(csrf.status).toBe(403);
  });

  it("autoriza RBAC, atualiza plano backend e registra auditoria administrativa", async () => {
    const admin = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    const profile = await worker.fetch(request(
      "/api/admin/me", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(profile.status).toBe(200);
    expect((await profile.json()).permissions).toContain("credits:adjust");

    const updated = await worker.fetch(request(
      "/api/admin/plans/inicial", "PUT",
      { priceCents: 3100, credits: 10, creditValidityDays: 30, active: true },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(updated.status).toBe(200);
    expect((await updated.json()).plan).toMatchObject({ id: "inicial", priceCents: 3100 });
    const publicCatalog = await worker.fetch(
      request("/api/plans", "GET"),
      { DB: env.DB }
    );
    expect((await publicCatalog.json()).planos[0].priceCents).toBe(3100);
    await env.DB.prepare("UPDATE billing_plans SET price_cents = 3000 WHERE plan_id = 'inicial'").run();

    const audit = await worker.fetch(request(
      "/api/admin/audit", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(audit.status).toBe(200);
    expect((await audit.json()).events.some(event => event.action === "plan.update")).toBe(true);
  });

  it("registra e consome créditos administrativos sem criar pedidos financeiros", async () => {
    const admin = await createUser();
    const user = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();

    const adjustment = await worker.fetch(request(
      "/api/admin/credits/adjust", "POST",
      { userId: user.id, delta: 2, reason: "Compensação aprovada pelo suporte" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(adjustment.status).toBe(201);
    expect(await getCreditBalance(env.DB, user.id)).toBe(2);
    const orders = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM payment_orders WHERE user_id = ?"
    ).bind(user.id).first();
    expect(orders.count).toBe(0);

    const reserved = await consumeCredit(env.DB, user.id);
    expect(reserved).toMatchObject({ source: "admin" });
    expect(await confirmCredit(
      env.DB, reserved.id, reserved.reservationId, user.id, undefined, reserved.source
    )).toBe(true);
    expect(await getCreditBalance(env.DB, user.id)).toBe(1);
  });

  it("bloqueia usuário, revoga sessões e impede consulta de conta bloqueada", async () => {
    const admin = await createUser();
    const user = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    const blocked = await worker.fetch(request(
      `/api/admin/users/${user.id}/status`, "POST",
      { blocked: true, reason: "Solicitação válida para suspender a conta" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(blocked.status).toBe(200);
    const me = await worker.fetch(request(
      "/api/auth/me", "GET", undefined, { Cookie: user.cookie }
    ), { DB: env.DB });
    expect(me.status).toBe(401);
  });

  it("valida filtros, exporta CSV com neutralização de fórmulas e não expõe segredos", async () => {
    const admin = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    await env.DB.prepare("INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)")
      .bind(crypto.randomUUID(), "=HYPERLINK(\"https://example.test\")@example.test", "Planilha").run();

    const invalid = await worker.fetch(request(
      "/api/admin/orders?status=approved%27%20OR%201%3D1", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalid.status).toBe(400);
    const exportResponse = await worker.fetch(request(
      "/api/admin/export.csv?type=users", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    const csv = await exportResponse.text();
    expect(exportResponse.status).toBe(200);
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).not.toContain("access-token-test");
  });

  it("valida detalhes, bloqueio, reativação e filtros de usuários administrativos", async () => {
    const admin = await createUser();
    const support = await createUser();
    const customer = await createUser();
    const anotherAdmin = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'support')")
      .bind(support.id).run();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(anotherAdmin.id).run();

    for (const path of [
      "/api/admin/users/not-a-uuid",
      `/api/admin/users/${crypto.randomUUID()}`
    ]) {
      const missing = await worker.fetch(request(
        path, "GET", undefined, { Cookie: admin.cookie }
      ), { ...MP_ENV, DB: env.DB });
      expect(missing.status).toBe(404);
    }

    const unsupportedBody = await worker.fetch(request(
      `/api/admin/users/${customer.id}/status`, "POST", [],
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(unsupportedBody.status).toBe(400);
    for (const body of [
      { blocked: "true", reason: "Justificativa suficientemente longa" },
      { blocked: true, reason: "curta" },
      { blocked: false, reason: "Justificativa suficientemente longa", extra: 1 }
    ]) {
      const invalid = await worker.fetch(request(
        `/api/admin/users/${customer.id}/status`, "POST", body,
        { Cookie: admin.cookie }
      ), { ...MP_ENV, DB: env.DB });
      expect(invalid.status).toBe(400);
    }

    const unchanged = await worker.fetch(request(
      `/api/admin/users/${customer.id}/status`, "POST",
      { blocked: false, reason: "Conta revisada e mantida ativa" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect((await unchanged.json()).updated).toBe(false);

    const blockedAdmin = await worker.fetch(request(
      `/api/admin/users/${anotherAdmin.id}/status`, "POST",
      { blocked: true, reason: "Bloqueio administrativo revisado" },
      { Cookie: support.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(blockedAdmin.status).toBe(403);

    const blocked = await worker.fetch(request(
      `/api/admin/users/${customer.id}/status`, "POST",
      { blocked: true, reason: "Solicitação confirmada pelo suporte" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect((await blocked.json()).status).toBe("blocked");
    const alreadyBlocked = await worker.fetch(request(
      `/api/admin/users/${customer.id}/status`, "POST",
      { blocked: true, reason: "Solicitação confirmada pelo suporte" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect((await alreadyBlocked.json()).updated).toBe(false);

    const unblocked = await worker.fetch(request(
      `/api/admin/users/${customer.id}/status`, "POST",
      { blocked: false, reason: "Revisão concluída pela equipe autorizada" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect((await unblocked.json()).status).toBe("active");
    expect((await env.DB.prepare("SELECT account_status FROM users WHERE id = ?")
      .bind(customer.id).first()).account_status).toBe("active");
    expect((await env.DB.prepare(
      "SELECT revoked_at FROM user_sessions WHERE user_id = ?"
    ).bind(customer.id).first()).revoked_at).not.toBeNull();
  });

  it("cobre revisões, planos desativados e estimativas sem taxas configuradas", async () => {
    const admin = await createUser();
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    const reviewId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    await env.DB.prepare(`INSERT INTO billing_review_cases
      (id, order_id, user_id, provider_payment_id, review_type)
      VALUES (?, ?, ?, ?, 'payment_in_mediation')`
    ).bind(reviewId, order.id, user.id, "review-lifecycle-test").run();

    for (const status of ["open", "all", "resolved"]) {
      const listing = await worker.fetch(request(
        `/api/admin/reviews?status=${status}`, "GET", undefined,
        { Cookie: admin.cookie }
      ), { ...MP_ENV, DB: env.DB });
      expect(listing.status).toBe(200);
      expect((await listing.json()).cases).toBeInstanceOf(Array);
    }

    const invalidId = await worker.fetch(request(
      "/api/admin/reviews/not-a-uuid/resolve", "POST",
      { reason: "Resolução revisada pela equipe" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalidId.status).toBe(404);
    const invalidNote = await worker.fetch(request(
      `/api/admin/reviews/${reviewId}/resolve`, "POST", { reason: "curta" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalidNote.status).toBe(400);
    const extraFields = await worker.fetch(request(
      `/api/admin/reviews/${reviewId}/resolve`, "POST",
      { reason: "Resolução revisada pela equipe", refund: true },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(extraFields.status).toBe(400);
    const resolved = await worker.fetch(request(
      `/api/admin/reviews/${reviewId}/resolve`, "POST",
      { reason: "Resolução revisada pela equipe" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(resolved.status).toBe(200);
    const duplicateResolution = await worker.fetch(request(
      `/api/admin/reviews/${reviewId}/resolve`, "POST",
      { reason: "Resolução revisada novamente" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(duplicateResolution.status).toBe(404);

    const deactivated = await worker.fetch(request(
      "/api/admin/plans/inicial", "PUT",
      { priceCents: 3000, credits: 10, creditValidityDays: 30, active: false },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(deactivated.status).toBe(200);
    expect((await deactivated.json()).plan.active).toBe(0);

    const noRates = await worker.fetch(request(
      "/api/admin/usage?from=2020-01-01&to=2099-12-31", "GET", undefined,
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    const usage = await noRates.json();
    expect(usage.totals.costRatesConfigured).toBe(false);
    expect(usage.totals.estimatedCostUsd).toBeNull();
    expect(usage.models.every(model => model.estimatedCostUsd === null)).toBe(true);
  });

  it("devolve coleções vazias quando D1 não apresenta resultados", async () => {
    const admin = await createUser();
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    const emptyResultDb = {
      prepare: (...args) => {
        const statement = env.DB.prepare(...args);
        const wrap = bound => ({
          all: async () => ({ results: null }),
          first: (...firstArgs) => bound.first(...firstArgs),
          run: (...runArgs) => bound.run(...runArgs)
        });
        return {
          bind: (...bindArgs) => wrap(statement.bind(...bindArgs)),
          all: () => ({ results: null }),
          first: (...firstArgs) => statement.first(...firstArgs),
          run: (...runArgs) => statement.run(...runArgs)
        };
      }
    };

    const paths = [
      ["/api/admin/users", "users"],
      [`/api/admin/users/${user.id}`, "orders"],
      ["/api/admin/orders", "orders"],
      ["/api/admin/payments", "payments"],
      ["/api/admin/credits", "users"],
      ["/api/admin/plans", "plans"],
      ["/api/admin/roles", "roles"],
      ["/api/admin/reviews", "cases"],
      ["/api/admin/audit", "events"],
      ["/api/admin/webhooks", "events"],
      ["/api/admin/usage", "models"]
    ];
    for (const [path, collection] of paths) {
      const response = await worker.fetch(request(
        path, "GET", undefined, { Cookie: admin.cookie }
      ), { ...MP_ENV, DB: emptyResultDb });
      expect(response.status, path).toBe(200);
      expect((await response.json())[collection], path).toEqual([]);
    }
    for (const [type, header] of [
      ["users", "id,email,nome,status,criado_em"],
      ["orders", "pedido,email,plano"],
      ["credits", "usuario,email,disponiveis"],
      ["audit", "id,ator,acao"]
    ]) {
      const response = await worker.fetch(request(
        `/api/admin/export.csv?type=${type}`, "GET", undefined,
        { Cookie: admin.cookie }
      ), { ...MP_ENV, DB: emptyResultDb });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(header);
    }

    const check = await env.DB.prepare("SELECT COUNT(*) AS count FROM payment_orders WHERE id = ?")
      .bind(order.id).first();
    expect(check.count).toBe(1);
  });

  it("valida corpo e métodos administrativos e protege a rota de reconciliação do Worker", async () => {
    const admin = await createUser();
    const user = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();

    const unsupportedJson = await worker.fetch(request(
      "/api/admin/credits/adjust", "POST",
      { userId: user.id, delta: 1, reason: "Justificativa autorizada" },
      { Cookie: admin.cookie, "Content-Type": "text/plain" }
    ), { ...MP_ENV, DB: env.DB });
    expect(unsupportedJson.status).toBe(415);
    const malformedJson = await worker.fetch(new Request(
      `${BASE}/api/admin/credits/adjust`,
      {
        method: "POST",
        headers: {
          Origin: BASE,
          "Content-Type": "application/json",
          "CF-Connecting-IP": "192.0.2.42",
          Cookie: admin.cookie
        },
        body: "{"
      }
    ), { ...MP_ENV, DB: env.DB });
    expect(malformedJson.status).toBe(400);
    const oversized = await worker.fetch(request(
      "/api/admin/credits/adjust", "POST",
      { userId: user.id, delta: 1, reason: "x".repeat(150000) },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(oversized.status).toBe(413);
    const wrongRoleMethod = await worker.fetch(request(
      `/api/admin/users/${user.id}/role`, "GET", undefined,
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(wrongRoleMethod.status).toBe(405);

    const disabledMethod = await worker.fetch(request(
      "/api/billing/reconcile", "GET"
    ), { ...MP_ENV, DB: env.DB });
    expect(disabledMethod.status).toBe(405);
    const missingBinding = await worker.fetch(request(
      "/api/billing/reconcile", "POST", {}
    ), {
      ...MP_ENV,
      ENABLE_BILLING_RECONCILIATION: "true",
      DB: undefined,
      MP_ACCESS_TOKEN: "synthetic-token"
    });
    expect(missingBinding.status).toBe(503);
    const missingProviderToken = await worker.fetch(request(
      "/api/billing/reconcile", "POST", {}
    ), {
      ...MP_ENV,
      ENABLE_BILLING_RECONCILIATION: "true",
      DB: env.DB,
      MP_ACCESS_TOKEN: ""
    });
    expect(missingProviderToken.status).toBe(503);

    const originDenied = await worker.fetch(request(
      "/api/billing/reconcile", "POST", {},
      { Origin: "https://attacker.example", Authorization: "Bearer synthetic-secret" }
    ), {
      ...MP_ENV,
      ENABLE_BILLING_RECONCILIATION: "true",
      BILLING_RECONCILIATION_SECRET: "synthetic-secret",
      DB: env.DB,
      MP_ACCESS_TOKEN: "synthetic-token"
    });
    expect(originDenied.status).toBe(403);
    for (const authorization of ["", "Basic synthetic-secret", "Bearer longer-than-secret"]) {
      const denied = await worker.fetch(request(
        "/api/billing/reconcile", "POST", {}, { Authorization: authorization }
      ), {
        ...MP_ENV,
        ENABLE_BILLING_RECONCILIATION: "true",
        BILLING_RECONCILIATION_SECRET: "synthetic-secret",
        DB: env.DB,
        MP_ACCESS_TOKEN: "synthetic-token"
      });
      expect(denied.status).toBe(401);
    }

    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    const providerFailure = await worker.fetch(new Request(
      `${BASE}/api/billing/reconcile`,
      {
        method: "POST",
        headers: { Authorization: "Bearer synthetic-secret" },
        body: "{}"
      }
    ), {
      ...MP_ENV,
      ENABLE_BILLING_RECONCILIATION: "true",
      BILLING_RECONCILIATION_SECRET: "synthetic-secret",
      MP_ACCESS_TOKEN: "synthetic-token",
      DB: { prepare: () => { throw new Error("sensitive D1 detail"); } }
    });
    expect(providerFailure.status).toBe(503);
    expect(await providerFailure.json()).toEqual({
      erro: "Reconciliação temporariamente indisponível."
    });
    expect(logger).toHaveBeenCalledWith("Falha interna na reconciliação de pagamentos.");
  });

  it("limita funções RBAC e calcula custo Gemini somente com taxas configuradas", async () => {
    const analyst = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'analyst')")
      .bind(analyst.id).run();
    await env.DB.prepare(`
      INSERT INTO gemini_usage_events
        (id, model, input_tokens, output_tokens, http_status)
      VALUES (?, 'gemini-test', 1000000, 500000, 200)
    `).bind(crypto.randomUUID()).run();
    await env.DB.prepare(`
      INSERT INTO gemini_usage_events
        (id, model, input_tokens, output_tokens, http_status)
      VALUES (?, 'gemini-zero', 0, 0, 200)
    `).bind(crypto.randomUUID()).run();

    const usage = await worker.fetch(request(
      "/api/admin/usage", "GET", undefined, { Cookie: analyst.cookie }
    ), {
      ...MP_ENV,
      DB: env.DB,
      GEMINI_INPUT_USD_PER_MILLION: "2",
      GEMINI_OUTPUT_USD_PER_MILLION: "4"
    });
    expect(usage.status).toBe(200);
    const usageData = await usage.json();
    expect(usageData.totals).toMatchObject({
      costRatesConfigured: true,
      estimatedCostUsd: 4
    });
    expect(usageData.models.find(model => model.model === "gemini-zero").estimatedCostUsd).toBe(0);

    const invalidRates = await worker.fetch(request(
      "/api/admin/usage", "GET", undefined, { Cookie: analyst.cookie }
    ), {
      ...MP_ENV,
      DB: env.DB,
      GEMINI_INPUT_USD_PER_MILLION: 0,
      GEMINI_OUTPUT_USD_PER_MILLION: -1
    });
    expect((await invalidRates.json()).totals).toMatchObject({
      costRatesConfigured: false,
      estimatedCostUsd: null
    });

    const audit = await worker.fetch(request(
      "/api/admin/audit", "GET", undefined, { Cookie: analyst.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(audit.status).toBe(403);
  });

  it("registra resolução de contestação sem emitir reembolso", async () => {
    const admin = await createUser();
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    const reviewId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    await env.DB.prepare(`
      INSERT INTO billing_review_cases
        (id, order_id, user_id, provider_payment_id, review_type)
      VALUES (?, ?, ?, ?, 'payment_in_mediation')
    `).bind(reviewId, order.id, user.id, "payment-review-test").run();
    const paymentProvider = vi.fn();
    vi.stubGlobal("fetch", paymentProvider);

    const resolved = await worker.fetch(request(
      `/api/admin/reviews/${reviewId}/resolve`, "POST",
      { reason: "Revisão concluída pela equipe autorizada" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(resolved.status).toBe(200);
    expect((await resolved.json()).resolved).toBe(true);
    const review = await env.DB.prepare(`
      SELECT status, resolution_note, resolved_by
      FROM billing_review_cases WHERE id = ?
    `).bind(reviewId).first();
    expect(review.status).toBe("resolved");
    expect(review.resolved_by).toBe(admin.id);
    expect(await getCreditBalance(env.DB, user.id)).toBe(0);
    expect(paymentProvider).not.toHaveBeenCalled();
  });

  it("filtra indicadores e consultas administrativas sem montar SQL a partir de dados do cliente", async () => {
    const admin = await createUser();
    const user = await createUser();
    const order = await createPendingOrder(user.id);
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    await env.DB.prepare(`
      UPDATE payment_orders
      SET provider_status = 'approved', refunded_amount_cents = 500, approved_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).bind(order.id).run();

    const dashboard = await worker.fetch(request(
      "/api/admin/dashboard?from=2026-01-01&to=2099-12-31", "GET", undefined,
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(dashboard.status).toBe(200);
    expect((await dashboard.json()).orders.approved).toBeGreaterThan(0);

    const invalidPeriod = await worker.fetch(request(
      "/api/admin/dashboard?from=2026-02-31", "GET", undefined,
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalidPeriod.status).toBe(400);

    const userList = await worker.fetch(request(
      "/api/admin/users?q=%25%27%20OR%201%3D1", "GET", undefined,
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(userList.status).toBe(200);
    expect((await userList.json()).users).toEqual([]);

    const userDetail = await worker.fetch(request(
      `/api/admin/users/${user.id}`, "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(userDetail.status).toBe(200);
    expect((await userDetail.json()).orders[0].id).toBe(order.id);

    const payments = await worker.fetch(request(
      "/api/admin/payments?status=approved", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(payments.status).toBe(200);
    expect((await payments.json()).payments.some(row => row.id === order.id)).toBe(true);

    const plans = await worker.fetch(request(
      "/api/admin/plans", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(plans.status).toBe(200);
    expect((await plans.json()).plans).toHaveLength(3);

    const credits = await worker.fetch(request(
      "/api/admin/credits", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(credits.status).toBe(200);
    expect((await credits.json()).users).toBeDefined();
  });

  it("supports full-length literal searches across admin records", async () => {
    const admin = await createUser();
    const email = `admin_${crypto.randomUUID().replaceAll("-", "")}%@example.test`;
    await env.DB.prepare("UPDATE users SET email = ? WHERE id = ?")
      .bind(email, admin.id).run();
    const order = await createPendingOrder(admin.id);
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    await env.DB.prepare(`
      INSERT INTO admin_audit_log
        (id, actor_user_id, action, target_type, target_id)
      VALUES (?, ?, 'search.test', 'user', ?)
    `).bind(crypto.randomUUID(), admin.id, admin.id).run();
    const q = encodeURIComponent(email);

    const userList = await worker.fetch(request(
      `/api/admin/users?q=${q}`, "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(userList.status).toBe(200);
    expect((await userList.json()).users.map(user => user.id)).toContain(admin.id);

    const orders = await worker.fetch(request(
      `/api/admin/orders?q=${q}`, "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(orders.status).toBe(200);
    expect((await orders.json()).orders.map(row => row.id)).toContain(order.id);

    const payments = await worker.fetch(request(
      `/api/admin/payments?q=${q}`, "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(payments.status).toBe(200);
    expect((await payments.json()).payments.map(row => row.id)).toContain(order.id);

    const credits = await worker.fetch(request(
      `/api/admin/credits?q=${q}`, "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(credits.status).toBe(200);
    expect((await credits.json()).users.map(user => user.id)).toContain(admin.id);

    const audit = await worker.fetch(request(
      `/api/admin/audit?q=${q}`, "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(audit.status).toBe(200);
    expect((await audit.json()).events.some(event => event.action === "search.test")).toBe(true);
  });

  it("retorna respostas seguras para rotas, papeis e entradas administrativas inválidas", async () => {
    const billing = await createUser();
    const user = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'billing')")
      .bind(billing.id).run();

    const userList = await worker.fetch(request(
      "/api/admin/users", "GET", undefined, { Cookie: billing.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(userList.status).toBe(403);

    const invalidBody = await worker.fetch(request(
      "/api/admin/plans/invalid", "PUT",
      { priceCents: 0, credits: 0, creditValidityDays: 0, active: true },
      { Cookie: billing.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalidBody.status).toBe(400);

    const invalidAdjustment = await worker.fetch(request(
      "/api/admin/credits/adjust", "POST",
      { userId: user.id, delta: 1, reason: "curta" },
      { Cookie: billing.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalidAdjustment.status).toBe(403);

    const unknown = await worker.fetch(request(
      "/api/admin/does-not-exist", "GET", undefined, { Cookie: billing.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(unknown.status).toBe(404);
  });

  it("exporta relatórios financeiros e créditos usando somente dados consultados", async () => {
    const admin = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    for (const type of ["orders", "credits", "audit"]) {
      const response = await worker.fetch(request(
        `/api/admin/export.csv?type=${type}`, "GET", undefined, { Cookie: admin.cookie }
      ), { ...MP_ENV, DB: env.DB });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/csv");
    }
    const invalid = await worker.fetch(request(
      "/api/admin/export.csv?type=not-real", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalid.status).toBe(400);
  });

  it("executa reconciliação somente com permissão, flag e provedor simulado", async () => {
    const billing = await createUser();
    const user = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'billing')")
      .bind(billing.id).run();
    await env.DB.prepare("UPDATE payment_orders SET last_reconciled_at = CURRENT_TIMESTAMP").run();
    const order = await createPendingOrder(user.id);
    const updatedAt = new Date().toISOString();
    const providerFetch = vi.fn(async () => Response.json({
      results: [{
        id: "9876543210",
        status: "approved",
        external_reference: order.id,
        preference_id: order.preferenceId,
        transaction_amount: 30,
        currency_id: "BRL",
        date_approved: updatedAt,
        date_last_updated: updatedAt
      }]
    }));
    vi.stubGlobal("fetch", providerFetch);

    const disabled = await worker.fetch(request(
      "/api/admin/reconcile", "POST", {}, { Cookie: billing.cookie }
    ), { ...MP_ENV, DB: env.DB, ENABLE_BILLING_RECONCILIATION: "false" });
    expect(disabled.status).toBe(503);

    const result = await worker.fetch(request(
      "/api/admin/reconcile", "POST", {}, { Cookie: billing.cookie }
    ), {
      ...MP_ENV,
      DB: env.DB,
      ENABLE_BILLING_RECONCILIATION: "true",
      MP_ACCESS_TOKEN: "mock-only-token"
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ checked: 1, updated: 1, failed: 0 });
    expect(providerFetch).toHaveBeenCalledOnce();
    const orderState = await env.DB.prepare(
      "SELECT provider_status FROM payment_orders WHERE id = ?"
    ).bind(order.id).first();
    expect(orderState.provider_status).toBe("approved");
  });

  it("administra papéis com autorização estrita, auditoria e proteção contra autoelevação", async () => {
    const admin = await createUser();
    const support = await createUser();
    const customer = await createUser();
    const blocked = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'support')")
      .bind(support.id).run();
    await env.DB.prepare("UPDATE users SET account_status = 'blocked' WHERE id = ?")
      .bind(blocked.id).run();

    const listed = await worker.fetch(request(
      "/api/admin/roles", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(listed.status).toBe(200);
    expect((await listed.json()).roles.some(role => role.userId === support.id)).toBe(true);

    for (const actor of [support, customer]) {
      const denied = await worker.fetch(request(
        `/api/admin/users/${customer.id}/role`, "PUT", { role: "admin" },
        { Cookie: actor.cookie }
      ), { ...MP_ENV, DB: env.DB });
      expect(denied.status).toBe(403);
    }

    const elevated = await worker.fetch(request(
      `/api/admin/users/${customer.id}/role`, "PUT", { role: "analyst" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(elevated.status).toBe(200);
    expect(await elevated.json()).toMatchObject({ updated: true, role: "analyst" });
    const assignedProfile = await worker.fetch(request(
      "/api/admin/me", "GET", undefined, { Cookie: customer.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect((await assignedProfile.json()).permissions).not.toContain("admin:manage");

    const audit = await env.DB.prepare(`
      SELECT action, actor_user_id, target_id, details_json
      FROM admin_audit_log
      WHERE action = 'admin.role.assign' AND target_id = ?
      ORDER BY created_at DESC LIMIT 1
    `).bind(customer.id).first();
    expect(audit).toMatchObject({
      action: "admin.role.assign",
      actor_user_id: admin.id,
      target_id: customer.id,
      details_json: JSON.stringify({ role: "analyst" })
    });

    const unchanged = await worker.fetch(request(
      `/api/admin/users/${customer.id}/role`, "PUT", { role: "analyst" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect((await unchanged.json()).updated).toBe(false);

    const invalidRole = await worker.fetch(request(
      `/api/admin/users/${customer.id}/role`, "PUT", { role: "owner" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalidRole.status).toBe(400);
    const extraFields = await worker.fetch(request(
      `/api/admin/users/${customer.id}/role`, "PUT", { role: "support", permissions: ["*"] },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(extraFields.status).toBe(400);
    const blockedTarget = await worker.fetch(request(
      `/api/admin/users/${blocked.id}/role`, "PUT", { role: "support" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(blockedTarget.status).toBe(409);

    for (const method of ["PUT", "DELETE"]) {
      const selfChange = await worker.fetch(request(
        `/api/admin/users/${admin.id}/role`, method,
        method === "PUT" ? { role: "support" } : undefined,
        { Cookie: admin.cookie }
      ), { ...MP_ENV, DB: env.DB });
      expect(selfChange.status).toBe(400);
    }

    const removed = await worker.fetch(request(
      `/api/admin/users/${customer.id}/role`, "DELETE", undefined,
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect((await removed.json()).updated).toBe(true);
    const noLongerAdmin = await worker.fetch(request(
      "/api/admin/me", "GET", undefined, { Cookie: customer.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(noLongerAdmin.status).toBe(403);
    const noRole = await worker.fetch(request(
      `/api/admin/users/${customer.id}/role`, "DELETE", undefined,
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect((await noRole.json()).updated).toBe(false);
  });

  it("serializa alterações concorrentes de papéis e mantém trilha de auditoria", async () => {
    const firstAdmin = await createUser();
    const secondAdmin = await createUser();
    const target = await createUser();
    for (const admin of [firstAdmin, secondAdmin]) {
      await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
        .bind(admin.id).run();
    }

    const responses = await Promise.all([
      worker.fetch(request(
        `/api/admin/users/${target.id}/role`, "PUT", { role: "analyst" },
        { Cookie: firstAdmin.cookie }
      ), { ...MP_ENV, DB: env.DB }),
      worker.fetch(request(
        `/api/admin/users/${target.id}/role`, "PUT", { role: "billing" },
        { Cookie: secondAdmin.cookie }
      ), { ...MP_ENV, DB: env.DB })
    ]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    const role = await env.DB.prepare(
      "SELECT role FROM admin_roles WHERE user_id = ?"
    ).bind(target.id).first();
    expect(["analyst", "billing"]).toContain(role.role);
    const auditCount = await env.DB.prepare(`
      SELECT COUNT(*) AS count FROM admin_audit_log
      WHERE target_id = ? AND action = 'admin.role.assign'
    `).bind(target.id).first();
    expect(auditCount.count).toBeGreaterThanOrEqual(1);
  });

  it("trata alvos administrativos ausentes e gravações sem alterações", async () => {
    const admin = await createUser();
    const secondAdmin = await createUser();
    const customer = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(secondAdmin.id).run();

    const invalidRoleId = await worker.fetch(request(
      "/api/admin/users/nao-uuid/role", "DELETE", undefined,
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(invalidRoleId.status).toBe(404);
    const missingRoleTarget = await worker.fetch(request(
      `/api/admin/users/${crypto.randomUUID()}/role`, "PUT", { role: "support" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(missingRoleTarget.status).toBe(404);

    const noChangesDb = {
      prepare: (...args) => env.DB.prepare(...args),
      batch: async statements => statements.map(() => ({ meta: { changes: 0 } }))
    };
    const missingPlan = await worker.fetch(request(
      "/api/admin/plans/inicial", "PUT",
      { priceCents: 3000, credits: 10, creditValidityDays: 30, active: true },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: noChangesDb });
    expect(missingPlan.status).toBe(404);

    const missingReview = await worker.fetch(request(
      `/api/admin/reviews/${crypto.randomUUID()}/resolve`, "POST",
      { reason: "Revisão encerrada após análise" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: noChangesDb });
    expect(missingReview.status).toBe(404);

    const blockedTarget = await worker.fetch(request(
      `/api/admin/users/${customer.id}/status`, "POST",
      { blocked: true, reason: "Bloqueio revisado por suporte" },
      { Cookie: admin.cookie }
    ), {
      ...MP_ENV,
      DB: {
        prepare: (...args) => env.DB.prepare(...args),
        batch: async () => { throw new Error("cannot_block_last_active_admin"); }
      }
    });
    expect(blockedTarget.status).toBe(409);
  });

  it("falha fechada para banco, rate limit, origem, sessões e contas sem autorização", async () => {
    const user = await createUser();
    const noDatabase = await worker.fetch(request(
      "/api/admin/dashboard", "GET", undefined, { Cookie: user.cookie }
    ), { ...MP_ENV, DB: undefined });
    expect(noDatabase.status).toBe(503);

    const rateLimited = await worker.fetch(request(
      "/api/admin/dashboard", "GET", undefined, { Cookie: user.cookie }
    ), {
      ...MP_ENV,
      DB: env.DB,
      AUTH_RATE_LIMIT: { limit: async () => ({ success: false }) }
    });
    expect(rateLimited.status).toBe(429);

    const originDenied = await worker.fetch(request(
      "/api/admin/credits/adjust", "POST", { userId: user.id, delta: 1, reason: "Ajuste autorizado" },
      { Cookie: user.cookie, Origin: "https://attacker.example" }
    ), { ...MP_ENV, DB: env.DB });
    expect(originDenied.status).toBe(403);

    const anonymous = await worker.fetch(request(
      "/api/admin/dashboard", "GET"
    ), { ...MP_ENV, DB: env.DB });
    expect(anonymous.status).toBe(401);

    const expired = await createUser();
    await env.DB.prepare(
      "UPDATE user_sessions SET expires_at = datetime('now', '-1 day') WHERE user_id = ?"
    ).bind(expired.id).run();
    const expiredResponse = await worker.fetch(request(
      "/api/admin/dashboard", "GET", undefined, { Cookie: expired.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(expiredResponse.status).toBe(401);

    const revoked = await createUser();
    await env.DB.prepare(
      "UPDATE user_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ?"
    ).bind(revoked.id).run();
    const revokedResponse = await worker.fetch(request(
      "/api/admin/dashboard", "GET", undefined, { Cookie: revoked.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(revokedResponse.status).toBe(401);

    const blockedAdmin = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(blockedAdmin.id).run();
    await env.DB.prepare("UPDATE users SET account_status = 'blocked' WHERE id = ?")
      .bind(blockedAdmin.id).run();
    const blockedResponse = await worker.fetch(request(
      "/api/admin/dashboard", "GET", undefined, { Cookie: blockedAdmin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(blockedResponse.status).toBe(403);

    const ordinaryResponse = await worker.fetch(request(
      "/api/admin/dashboard", "GET", undefined, { Cookie: user.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(ordinaryResponse.status).toBe(403);
  });

  it("valida paginação, estados e períodos em todas as consultas administrativas", async () => {
    const admin = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();
    const invalidPaths = [
      "/api/admin/users?page=0",
      "/api/admin/orders?limit=101",
      "/api/admin/payments?status=unknown",
      "/api/admin/credits?page=not-a-number",
      "/api/admin/webhooks?page=-1",
      "/api/admin/audit?from=2026-02-30",
      "/api/admin/usage?to=not-a-date",
      "/api/admin/reviews?status=unknown",
      "/api/admin/export.csv?type=orders&status=unknown"
    ];
    for (const path of invalidPaths) {
      const response = await worker.fetch(request(
        path, "GET", undefined, { Cookie: admin.cookie }
      ), { ...MP_ENV, DB: env.DB });
      expect(response.status, path).toBe(400);
    }

    const wrongMethod = await worker.fetch(request(
      "/api/admin/orders", "POST", {}, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(wrongMethod.status).toBe(405);
    const missingStatusUser = await worker.fetch(request(
      `/api/admin/users/${crypto.randomUUID()}/status`, "GET", undefined,
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(missingStatusUser.status).toBe(404);
  });

  it("protege ajustes de créditos, bloqueio do último administrador e erros de banco", async () => {
    const admin = await createUser();
    const user = await createUser();
    await env.DB.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .bind(admin.id).run();

    const invalidAdjustments = [
      { userId: user.id, delta: 0, reason: "Motivo válido para operação" },
      { userId: user.id, delta: 1001, reason: "Motivo válido para operação" },
      { userId: admin.id, delta: 1, reason: "Motivo válido para operação" },
      { userId: user.id, delta: 1, reason: "curto" },
      { userId: user.id, delta: 1, reason: "Motivo válido para operação", extra: true }
    ];
    for (const body of invalidAdjustments) {
      const response = await worker.fetch(request(
        "/api/admin/credits/adjust", "POST", body, { Cookie: admin.cookie }
      ), { ...MP_ENV, DB: env.DB });
      expect(response.status).toBe(400);
    }
    const missingUser = await worker.fetch(request(
      "/api/admin/credits/adjust", "POST",
      { userId: crypto.randomUUID(), delta: 1, reason: "Motivo válido para operação" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(missingUser.status).toBe(404);

    const insufficient = await worker.fetch(request(
      "/api/admin/credits/adjust", "POST",
      { userId: user.id, delta: -1, reason: "Retirada autorizada de crédito" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(insufficient.status).toBe(409);
    const grant = await worker.fetch(request(
      "/api/admin/credits/adjust", "POST",
      { userId: user.id, delta: 2, reason: "Créditos concedidos pelo suporte" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(grant.status).toBe(201);
    const revoke = await worker.fetch(request(
      "/api/admin/credits/adjust", "POST",
      { userId: user.id, delta: -1, reason: "Retirada autorizada de crédito" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(revoke.status).toBe(201);
    expect(await getCreditBalance(env.DB, user.id)).toBe(1);

    const selfBlock = await worker.fetch(request(
      `/api/admin/users/${admin.id}/status`, "POST",
      { blocked: true, reason: "Bloqueio administrativo solicitado" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(selfBlock.status).toBe(400);
    const selfRoleChange = await worker.fetch(request(
      `/api/admin/users/${admin.id}/role`, "PUT", { role: "support" },
      { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: env.DB });
    expect(selfRoleChange.status).toBe(400);
    const target = await createUser();
    const lastAdminRemoval = await worker.fetch(request(
      `/api/admin/users/${target.id}/role`, "DELETE", undefined,
      { Cookie: admin.cookie }
    ), {
      ...MP_ENV,
      DB: {
        prepare: (...args) => env.DB.prepare(...args),
        batch: async () => { throw new Error("cannot_remove_last_active_admin"); }
      }
    });
    expect(lastAdminRemoval.status).toBe(409);

    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenDatabase = {
      prepare: () => { throw new Error("database details must not leak"); }
    };
    const unavailable = await worker.fetch(request(
      "/api/admin/dashboard", "GET", undefined, { Cookie: admin.cookie }
    ), { ...MP_ENV, DB: brokenDatabase });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({
      erro: "Operação administrativa temporariamente indisponível."
    });
    expect(logger).toHaveBeenCalledWith(
      "Falha na API administrativa:",
      "Error"
    );
  });

  it("valida notificações de contestação e falhas do provedor sem alterar pedidos", async () => {
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    const withoutSeller = await notifyChargeback(
      "777000301",
      "chargeback-no-seller",
      vi.fn(),
      { MP_SELLER_ID: "" }
    );
    expect(withoutSeller.status).toBe(503);

    const invalidChargebacks = [
      ["network", async () => { throw new Error("network detail"); }],
      ["http", async () => new Response("", { status: 503 })],
      ["invalid-json", async () => new Response("{", {
        headers: { "Content-Type": "application/json" }
      })],
      ["wrong-id", async () => Response.json({ id: "777000399", payments: ["123"] })],
      ["not-array", async () => Response.json({ id: "777000302", payments: {} })],
      ["empty", async () => Response.json({ id: "777000302", payments: [] })],
      ["too-many", async () => Response.json({
        id: "777000302",
        payments: Array.from({ length: 11 }, (_, index) => String(700000000 + index))
      })],
      ["invalid-payment-id", async () => Response.json({
        id: "777000302",
        payments: ["not-a-payment-id"]
      })]
    ];
    for (const [scenario, response] of invalidChargebacks) {
      const chargebackId = "777000302";
      const result = await notifyChargeback(
        chargebackId,
        `chargeback-${scenario}`,
        vi.fn(response)
      );
      expect(result.status, scenario).toBe(502);
    }

    for (const [scenario, paymentResponse] of [
      ["payment-network", async () => { throw new Error("payment network detail"); }],
      ["payment-http", async () => new Response("", { status: 503 })],
      ["payment-json", async () => new Response("{", {
        headers: { "Content-Type": "application/json" }
      })],
      ["payment-id-mismatch", async () => Response.json({ id: "777000399" })]
    ]) {
      const chargebackId = "777000303";
      const paymentId = "777000304";
      const provider = vi.fn(async url => url.includes("/chargebacks/")
        ? Response.json({ id: chargebackId, payments: [paymentId] })
        : paymentResponse());
      const result = await notifyChargeback(
        chargebackId,
        `chargeback-${scenario}`,
        provider
      );
      expect(result.status, scenario).toBe(502);
    }

    expect(logger).toHaveBeenCalled();
  });

  it("registra contestações para pagamentos vinculados e não duplica referências de pedidos", async () => {
    const user = await createUser();
    const orders = [
      await createPendingOrder(user.id),
      await createPendingOrder(user.id)
    ];
    const chargebackId = "777000401";
    const paymentIds = ["777000402", "777000403"];
    const timestamp = new Date().toISOString();
    const payments = new Map(paymentIds.map((id, index) => [id, {
      id,
      status: "charged_back",
      external_reference: orders[index].id,
      preference_id: orders[index].preferenceId,
      transaction_amount: 30,
      transaction_amount_refunded: 30,
      currency_id: "BRL",
      date_last_updated: timestamp
    }]));
    const provider = vi.fn(async url => {
      if (url.includes("/chargebacks/")) {
        return Response.json({
          id: chargebackId,
          payments: [paymentIds[0], { id: paymentIds[1] }]
        });
      }
      return Response.json(payments.get(new URL(url).pathname.split("/").pop()));
    });

    const response = await notifyChargeback(
      chargebackId,
      "chargeback-success-test",
      provider
    );
    expect(response.status).toBe(200);
    expect(provider).toHaveBeenCalledTimes(3);
    const reviews = await env.DB.prepare(`
      SELECT order_id, provider_payment_id, review_type, status
      FROM billing_review_cases
      WHERE order_id IN (?, ?)
      ORDER BY provider_payment_id
    `).bind(orders[0].id, orders[1].id).all();
    expect(reviews.results).toEqual([
      {
        order_id: orders[0].id,
        provider_payment_id: paymentIds[0],
        review_type: "chargeback_notification",
        status: "open"
      },
      {
        order_id: orders[1].id,
        provider_payment_id: paymentIds[1],
        review_type: "chargeback_notification",
        status: "open"
      }
    ]);

    const duplicate = await notifyChargeback(
      chargebackId,
      "chargeback-success-test",
      provider
    );
    expect(duplicate.status).toBe(200);
    expect((await env.DB.prepare(`
      SELECT COUNT(*) AS count FROM billing_review_cases
      WHERE order_id IN (?, ?) AND review_type = 'chargeback_notification'
    `).bind(orders[0].id, orders[1].id).first()).count).toBe(2);
  });
});
