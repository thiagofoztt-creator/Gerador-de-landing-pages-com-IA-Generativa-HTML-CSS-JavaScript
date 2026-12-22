import { getSession, readSessionCookie } from "../auth/session.js";
import { checkAuthRateLimit } from "../auth/rate-limit.js";
import { reconcilePayments } from "../billing/lifecycle.js";
import { isJsonContentType, readJsonBody } from "../http/json-body.js";

const ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ROLES = Object.freeze({
  admin: new Set([
    "dashboard:read", "users:read", "users:manage", "billing:read", "plans:manage",
    "credits:read", "credits:adjust", "reviews:manage", "webhooks:read",
    "billing:reconcile", "audit:read", "usage:read", "admin:manage"
  ]),
  billing: new Set([
    "dashboard:read", "billing:read", "plans:manage", "credits:read",
    "reviews:manage", "webhooks:read", "billing:reconcile"
  ]),
  support: new Set(["dashboard:read", "users:read", "users:manage", "billing:read", "credits:read"]),
  analyst: new Set([
    "dashboard:read", "users:read", "billing:read", "credits:read",
    "webhooks:read", "usage:read"
  ])
});
const ORDER_STATUSES = new Set([
  "pending", "in_process", "authorized", "approved", "rejected",
  "cancelled", "refunded", "charged_back", "in_mediation"
]);
const DEFAULT_PAGE_SIZE = 50;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers
    }
  });
}

