import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

const root = new URL("../", import.meta.url);
const read = path => readFile(new URL(path, root), "utf8");

test("migration comercial preserva pedidos e créditos já existentes", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(await read("migrations/production/0001_billing_auth.sql"));
    db.prepare("INSERT INTO users (id, email) VALUES (?, ?)")
      .run("user-existing", "existing@example.test");
    db.prepare(`
      INSERT INTO payment_orders
        (id, user_id, plan_id, amount_cents, credits, provider_preference_id,
         provider_payment_id, status, approved_at, credit_expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "order-existing", "user-existing", "inicial", 3000, 10,
      "preference-existing", "payment-existing", "approved",
      "2026-12-01T10:00:00.000Z", "2026-12-31T10:00:00.000Z"
    );
    db.prepare(`
      INSERT INTO user_credits (id, order_id, user_id, credit_number, expires_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      "credit-existing", "order-existing", "user-existing", 1,
      "2026-12-31T10:00:00.000Z"
    );

    db.exec(await read("migrations/production/0002_billing_lifecycle.sql"));
    db.exec(await read("migrations/production/0003_admin_console.sql"));

    assert.deepEqual(
      { ...db.prepare(`
        SELECT p.id, p.status, p.amount_cents, p.credits, p.credit_validity_days,
               p.provider_status, u.account_status
        FROM payment_orders p JOIN users u ON u.id = p.user_id WHERE p.id = ?
      `).get("order-existing") },
      {
        id: "order-existing",
        status: "approved",
        amount_cents: 3000,
        credits: 10,
        credit_validity_days: 30,
        provider_status: "approved",
        account_status: "active"
      }
    );
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM user_credits WHERE id = ?")
        .get("credit-existing").count,
      1
    );
    assert.equal(
      db.prepare("SELECT status FROM payment_attempts WHERE provider_payment_id = ?")
        .get("payment-existing").status,
      "approved"
    );
    assert.equal(
      db.prepare(`
        SELECT movement_type FROM credit_movements WHERE credit_id = ?
      `).get("credit-existing").movement_type,
      "granted"
    );
    assert.equal(
      db.prepare("SELECT account_status FROM users WHERE id = ?").get("user-existing").account_status,
      "active"
    );
    assert.deepEqual(
      db.prepare(`
        SELECT plan_id, price_cents, credits FROM billing_plans ORDER BY price_cents
      `).all().map(row => ({ ...row })),
      [
        { plan_id: "inicial", price_cents: 3000, credits: 10 },
        { plan_id: "profissional", price_cents: 6000, credits: 40 },
        { plan_id: "agencia", price_cents: 16000, credits: 100 }
      ]
    );
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM admin_roles").get().count, 0);

    db.prepare(`
      INSERT INTO admin_credit_adjustments
        (id, user_id, actor_user_id, delta, reason)
      VALUES ('adjust-revoke', 'user-existing', 'user-existing', -1, 'Correção administrativa')
    `).run();
    assert.equal(
      db.prepare("SELECT revoked_at IS NOT NULL AS revoked FROM user_credits WHERE id = ?")
        .get("credit-existing").revoked,
      1
    );
    assert.equal(
      db.prepare(`
        SELECT movement_type FROM credit_movements
        WHERE credit_id = ? AND movement_type = 'revoked'
      `).get("credit-existing").movement_type,
      "revoked"
    );
    assert.throws(() => db.prepare(`
      UPDATE admin_credit_adjustments SET reason = 'alterado'
      WHERE id = 'adjust-revoke'
    `).run(), /append.only/i);
    assert.throws(() => db.prepare(`
      DELETE FROM credit_movements WHERE credit_id = 'credit-existing'
    `).run(), /append.only/i);
    assert.throws(() => db.prepare(`
      INSERT INTO admin_credit_adjustments
        (id, user_id, actor_user_id, delta, reason)
      VALUES ('adjust-too-many', 'user-existing', 'user-existing', -1, 'Retirada sem saldo')
    `).run(), /insufficient_available_credits/);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM admin_credit_adjustments").get().count,
      1
    );
    db.prepare("INSERT INTO admin_roles (user_id, role) VALUES ('user-existing', 'admin')").run();
    assert.throws(() => db.prepare(`
      UPDATE users SET account_status = 'blocked' WHERE id = 'user-existing'
    `).run(), /cannot_block_last_active_admin/);
    assert.throws(() => db.prepare(`
      UPDATE admin_roles SET role = 'support' WHERE user_id = 'user-existing'
    `).run(), /cannot_remove_last_active_admin/);
    assert.throws(() => db.prepare(`
      DELETE FROM admin_roles WHERE user_id = 'user-existing'
    `).run(), /cannot_remove_last_active_admin/);

    db.prepare("INSERT INTO users (id, email) VALUES (?, ?)")
      .run("user-second-admin", "second-admin@example.test");
    db.prepare("INSERT INTO admin_roles (user_id, role) VALUES (?, 'admin')")
      .run("user-second-admin");
    db.prepare("UPDATE admin_roles SET role = 'support' WHERE user_id = 'user-existing'").run();
    assert.throws(() => db.prepare(`
      DELETE FROM admin_roles WHERE user_id = 'user-second-admin'
    `).run(), /cannot_remove_last_active_admin/);
  } finally {
    db.close();
  }
});

test("migração local de homologação mantém o mesmo esquema incremental", async () => {
  const [productionLifecycle, localLifecycle, productionAdmin, localAdmin] = await Promise.all([
    read("migrations/production/0002_billing_lifecycle.sql"),
    read("migrations/local/0003_billing_lifecycle.sql"),
    read("migrations/production/0003_admin_console.sql"),
    read("migrations/local/0004_admin_console.sql")
  ]);
  assert.equal(localLifecycle, productionLifecycle);
  assert.equal(localAdmin, productionAdmin);
});