function csvCell(value) {
  let text = value == null ? "" : String(value);
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

function csvResponse(filename, columns, rows) {
  const content = [columns.join(","), ...rows.map(row => row.map(csvCell).join(","))].join("\r\n");
  return new Response(`\uFEFF${content}`, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

function parsePage(url) {
  const page = Number(url.searchParams.get("page") || 1);
  const limit = Number(url.searchParams.get("limit") || DEFAULT_PAGE_SIZE);
  if (!Number.isSafeInteger(page) || page < 1 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return null;
  return { page, limit, offset: (page - 1) * limit };
}

function addDateFilters(url, column, clauses, values) {
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  const validDay = value => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  };
  if (from && !validDay(from) || to && !validDay(to)) return false;
  if (from) {
    clauses.push(`datetime(${column}) >= datetime(?)`);
    values.push(`${from}T00:00:00.000Z`);
  }
  if (to) {
    const exclusiveEnd = new Date(Date.parse(`${to}T00:00:00.000Z`) + 86400000).toISOString();
    clauses.push(`datetime(${column}) < datetime(?)`);
    values.push(exclusiveEnd);
  }
  return true;
}

function queryFilter(url, { dateColumn = "created_at", status = false } = {}) {
  const clauses = [];
  const values = [];
  const q = url.searchParams.get("q")?.trim().slice(0, 120);
  if (q) {
    clauses.push(`(
      instr(lower(u.email), lower(?)) > 0 OR
      instr(lower(u.id), lower(?)) > 0 OR
      instr(lower(p.id), lower(?)) > 0 OR
      instr(lower(p.provider_payment_id), lower(?)) > 0
    )`);
    values.push(q, q, q, q);
  }
  if (status) {
    const providerStatus = url.searchParams.get("status");
    if (providerStatus) {
      if (!ORDER_STATUSES.has(providerStatus)) return null;
      clauses.push("p.provider_status = ?");
      values.push(providerStatus);
    }
  }
  if (!addDateFilters(url, dateColumn, clauses, values)) return null;
  return {
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    values
  };
}

async function authenticatedAdmin(request, env) {
  const token = readSessionCookie(request);
  if (!token) return { response: json({ erro: "Sessão não autenticada." }, 401) };
  const session = await getSession(env.DB, token);
  if (!session) return { response: json({ erro: "Sessão inválida ou expirada." }, 401) };
  const user = await env.DB.prepare(`
    SELECT id, email, display_name, account_status
    FROM users WHERE id = ? LIMIT 1
  `).bind(session.user_id).first();
  if (!user || user.account_status !== "active") {
    return { response: json({ erro: "Conta bloqueada ou indisponível." }, 403) };
  }
  const roleRow = await env.DB.prepare(`
    SELECT role FROM admin_roles WHERE user_id = ? LIMIT 1
  `).bind(user.id).first();
  if (!roleRow || !ROLES[roleRow.role]) {
    return { response: json({ erro: "Acesso administrativo não autorizado." }, 403) };
  }
  return {
    user,
    role: roleRow.role,
    permissions: ROLES[roleRow.role]
  };
}

function requirePermission(admin, permission) {
  return admin.permissions.has(permission)
    ? null
    : json({ erro: "Permissão insuficiente." }, 403);
}

async function handleRoles(db, request, method, admin, path) {
  const permissionError = requirePermission(admin, "admin:manage");
  if (permissionError) return permissionError;

  if (method === "GET" && path === "/api/admin/roles") {
    const roles = await db.prepare(`
      SELECT u.id AS userId, u.email, u.display_name AS name,
             u.account_status AS status, r.role, r.created_at AS assignedAt
      FROM admin_roles r
      JOIN users u ON u.id = r.user_id
      ORDER BY r.role, u.email
    `).all();
    return json({ roles: roles.results || [] });
  }

  const match = /^\/api\/admin\/users\/([^/]+)\/role$/.exec(path);
  if (!match) return json({ erro: "Rota administrativa não encontrada." }, 404);
  if (method !== "PUT" && method !== "DELETE") {
    return json({ erro: "Método não permitido." }, 405);
  }

  const userId = match[1];
  if (!ID_RE.test(userId)) return json({ erro: "Usuário não encontrado." }, 404);
  if (userId === admin.user.id) {
    return json({ erro: "Não é permitido alterar o próprio papel." }, 400);
  }
  const target = await db.prepare(`
    SELECT account_status AS status FROM users WHERE id = ? LIMIT 1
  `).bind(userId).first();
  if (!target) return json({ erro: "Usuário não encontrado." }, 404);
  if (target.status !== "active") {
    return json({ erro: "Somente contas ativas podem receber ou perder papéis." }, 409);
  }

  let statements;
  let assignedRole = null;
  if (method === "PUT") {
    const parsed = await readBody(request);
    if (parsed.response) return parsed.response;
    const { role } = parsed.body;
    if (typeof role !== "string" ||
        !["admin", "billing", "support", "analyst"].includes(role) ||
        Object.keys(parsed.body).some(key => key !== "role")) {
      return json({ erro: "Papel administrativo inválido." }, 400);
    }
    assignedRole = role;
    statements = [
      db.prepare(`
        INSERT INTO admin_roles (user_id, role, created_by)
        SELECT ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM users WHERE id = ? AND account_status = 'active'
        )
        ON CONFLICT(user_id) DO UPDATE SET
          role = excluded.role, created_by = excluded.created_by,
          created_at = CURRENT_TIMESTAMP
        WHERE admin_roles.role <> excluded.role
      `).bind(userId, role, admin.user.id, userId),
      db.prepare(`
        INSERT INTO admin_audit_log
          (id, actor_user_id, action, target_type, target_id, details_json)
        SELECT ?, ?, 'admin.role.assign', 'user', ?, ?
        WHERE changes() > 0
      `).bind(
        crypto.randomUUID(), admin.user.id, userId,
        JSON.stringify({ role })
      )
    ];
  } else {
    statements = [
      db.prepare(`
        INSERT INTO admin_audit_log
          (id, actor_user_id, action, target_type, target_id, details_json)
        SELECT ?, ?, 'admin.role.remove', 'user', user_id, json_object('role', role)
        FROM admin_roles WHERE user_id = ?
      `).bind(crypto.randomUUID(), admin.user.id, userId),
      db.prepare("DELETE FROM admin_roles WHERE user_id = ?").bind(userId)
    ];
  }

  try {
    const results = await db.batch(statements);
    const changed = method === "PUT"
      ? Number(results[0].meta?.changes || 0) > 0
      : Number(results[1].meta?.changes || 0) > 0;
    return json({ updated: changed, role: assignedRole });
  } catch (error) {
    if (String(error?.message || "").includes("cannot_remove_last_active_admin")) {
      return json({ erro: "Não é permitido remover ou rebaixar o último administrador ativo." }, 409);
    }
    throw error;
  }
}

async function readBody(request) {
  if (!isJsonContentType(request)) return { response: json({ erro: "JSON obrigatório." }, 415) };
  try {
    const body = await readJsonBody(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { response: json({ erro: "Dados inválidos." }, 400) };
    }
    return { body };
  } catch (error) {
    return {
      response: json(
        { erro: error.status === 413 ? "Requisição muito grande." : "JSON inválido." },
        error.status === 413 ? 413 : 400
      )
    };
  }
}

async function writeAudit(db, admin, action, targetType, targetId, details = {}) {
  await db.prepare(`
    INSERT INTO admin_audit_log
      (id, actor_user_id, action, target_type, target_id, details_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(
    crypto.randomUUID(),
    admin.user.id,
    action,
    targetType,
    targetId || null,
    JSON.stringify(details)
  ).run();
}

function listPlans(db) {
  return db.prepare(`
    SELECT plan_id AS id, name, price_cents AS priceCents, credits,
           credit_validity_days AS creditValidityDays, active, updated_at AS updatedAt
    FROM billing_plans
    ORDER BY CASE plan_id
      WHEN 'inicial' THEN 1 WHEN 'profissional' THEN 2 WHEN 'agencia' THEN 3 ELSE 4
    END, name
  `).all();
}

async function handleDashboard(db, url) {
  const clauses = [];
  const values = [];
  if (!addDateFilters(url, "p.created_at", clauses, values)) {
    return json({ erro: "Período inválido." }, 400);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const [orders, users, credits] = await Promise.all([
    db.prepare(`
      SELECT COUNT(*) AS total,
        SUM(CASE WHEN p.provider_status = 'approved' THEN 1 ELSE 0 END) AS approved,
        SUM(CASE WHEN p.provider_status IN ('pending', 'in_process', 'authorized') THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN p.provider_status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
        SUM(CASE WHEN p.provider_status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
        SUM(CASE WHEN p.provider_status IN ('refunded', 'charged_back') THEN 1 ELSE 0 END) AS refundedOrDisputed,
        SUM(CASE WHEN p.provider_status = 'in_mediation' THEN 1 ELSE 0 END) AS contested,
        SUM(CASE WHEN p.provider_status = 'approved'
          THEN p.amount_cents - p.refunded_amount_cents ELSE 0 END) AS netRevenueCents
      FROM payment_orders p ${where}
    `).bind(...values).first(),
    db.prepare(`
      SELECT COUNT(*) AS total,
        SUM(CASE WHEN account_status = 'active' THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN account_status = 'blocked' THEN 1 ELSE 0 END) AS blocked
      FROM users
    `).first(),
    db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM user_credits WHERE consumed_at IS NULL AND revoked_at IS NULL AND datetime(expires_at) > CURRENT_TIMESTAMP)
        + (SELECT COUNT(*) FROM admin_credits WHERE consumed_at IS NULL AND revoked_at IS NULL AND datetime(expires_at) > CURRENT_TIMESTAMP) AS available,
        (SELECT COUNT(*) FROM user_credits WHERE consumed_at IS NOT NULL)
        + (SELECT COUNT(*) FROM admin_credits WHERE consumed_at IS NOT NULL) AS consumed,
        (SELECT COUNT(*) FROM user_credits WHERE consumed_at IS NULL AND revoked_at IS NULL AND datetime(expires_at) <= CURRENT_TIMESTAMP)
        + (SELECT COUNT(*) FROM admin_credits WHERE consumed_at IS NULL AND revoked_at IS NULL AND datetime(expires_at) <= CURRENT_TIMESTAMP) AS expired,
        (SELECT COUNT(*) FROM user_credits WHERE revoked_at IS NOT NULL)
        + (SELECT COUNT(*) FROM admin_credits WHERE revoked_at IS NOT NULL) AS revoked
    `).first()
  ]);
  return json({ orders, users, credits });
}

async function handleUsers(db, request, url, method, admin, path) {
  const permissionError = requirePermission(admin, "users:read");
  if (permissionError) return permissionError;
  const match = /^\/api\/admin\/users\/([^/]+)(?:\/status)?$/.exec(path);
  if (method === "GET" && match && path !== "/api/admin/users" && !path.endsWith("/status")) {
    if (!ID_RE.test(match[1])) return json({ erro: "Usuário não encontrado." }, 404);
    const user = await db.prepare(`
      SELECT id, email, display_name AS name, account_status AS status,
             blocked_reason AS blockedReason, created_at AS createdAt
      FROM users WHERE id = ? LIMIT 1
    `).bind(match[1]).first();
    if (!user) return json({ erro: "Usuário não encontrado." }, 404);
    const credits = await db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM user_credits WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND datetime(expires_at) > CURRENT_TIMESTAMP)
        + (SELECT COUNT(*) FROM admin_credits WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND datetime(expires_at) > CURRENT_TIMESTAMP) AS available,
        (SELECT COUNT(*) FROM user_credits WHERE user_id = ? AND consumed_at IS NOT NULL)
        + (SELECT COUNT(*) FROM admin_credits WHERE user_id = ? AND consumed_at IS NOT NULL) AS consumed,
        (SELECT COUNT(*) FROM user_credits WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND datetime(expires_at) <= CURRENT_TIMESTAMP)
        + (SELECT COUNT(*) FROM admin_credits WHERE user_id = ? AND consumed_at IS NULL AND revoked_at IS NULL AND datetime(expires_at) <= CURRENT_TIMESTAMP) AS expired,
        (SELECT COUNT(*) FROM user_credits WHERE user_id = ? AND revoked_at IS NOT NULL)
        + (SELECT COUNT(*) FROM admin_credits WHERE user_id = ? AND revoked_at IS NOT NULL) AS revoked
    `).bind(...Array(8).fill(user.id)).first();
    const orders = await db.prepare(`
      SELECT id, plan_id AS planId, amount_cents AS amountCents, credits,
             provider_status AS status, refunded_amount_cents AS refundedAmountCents,
             created_at AS createdAt
      FROM payment_orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 50
    `).bind(user.id).all();
    return json({ user, credits, orders: orders.results || [] });
  }
  if (method === "GET" && path === "/api/admin/users") {
    const page = parsePage(url);
    if (!page) return json({ erro: "Paginação inválida." }, 400);
    const q = url.searchParams.get("q")?.trim().slice(0, 120);
    const clauses = q
      ? "WHERE instr(lower(email), lower(?)) > 0 OR instr(lower(id), lower(?)) > 0 OR instr(lower(display_name), lower(?)) > 0"
      : "";
    const bindings = q ? [q, q, q, page.limit, page.offset] : [page.limit, page.offset];
    const users = await db.prepare(`
      SELECT id, email, display_name AS name, account_status AS status,
             created_at AS createdAt
      FROM users ${clauses}
      ORDER BY created_at DESC LIMIT ? OFFSET ?
    `).bind(...bindings).all();
    return json({ users: users.results || [], page: page.page, limit: page.limit });
  }
  if (method === "POST" && match && path.endsWith("/status")) {
    const manageError = requirePermission(admin, "users:manage");
    if (manageError) return manageError;
    const userId = match[1];
    if (!ID_RE.test(userId) || userId === admin.user.id) {
      return json({ erro: "Operação de bloqueio inválida." }, 400);
    }
    const parsed = await readBody(request);
    if (parsed.response) return parsed.response;
    const { blocked, reason } = parsed.body;
    if (typeof blocked !== "boolean" || typeof reason !== "string" ||
        reason.trim().length < 10 || reason.trim().length > 500 ||
        Object.keys(parsed.body).some(key => !["blocked", "reason"].includes(key))) {
      return json({ erro: "Informe o estado e uma justificativa entre 10 e 500 caracteres." }, 400);
    }
    const target = await db.prepare(`
      SELECT u.account_status, r.role
      FROM users u LEFT JOIN admin_roles r ON r.user_id = u.id
      WHERE u.id = ? LIMIT 1
    `).bind(userId).first();
    if (!target) return json({ erro: "Usuário não encontrado." }, 404);
    if (target.role === "admin" && admin.role !== "admin") {
      return json({ erro: "Somente um administrador pode alterar outra conta administrativa." }, 403);
    }
    if (blocked && target.role === "admin") {
      const activeAdmins = await db.prepare(`
        SELECT COUNT(*) AS count FROM admin_roles r JOIN users u ON u.id = r.user_id
        WHERE r.role = 'admin' AND u.account_status = 'active'
      `).first();
      if (Number(activeAdmins?.count || 0) <= 1) {
        return json({ erro: "Não é permitido bloquear o último administrador ativo." }, 409);
      }
    }
    const status = blocked ? "blocked" : "active";
    if (target.account_status === status) return json({ updated: false, status });
    const now = new Date().toISOString();
    const statements = [
      db.prepare(`
        UPDATE users SET account_status = ?, blocked_reason = ?, updated_at = ?
        WHERE id = ?
      `).bind(status, blocked ? reason.trim() : null, now, userId)
    ];
    if (blocked) {
      statements.push(db.prepare(`
        UPDATE user_sessions SET revoked_at = ?
        WHERE user_id = ? AND revoked_at IS NULL
      `).bind(now, userId));
    }
    statements.push(db.prepare(`
      INSERT INTO admin_audit_log
        (id, actor_user_id, action, target_type, target_id, details_json)
      VALUES (?, ?, ?, 'user', ?, ?)
    `).bind(
      crypto.randomUUID(), admin.user.id, blocked ? "user.block" : "user.unblock",
      userId, JSON.stringify({ reason: reason.trim() })
    ));
    try {
      await db.batch(statements);
    } catch (error) {
      if (String(error?.message || "").includes("cannot_block_last_active_admin")) {
        return json({ erro: "Não é permitido bloquear o último administrador ativo." }, 409);
      }
      throw error;
    }
    return json({ updated: true, status });
  }
  return json({ erro: "Rota administrativa não encontrada." }, 404);
}

async function handleOrders(db, url, method, admin, path) {
  const permissionError = requirePermission(admin, "billing:read");
  if (permissionError) return permissionError;
  if (method !== "GET") return json({ erro: "Método não permitido." }, 405);
  const page = parsePage(url);
  const filter = queryFilter(url, { dateColumn: "p.created_at", status: true });
  if (!page || !filter) return json({ erro: "Filtros inválidos." }, 400);
  const isPayments = path === "/api/admin/payments";
  const rows = await db.prepare(`
    SELECT p.id, p.user_id AS userId, u.email, u.display_name AS name,
           p.plan_id AS planId, p.amount_cents AS amountCents, p.credits,
           p.provider_payment_id AS paymentId, p.provider_preference_id AS preferenceId,
           p.provider_status AS status, p.provider_status_detail AS statusDetail,
           p.refunded_amount_cents AS refundedAmountCents,
           p.created_at AS createdAt, p.approved_at AS approvedAt,
           p.credit_expires_at AS creditsExpireAt,
           p.last_reconciled_at AS lastReconciledAt,
           COALESCE(a.status, p.provider_status) AS attemptStatus
    FROM payment_orders p
    JOIN users u ON u.id = p.user_id
    LEFT JOIN payment_attempts a ON a.provider_payment_id = p.provider_payment_id
    ${filter.where}
    ORDER BY p.created_at DESC LIMIT ? OFFSET ?
  `).bind(...filter.values, page.limit, page.offset).all();
  return json({
    [isPayments ? "payments" : "orders"]: rows.results || [],
    page: page.page,
    limit: page.limit
  });
}

async function handleCredits(db, request, url, method, admin, path) {
  if (path === "/api/admin/credits/adjust" && method === "POST") {
    const permissionError = requirePermission(admin, "credits:adjust");
    if (permissionError) return permissionError;
    const parsed = await readBody(request);
    if (parsed.response) return parsed.response;
    const { userId, delta, reason } = parsed.body;
    if (typeof userId !== "string" || !ID_RE.test(userId) ||
        userId === admin.user.id ||
        !Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 1000 ||
        typeof reason !== "string" || reason.trim().length < 10 || reason.trim().length > 500 ||
        Object.keys(parsed.body).some(key => !["userId", "delta", "reason"].includes(key))) {
      return json({ erro: "Usuário, quantidade (até 1.000) e justificativa são obrigatórios." }, 400);
    }
    const target = await db.prepare("SELECT id FROM users WHERE id = ? LIMIT 1").bind(userId).first();
    if (!target) return json({ erro: "Usuário não encontrado." }, 404);
    const adjustmentId = crypto.randomUUID();
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.parse(now) + 30 * 86400000).toISOString();
    const statements = [
      db.prepare(`
        INSERT INTO admin_credit_adjustments
          (id, user_id, actor_user_id, delta, credit_validity_days, reason, created_at)
        VALUES (?, ?, ?, ?, 30, ?, ?)
      `).bind(adjustmentId, userId, admin.user.id, delta, reason.trim(), now)
    ];
    if (delta > 0) {
      statements.push(db.prepare(`
        INSERT INTO admin_credits (id, user_id, adjustment_id, expires_at, created_at)
        WITH RECURSIVE seq(n) AS (
          SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?
        )
        SELECT lower(hex(randomblob(16))), ?, ?, ?, ? FROM seq
      `).bind(delta, userId, adjustmentId, expiresAt, now));
      statements.push(db.prepare(`
        INSERT INTO admin_credit_events
          (id, credit_id, user_id, actor_user_id, adjustment_id, event_type, reason, occurred_at)
        SELECT lower(hex(randomblob(16))), id, user_id, ?, adjustment_id,
               'granted', NULL, created_at
        FROM admin_credits WHERE adjustment_id = ?
      `).bind(admin.user.id, adjustmentId));
    }
    statements.push(db.prepare(`
      INSERT INTO admin_audit_log
        (id, actor_user_id, action, target_type, target_id, details_json)
      VALUES (?, ?, 'credits.adjust', 'user', ?, ?)
    `).bind(
      crypto.randomUUID(), admin.user.id, userId,
      JSON.stringify({ adjustmentId, delta, reason: reason.trim() })
    ));
    try {
      await db.batch(statements);
    } catch (error) {
      if (String(error?.message || "").includes("insufficient_available_credits")) {
        return json({ erro: "Saldo disponível insuficiente para retirar essa quantidade." }, 409);
      }
      throw error;
    }
    return json({ adjustmentId, delta, expiresAt: delta > 0 ? expiresAt : null }, 201);
  }
  const permissionError = requirePermission(admin, "credits:read");
  if (permissionError) return permissionError;
  if (method !== "GET" || path !== "/api/admin/credits") {
    return json({ erro: "Rota administrativa não encontrada." }, 404);
  }
  const page = parsePage(url);
  if (!page) return json({ erro: "Paginação inválida." }, 400);
  const q = url.searchParams.get("q")?.trim().slice(0, 120);
  const clauses = q
    ? "WHERE instr(lower(u.email), lower(?)) > 0 OR instr(lower(u.id), lower(?)) > 0"
    : "";
  const bindings = q ? [q, q, page.limit, page.offset] : [page.limit, page.offset];
  const users = await db.prepare(`
    SELECT u.id, u.email, u.display_name AS name,
      (SELECT COUNT(*) FROM user_credits c WHERE c.user_id = u.id AND c.consumed_at IS NULL
        AND c.revoked_at IS NULL AND datetime(c.expires_at) > CURRENT_TIMESTAMP)
      + (SELECT COUNT(*) FROM admin_credits c WHERE c.user_id = u.id AND c.consumed_at IS NULL
        AND c.revoked_at IS NULL AND datetime(c.expires_at) > CURRENT_TIMESTAMP) AS available,
      (SELECT COUNT(*) FROM user_credits c WHERE c.user_id = u.id AND c.consumed_at IS NOT NULL)
      + (SELECT COUNT(*) FROM admin_credits c WHERE c.user_id = u.id AND c.consumed_at IS NOT NULL) AS consumed,
      (SELECT COUNT(*) FROM user_credits c WHERE c.user_id = u.id AND c.consumed_at IS NULL
        AND c.revoked_at IS NULL AND datetime(c.expires_at) <= CURRENT_TIMESTAMP)
      + (SELECT COUNT(*) FROM admin_credits c WHERE c.user_id = u.id AND c.consumed_at IS NULL
        AND c.revoked_at IS NULL AND datetime(c.expires_at) <= CURRENT_TIMESTAMP) AS expired,
      (SELECT COUNT(*) FROM user_credits c WHERE c.user_id = u.id AND c.revoked_at IS NOT NULL)
      + (SELECT COUNT(*) FROM admin_credits c WHERE c.user_id = u.id AND c.revoked_at IS NOT NULL) AS revoked
    FROM users u ${clauses}
    ORDER BY u.created_at DESC LIMIT ? OFFSET ?
  `).bind(...bindings).all();
  return json({ users: users.results || [], page: page.page, limit: page.limit });
}

async function handlePlans(db, request, method, admin, path) {
  if (path === "/api/admin/plans" && method === "GET") {
    const denied = requirePermission(admin, "plans:manage");
    if (denied) return denied;
    const result = await listPlans(db);
    return json({ plans: result.results || [] });
  }
  const match = /^\/api\/admin\/plans\/([a-z]+)$/.exec(path);
  if (method !== "PUT" || !match) return json({ erro: "Rota administrativa não encontrada." }, 404);
  const denied = requirePermission(admin, "plans:manage");
  if (denied) return denied;
  const parsed = await readBody(request);
  if (parsed.response) return parsed.response;
  const body = parsed.body;
  if (!["inicial", "profissional", "agencia"].includes(match[1]) ||
      !Number.isSafeInteger(body.priceCents) || body.priceCents < 100 || body.priceCents > 10000000 ||
      !Number.isSafeInteger(body.credits) || body.credits < 1 || body.credits > 100000 ||
      !Number.isSafeInteger(body.creditValidityDays) ||
      body.creditValidityDays < 1 || body.creditValidityDays > 3650 ||
      typeof body.active !== "boolean" ||
      Object.keys(body).some(key => !["priceCents", "credits", "creditValidityDays", "active"].includes(key))) {
    return json({ erro: "Dados do plano inválidos." }, 400);
  }
  const result = await db.batch([
    db.prepare(`
      UPDATE billing_plans
      SET price_cents = ?, credits = ?, credit_validity_days = ?, active = ?,
          updated_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE plan_id = ?
    `).bind(body.priceCents, body.credits, body.creditValidityDays, Number(body.active), admin.user.id, match[1]),
    db.prepare(`
      INSERT INTO admin_audit_log
        (id, actor_user_id, action, target_type, target_id, details_json)
      SELECT ?, ?, 'plan.update', 'plan', ?, ?
      WHERE EXISTS (SELECT 1 FROM billing_plans WHERE plan_id = ?)
    `).bind(
      crypto.randomUUID(), admin.user.id, match[1],
      JSON.stringify({
        priceCents: body.priceCents, credits: body.credits,
        creditValidityDays: body.creditValidityDays, active: body.active
      }),
      match[1]
    )
  ]);
  if (!result[0].meta?.changes) return json({ erro: "Plano não encontrado." }, 404);
  const plan = await db.prepare(`
    SELECT plan_id AS id, name, price_cents AS priceCents, credits,
           credit_validity_days AS creditValidityDays, active
    FROM billing_plans WHERE plan_id = ?
  `).bind(match[1]).first();
  return json({ plan });
}

async function handleReviews(db, request, method, admin, path) {
  if (path === "/api/admin/reviews" && method === "GET") {
    const denied = requirePermission(admin, "billing:read");
    if (denied) return denied;
    const status = new URL(request.url).searchParams.get("status") || "open";
    if (!["open", "resolved", "all"].includes(status)) return json({ erro: "Filtro inválido." }, 400);
    const query = status === "all" ? "" : "WHERE r.status = ?";
    const rows = await db.prepare(`
      SELECT r.id, r.order_id AS orderId, r.user_id AS userId, u.email,
             r.provider_payment_id AS paymentId, r.review_type AS type, r.status,
             r.affected_credits AS affectedCredits, r.resolution_note AS resolutionNote,
             r.created_at AS createdAt, r.updated_at AS updatedAt
      FROM billing_review_cases r JOIN users u ON u.id = r.user_id
      ${query} ORDER BY r.created_at DESC LIMIT 200
    `).bind(...(status === "all" ? [] : [status])).all();
    return json({ cases: rows.results || [] });
  }
  const match = /^\/api\/admin\/reviews\/([^/]+)\/resolve$/.exec(path);
  if (method !== "POST" || !match) return json({ erro: "Rota administrativa não encontrada." }, 404);
  const denied = requirePermission(admin, "reviews:manage");
  if (denied) return denied;
  if (!ID_RE.test(match[1])) return json({ erro: "Caso não encontrado." }, 404);
  const parsed = await readBody(request);
  if (parsed.response) return parsed.response;
  const note = parsed.body.reason;
  if (typeof note !== "string" || note.trim().length < 10 || note.trim().length > 500) {
    return json({ erro: "Informe uma resolução entre 10 e 500 caracteres." }, 400);
  }
  if (Object.keys(parsed.body).some(key => key !== "reason")) {
    return json({ erro: "Campos não permitidos." }, 400);
  }
  const resolvedAt = new Date().toISOString();
  const result = await db.batch([
    db.prepare(`
      UPDATE billing_review_cases
      SET status = 'resolved', resolution_note = ?, resolved_by = ?, updated_at = ?
      WHERE id = ? AND status = 'open'
    `).bind(note.trim(), admin.user.id, resolvedAt, match[1]),
    db.prepare(`
      INSERT INTO admin_audit_log
        (id, actor_user_id, action, target_type, target_id, details_json)
      SELECT ?, ?, 'billing.review.resolve', 'billing_review_case', ?, '{}'
      WHERE EXISTS (
        SELECT 1 FROM billing_review_cases
        WHERE id = ? AND status = 'resolved' AND updated_at = ?
      )
    `).bind(crypto.randomUUID(), admin.user.id, match[1], match[1], resolvedAt)
  ]);
  if (!result[0].meta?.changes) return json({ erro: "Caso inexistente ou já resolvido." }, 404);
  return json({ resolved: true, note: note.trim() });
}

async function handleAudit(db, url, method, admin, path) {
  if (method !== "GET" || path !== "/api/admin/audit") {
    return json({ erro: "Rota administrativa não encontrada." }, 404);
  }
  const denied = requirePermission(admin, "audit:read");
  if (denied) return denied;
  const page = parsePage(url);
  const clauses = [];
  const values = [];
  if (!page || !addDateFilters(url, "a.created_at", clauses, values)) {
    return json({ erro: "Filtros inválidos." }, 400);
  }
  const q = url.searchParams.get("q")?.trim().slice(0, 120);
  if (q) {
    clauses.push(`(
      instr(lower(a.action), lower(?)) > 0 OR
      instr(lower(a.target_id), lower(?)) > 0 OR
      instr(lower(u.email), lower(?)) > 0
    )`);
    values.push(q, q, q);
  }
  const rows = await db.prepare(`
    SELECT a.id, a.action, a.target_type AS targetType, a.target_id AS targetId,
           a.details_json AS details, a.created_at AS createdAt,
           u.email AS actorEmail, a.actor_user_id AS actorId
    FROM admin_audit_log a JOIN users u ON u.id = a.actor_user_id
    ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
    ORDER BY a.created_at DESC LIMIT ? OFFSET ?
  `).bind(...values, page.limit, page.offset).all();
  return json({ events: rows.results || [], page: page.page, limit: page.limit });
}

async function handleWebhooks(db, url, method, admin, path) {
  if (method !== "GET" || path !== "/api/admin/webhooks") {
    return json({ erro: "Rota administrativa não encontrada." }, 404);
  }
  const denied = requirePermission(admin, "webhooks:read");
  if (denied) return denied;
  const page = parsePage(url);
  if (!page) return json({ erro: "Paginação inválida." }, 400);
  const rows = await db.prepare(`
    SELECT id, request_id_hash AS requestFingerprint, data_id_hash AS paymentFingerprint,
           topic, outcome, http_status AS status, received_at AS receivedAt
    FROM admin_webhook_events
    ORDER BY received_at DESC LIMIT ? OFFSET ?
  `).bind(page.limit, page.offset).all();
  const failed = await db.prepare(`
    SELECT COUNT(*) AS count FROM admin_webhook_events WHERE outcome = 'failed'
  `).first();
  return json({ events: rows.results || [], failed: Number(failed?.count || 0) });
}

function configuredRate(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const rate = Number(value);
  return Number.isFinite(rate) && rate >= 0 ? rate : null;
}

async function handleUsage(db, env, url, method, admin, path) {
  if (method !== "GET" || path !== "/api/admin/usage") {
    return json({ erro: "Rota administrativa não encontrada." }, 404);
  }
  const denied = requirePermission(admin, "usage:read");
  if (denied) return denied;
  const clauses = [];
  const values = [];
  if (!addDateFilters(url, "created_at", clauses, values)) {
    return json({ erro: "Período inválido." }, 400);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const [totals, models] = await Promise.all([
    db.prepare(`
      SELECT COUNT(*) AS requests,
             SUM(CASE WHEN http_status >= 400 THEN 1 ELSE 0 END) AS failed,
             SUM(input_tokens) AS inputTokens,
             SUM(output_tokens) AS outputTokens
      FROM gemini_usage_events ${where}
    `).bind(...values).first(),
    db.prepare(`
      SELECT model, COUNT(*) AS requests,
             SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens
      FROM gemini_usage_events ${where}
      GROUP BY model ORDER BY requests DESC LIMIT 20
    `).bind(...values).all()
  ]);
  const inputRate = configuredRate(env.GEMINI_INPUT_USD_PER_MILLION);
  const outputRate = configuredRate(env.GEMINI_OUTPUT_USD_PER_MILLION);
  const hasRates = inputRate !== null && outputRate !== null;
  const estimate = row => hasRates && row.inputTokens !== null && row.outputTokens !== null
    ? Number((
      Number(row.inputTokens || 0) * inputRate / 1000000 +
      Number(row.outputTokens || 0) * outputRate / 1000000
    ).toFixed(6))
    : null;
  return json({
    totals: {
      ...totals,
      estimatedCostUsd: estimate(totals || {}),
      costRatesConfigured: hasRates
    },
    models: (models.results || []).map(model => ({
      ...model,
      estimatedCostUsd: estimate(model)
    }))
  });
}

async function handleExport(db, url, method, admin, path) {
  if (method !== "GET" || path !== "/api/admin/export.csv") {
    return json({ erro: "Rota administrativa não encontrada." }, 404);
  }
  const type = url.searchParams.get("type");
  if (type === "users") {
    const denied = requirePermission(admin, "users:read");
    if (denied) return denied;
    const rows = await db.prepare(`
      SELECT id, email, display_name, account_status, created_at
      FROM users ORDER BY created_at DESC LIMIT 5000
    `).all();
    return csvResponse("usuarios.csv", ["id", "email", "nome", "status", "criado_em"],
      (rows.results || []).map(row => [row.id, row.email, row.display_name, row.account_status, row.created_at]));
  }
  if (type === "orders") {
    const denied = requirePermission(admin, "billing:read");
    if (denied) return denied;
    const filter = queryFilter(url, { dateColumn: "p.created_at", status: true });
    if (!filter) return json({ erro: "Filtros inválidos." }, 400);
    const rows = await db.prepare(`
      SELECT p.id, u.email, p.plan_id, p.amount_cents, p.credits,
             p.provider_status, p.provider_payment_id, p.created_at, p.refunded_amount_cents
      FROM payment_orders p JOIN users u ON u.id = p.user_id
      ${filter.where}
      ORDER BY p.created_at DESC LIMIT 5000
    `).bind(...filter.values).all();
    return csvResponse("pedidos.csv",
      ["pedido", "email", "plano", "valor_centavos", "creditos", "status", "pagamento", "criado_em", "estornado_centavos"],
      (rows.results || []).map(row => [
        row.id, row.email, row.plan_id, row.amount_cents, row.credits,
        row.provider_status, row.provider_payment_id, row.created_at, row.refunded_amount_cents
      ]));
  }
  if (type === "credits") {
    const denied = requirePermission(admin, "credits:read");
    if (denied) return denied;
    const rows = await db.prepare(`
      SELECT u.id, u.email,
        (SELECT COUNT(*) FROM user_credits c WHERE c.user_id = u.id AND c.consumed_at IS NULL
          AND c.revoked_at IS NULL AND datetime(c.expires_at) > CURRENT_TIMESTAMP)
        + (SELECT COUNT(*) FROM admin_credits c WHERE c.user_id = u.id AND c.consumed_at IS NULL
          AND c.revoked_at IS NULL AND datetime(c.expires_at) > CURRENT_TIMESTAMP) AS available,
        (SELECT COUNT(*) FROM user_credits c WHERE c.user_id = u.id AND c.consumed_at IS NOT NULL)
        + (SELECT COUNT(*) FROM admin_credits c WHERE c.user_id = u.id AND c.consumed_at IS NOT NULL) AS consumed,
        (SELECT COUNT(*) FROM user_credits c WHERE c.user_id = u.id AND c.consumed_at IS NULL
          AND c.revoked_at IS NULL AND datetime(c.expires_at) <= CURRENT_TIMESTAMP)
        + (SELECT COUNT(*) FROM admin_credits c WHERE c.user_id = u.id AND c.consumed_at IS NULL
          AND c.revoked_at IS NULL AND datetime(c.expires_at) <= CURRENT_TIMESTAMP) AS expired,
        (SELECT COUNT(*) FROM user_credits c WHERE c.user_id = u.id AND c.revoked_at IS NOT NULL)
        + (SELECT COUNT(*) FROM admin_credits c WHERE c.user_id = u.id AND c.revoked_at IS NOT NULL) AS revoked
      FROM users u ORDER BY u.created_at DESC LIMIT 5000
    `).all();
    return csvResponse("creditos.csv",
      ["usuario", "email", "disponiveis", "utilizados", "expirados", "revogados"],
      (rows.results || []).map(row => [
        row.id, row.email, row.available, row.consumed, row.expired, row.revoked
      ]));
  }
  if (type === "audit") {
    const denied = requirePermission(admin, "audit:read");
    if (denied) return denied;
    const rows = await db.prepare(`
      SELECT id, actor_user_id, action, target_type, target_id, details_json, created_at
      FROM admin_audit_log ORDER BY created_at DESC LIMIT 5000
    `).all();
    return csvResponse("auditoria-administrativa.csv",
      ["id", "ator", "acao", "tipo_alvo", "alvo", "detalhes", "data"],
      (rows.results || []).map(row => [
        row.id, row.actor_user_id, row.action, row.target_type, row.target_id, row.details_json, row.created_at
      ]));
  }
  return json({ erro: "Tipo de relatório inválido." }, 400);
}

export async function handleAdminApi(request, env) {
  const url = new URL(request.url);
  if (!env.DB) return json({ erro: "Banco administrativo indisponível." }, 503);
  const limit = await checkAuthRateLimit(request, env, "admin");
  if (!limit.allowed) return json({ erro: limit.error }, limit.status);
  if (request.method !== "GET" &&
      request.headers.get("Origin") !== url.origin) {
    return json({ erro: "Origem não autorizada." }, 403);
  }
  try {
    const admin = await authenticatedAdmin(request, env);
    if (admin.response) return admin.response;
    const path = url.pathname;
    if (path === "/api/admin/me" && request.method === "GET") {
      const denied = requirePermission(admin, "dashboard:read");
      if (denied) return denied;
      return json({
        user: { id: admin.user.id, email: admin.user.email, name: admin.user.display_name },
        role: admin.role,
        permissions: [...admin.permissions]
      });
    }
    if (path === "/api/admin/dashboard" && request.method === "GET") {
      const denied = requirePermission(admin, "dashboard:read");
      return denied || await handleDashboard(env.DB, url);
    }
    if (path === "/api/admin/roles" || /^\/api\/admin\/users\/[^/]+\/role$/.test(path)) {
      return await handleRoles(env.DB, request, request.method, admin, path);
    }
    if (path === "/api/admin/users" || path.startsWith("/api/admin/users/")) {
      return await handleUsers(env.DB, request, url, request.method, admin, path);
    }
    if (path === "/api/admin/plans" || path.startsWith("/api/admin/plans/")) {
      return await handlePlans(env.DB, request, request.method, admin, path);
    }
    if (path === "/api/admin/orders" || path === "/api/admin/payments") {
      return await handleOrders(env.DB, url, request.method, admin, path);
    }
    if (path === "/api/admin/credits" || path === "/api/admin/credits/adjust") {
      return await handleCredits(env.DB, request, url, request.method, admin, path);
    }
    if (path === "/api/admin/reviews" || path.startsWith("/api/admin/reviews/")) {
      return await handleReviews(env.DB, request, request.method, admin, path);
    }
    if (path === "/api/admin/audit" || path === "/api/admin/export.csv") {
      return path.endsWith("export.csv")
        ? await handleExport(env.DB, url, request.method, admin, path)
        : await handleAudit(env.DB, url, request.method, admin, path);
    }
    if (path === "/api/admin/webhooks") {
      return await handleWebhooks(env.DB, url, request.method, admin, path);
    }
    if (path === "/api/admin/usage") {
      return await handleUsage(env.DB, env, url, request.method, admin, path);
    }
    if (path === "/api/admin/reconcile" && request.method === "POST") {
      const denied = requirePermission(admin, "billing:reconcile");
      if (denied) return denied;
      if (env.ENABLE_BILLING_RECONCILIATION !== "true") {
        return json({ erro: "Reconciliação desativada neste ambiente." }, 503);
      }
      const result = await reconcilePayments({ db: env.DB, env });
      await writeAudit(env.DB, admin, "billing.reconcile", "payment_orders", null, {
        checked: result.checked, updated: result.updated, failed: result.failed
      });
      return json({
        checked: result.checked,
        updated: result.updated,
        failed: result.failed
      }, result.status);
    }
    return json({ erro: "Rota administrativa não encontrada." }, 404);
  } catch (error) {
    console.error("Falha na API administrativa:", error?.name || "erro");
    return json({ erro: "Operação administrativa temporariamente indisponível." }, 503);
  }
}
