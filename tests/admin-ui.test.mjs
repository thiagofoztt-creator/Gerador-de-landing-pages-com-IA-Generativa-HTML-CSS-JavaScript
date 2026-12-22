import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Window } from "happy-dom";
import adminHtml from "../public/admin/index.html?raw";

const BASE = "http://127.0.0.1:8790";
const permissions = [
  "dashboard:read", "users:read", "users:manage", "billing:read", "plans:manage",
  "credits:read", "credits:adjust", "reviews:manage", "webhooks:read",
  "billing:reconcile", "audit:read", "usage:read", "admin:manage"
];
const userId = "00000000-0000-4000-8000-000000000001";

let dom;
let calls;
let promptResponse;
let confirmResponse;
let scenario;
let failures;

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function routeFetch(path, options = {}) {
  const method = options.method || "GET";
  calls.push({ path, method, options });
  const failure = failures.find(([prefix]) => path.startsWith(prefix));
  if (failure) {
    return failure[1] === "invalid-json"
      ? new Response("{", { status: 500 })
      : response({ erro: "Falha sintética de autorização" }, failure[1]);
  }
  if (path === "/api/admin/me") {
    if (scenario === "unauthorized") {
      return response({ erro: "Sessão administrativa inválida" }, 401);
    }
    return response({
      user: {
        id: userId, email: "admin@example.test",
        name: scenario === "sparse" ? null : "Admin de teste"
      },
      role: scenario === "restricted" ? "analyst" : "admin",
      permissions: scenario === "restricted"
        ? ["dashboard:read", "users:read", "billing:read", "credits:read", "webhooks:read", "usage:read"]
        : permissions
    });
  }
  if (path.startsWith("/api/admin/dashboard")) {
    if (scenario === "sparse") return response({});
    return response({
      orders: { total: 2, approved: 1, pending: 1, netRevenueCents: 3000 },
      users: { total: 2, active: 2, blocked: 0 },
      credits: { available: 10, consumed: 1, expired: 0, revoked: 0 }
    });
  }
  if (path === "/api/admin/users" || path.startsWith("/api/admin/users?")) {
    if (scenario === "sparse") {
      return response({ users: [{
        id: userId, email: "cliente@example.test", name: null,
        status: "blocked", createdAt: "data-inválida"
      }] });
    }
    return response({ users: [{
      id: userId, email: "<img src=x onerror=alert(1)>", name: "Cliente teste",
      status: "active", createdAt: "2026-01-01T00:00:00.000Z"
    }] });
  }
  if (path === `/api/admin/users/${userId}`) {
    return response({
      user: { id: userId, email: "cliente@example.test", name: "Cliente", status: "active" },
      credits: { available: 10, consumed: 1, expired: 0, revoked: 0 }
    });
  }
  if (path === "/api/admin/roles") {
    if (scenario === "sparse") {
      return response({ roles: [{
        userId, email: null, status: null, role: "support", assignedAt: null
      }] });
    }
    return response({ roles: [{
      userId, email: "admin@example.test", status: "active", role: "admin",
      assignedAt: "2026-01-01T00:00:00.000Z"
    }] });
  }
  if (path === "/api/admin/plans") {
    if (scenario === "sparse") return response({});
    return response({ plans: [{
      id: "inicial", name: "Inicial", priceCents: 3000,
      credits: 10, creditValidityDays: 30, active: true
    }] });
  }
  if (path === "/api/admin/orders" || path === "/api/admin/payments") {
    if (scenario === "sparse") {
      return response({ orders: [{
        id: "pedido-sintetico", email: null, planId: null, amountCents: 0,
        status: null, createdAt: "data-inválida", credits: null
      }] });
    }
    return response({ [path.endsWith("payments") ? "payments" : "orders"]: [{
      id: "pedido-sintetico", email: "cliente@example.test", planId: "inicial",
      amountCents: 3000, status: "approved",
      createdAt: "2026-01-01T00:00:00.000Z", credits: 10
    }] });
  }
  if (path.startsWith("/api/admin/credits")) {
    if (scenario === "sparse" && method === "GET") return response({});
    return response({ users: [{
      id: userId, email: "cliente@example.test",
      available: 10, consumed: 1, expired: 0, revoked: 0
    }], adjustmentId: "ajuste-sintetico", expiresAt: "2026-02-01T00:00:00.000Z" });
  }
  if (path.startsWith("/api/admin/reviews")) {
    if (scenario === "sparse") return response({ cases: [{
      id: "00000000-0000-4000-8000-000000000003", orderId: null,
      email: null, type: null, status: null, affectedCredits: null,
      createdAt: null
    }] });
    return response({ cases: [{
      id: "00000000-0000-4000-8000-000000000002", orderId: "pedido-sintetico",
      email: "cliente@example.test", type: "partial_refund", status: "open",
      affectedCredits: 1, createdAt: "2026-01-01T00:00:00.000Z"
    }], resolved: true, note: "Revisão registrada" });
  }
  if (path === "/api/admin/webhooks") return response(
    scenario === "sparse" ? {} : {
      events: [{
        receivedAt: null, topic: "payment", outcome: "failed",
        status: 503, requestFingerprint: "fingerprint"
      }],
      failed: 1
    }
  );
  if (path === "/api/admin/usage") return response(scenario === "sparse" ? {
    totals: {}, models: [{ model: "gemini-sem-tarifas", requests: 1 }]
  } : {
    totals: {
      requests: 2, failed: 0, inputTokens: 10, outputTokens: 20,
      estimatedCostUsd: 0.0001, costRatesConfigured: true
    },
    models: [{
      model: "gemini-test", requests: 2, inputTokens: 10,
      outputTokens: 20, estimatedCostUsd: 0.0001
    }]
  });
  if (path === "/api/admin/audit") return response(scenario === "sparse" ? {
    events: [{ createdAt: null, actorEmail: null, action: null, targetType: "user", details: null }]
  } : { events: [{
    createdAt: "2026-01-01T00:00:00.000Z", actorEmail: "admin@example.test",
    action: "user.block", targetType: "user", targetId: userId, details: "reason"
  }] });
  if (path.startsWith("/api/admin/export.csv")) {
    return new Response("id,email\\n1,cliente@example.test", {
      headers: { "Content-Type": "text/csv" }
    });
  }
  if (path === "/api/auth/logout") return response({ mensagem: "Sessão encerrada" });
  return response({ updated: true, checked: 1, updated: 1, failed: 0 });
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

async function mount(mode = "admin") {
  scenario = mode;
  failures = [];
  dom = new Window({ url: `${BASE}/admin/` });
  dom.document.write(adminHtml);
  dom.document.close();
  calls = [];
  promptResponse = "Operação administrativa autorizada para teste";
  confirmResponse = true;
  dom.prompt = () => promptResponse;
  dom.confirm = () => confirmResponse;
  vi.stubGlobal("window", dom);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("FormData", dom.FormData);
  vi.stubGlobal("fetch", vi.fn((input, options) =>
    Promise.resolve(routeFetch(new URL(input, BASE).pathname +
      (new URL(input, BASE).search || ""), options))
  ));
  vi.stubGlobal("URL", dom.URL);
  dom.URL.createObjectURL = vi.fn(() => "blob:admin-report");
  dom.URL.revokeObjectURL = vi.fn();
  vi.resetModules();
  await import("../public/admin/admin.js");
  await settle();
}

function submit(form) {
  form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }));
  return settle();
}

beforeEach(async () => {
  await mount();
});

afterEach(() => {
  vi.unstubAllGlobals();
  dom.happyDOM.abort();
});

describe("painel administrativo no DOM", () => {
  it("inicializa, navega por todas as áreas e mantém texto do usuário inerte", async () => {
    expect(dom.document.querySelector("#admin-app").hidden).toBe(false);
    expect(dom.document.querySelector("#dashboard-cards").children.length).toBe(15);
    for (const view of [
      "users", "roles", "plans", "orders", "credits", "reviews",
      "webhooks", "usage", "audit"
    ]) {
      dom.document.querySelector(`[data-view="${view}"]`).click();
      await settle();
      expect(dom.document.querySelector(`#view-${view}`).hidden).toBe(false);
    }

    dom.document.querySelector('[data-view="users"]').click();
    await settle();
    expect(dom.document.querySelector("#users-rows").textContent)
      .toContain("<img src=x onerror=alert(1)>");
    expect(dom.document.querySelector("#users-rows img")).toBeNull();
    expect(calls.some(call => call.path === "/api/admin/roles")).toBe(true);
  });

  it("executa consultas e alterações administrativas pelos formulários e ações", async () => {
    dom.document.querySelector('[data-view="users"]').click();
    await settle();
    dom.document.querySelector("#users-query").value = "cliente";
    await submit(dom.document.querySelector("#users-search"));
    dom.document.querySelector('[data-user-detail]').click();
    await settle();
    expect(dom.document.querySelector("#user-detail").hidden).toBe(false);

    dom.document.querySelector('[data-user-status]').click();
    await settle();
    expect(calls.some(call => call.path.endsWith("/status") && call.method === "POST")).toBe(true);
    dom.document.querySelector("[data-role-user]").click();
    await settle();
    expect(dom.document.querySelector("#role-user-id").value).toBe(userId);

    dom.document.querySelector('[data-view="roles"]').click();
    await settle();
    dom.document.querySelector("#role-user-id").value = userId;
    await submit(dom.document.querySelector("#role-form"));
    expect(calls.some(call => call.path.endsWith("/role") && call.method === "PUT")).toBe(true);
    dom.document.querySelector("[data-remove-role]").click();
    await settle();
    expect(calls.some(call => call.path.endsWith("/role") && call.method === "DELETE")).toBe(true);

    dom.document.querySelector('[data-view="plans"]').click();
    await settle();
    await submit(dom.document.querySelector("[data-plan]"));
    expect(calls.some(call => call.path === "/api/admin/plans/inicial" && call.method === "PUT")).toBe(true);

    dom.document.querySelector('[data-view="orders"]').click();
    await settle();
    await submit(dom.document.querySelector("#orders-search"));
    dom.document.querySelector("#orders-mode").click();
    await settle();
    expect(calls.some(call => call.path === "/api/admin/payments")).toBe(true);

    dom.document.querySelector('[data-view="credits"]').click();
    await settle();
    await submit(dom.document.querySelector("#credits-search"));
    dom.document.querySelector("#adjust-user-id").value = userId;
    dom.document.querySelector("#adjust-delta").value = "1";
    dom.document.querySelector("#adjust-reason").value = promptResponse;
    await submit(dom.document.querySelector("#credit-adjust-form"));
    expect(calls.some(call => call.path === "/api/admin/credits/adjust")).toBe(true);

    dom.document.querySelector('[data-view="reviews"]').click();
    await settle();
    dom.document.querySelector("[data-resolve-review]").click();
    await settle();
    expect(calls.some(call => call.path.endsWith("/resolve"))).toBe(true);

    dom.document.querySelector('[data-view="usage"]').click();
    await settle();
    dom.document.querySelector("#usage-refresh").click();
    dom.document.querySelector("#dashboard-refresh").click();
    await settle();
    dom.document.querySelector('[data-view="audit"]').click();
    await settle();
    dom.document.querySelector('[data-export="users"]').click();
    await settle();
    dom.document.querySelector('[data-export="orders"]').click();
    await settle();
    dom.document.querySelector('[data-export="credits"]').click();
    await settle();
    dom.document.querySelector('[data-export="audit"]').click();
    await settle();
    expect(calls.filter(call => call.path.startsWith("/api/admin/export.csv")).length).toBe(4);

    dom.document.querySelector("#reconcile-button").click();
    await settle();
    expect(calls.some(call => call.path === "/api/admin/reconcile")).toBe(true);
    await dom.document.querySelector("#admin-logout").click();
    expect(calls.some(call => call.path === "/api/auth/logout" && call.method === "POST")).toBe(true);
  });

  it("restringe a navegação por permissões e apresenta o acesso negado sem sessão", async () => {
    await mount("restricted");
    expect(dom.document.querySelector("#admin-app").hidden).toBe(false);
    expect(dom.document.querySelector('[data-view="roles"]').hidden).toBe(true);
    expect(dom.document.querySelector("#credit-adjust-form").hidden).toBe(true);
    dom.document.querySelector('[data-view="users"]').click();
    await settle();
    expect(dom.document.querySelector("[data-user-status]")).toBeNull();
    expect(dom.document.querySelector("[data-role-user]")).toBeNull();
    dom.document.querySelector('[data-view="reviews"]').click();
    await settle();
    expect(dom.document.querySelector("#reviews-rows").textContent).toContain("Somente consulta");

    await mount("unauthorized");
    expect(dom.document.querySelector("#admin-app").hidden).toBe(true);
    expect(dom.document.querySelector("#admin-denied").hidden).toBe(false);
    expect(dom.document.querySelector("#admin-status").textContent)
      .toContain("Sessão administrativa inválida");
  });

  it("trata respostas parciais, operações canceladas e falhas HTTP sem sucesso aparente", async () => {
    await mount("sparse");
    expect(dom.document.querySelector("#admin-identity").textContent).toContain("admin@example.test");
    expect(dom.document.querySelector("#dashboard-cards").textContent).toContain("Receita líquida");
    for (const view of ["users", "roles", "plans", "orders", "credits", "reviews", "webhooks", "usage", "audit"]) {
      dom.document.querySelector(`[data-view="${view}"]`).click();
      await settle();
    }
    expect(dom.document.querySelector("#plans-list").children.length).toBe(0);
    expect(dom.document.querySelector("#usage-cost-note").textContent)
      .toContain("Nenhuma tarifa é presumida");
    expect(dom.document.querySelector("#audit-rows").textContent).toContain("user");

    dom.document.querySelector('[data-view="users"]').click();
    await settle();
    dom.document.querySelector("[data-user-status]").click();
    await settle();
    expect(calls.some(call => call.path.endsWith("/status"))).toBe(true);
    promptResponse = null;
    dom.document.querySelector("[data-user-status]").click();
    await settle();
    expect(calls.filter(call => call.path.endsWith("/status"))).toHaveLength(1);

    dom.document.querySelector('[data-view="roles"]').click();
    await settle();
    confirmResponse = false;
    dom.document.querySelector("[data-remove-role]").click();
    await settle();
    expect(calls.some(call => call.method === "DELETE")).toBe(false);

    dom.document.querySelector("#reconcile-button").click();
    await settle();
    expect(calls.some(call => call.path === "/api/admin/reconcile")).toBe(false);
    dom.document.querySelector('[data-view="orders"]').click();
    await settle();
    dom.document.querySelector("#orders-query").value = "pedido";
    dom.document.querySelector("#orders-status").value = "approved";
    dom.document.querySelector("#orders-from").value = "2026-01-01";
    await submit(dom.document.querySelector("#orders-search"));
    expect(calls.some(call => call.path.includes("q=pedido") && call.path.includes("status=approved"))).toBe(true);
    dom.document.querySelector('[data-view="reviews"]').click();
    await settle();
    promptResponse = null;
    dom.document.querySelector("[data-resolve-review]").click();
    await settle();

    dom.document.querySelector('[data-view="plans"]').click();
    await settle();
    dom.document.querySelector("#plans-list").dispatchEvent(
      new dom.Event("submit", { bubbles: true, cancelable: true })
    );

    dom.document.querySelector('[data-view="credits"]').click();
    await settle();
    dom.document.querySelector("#adjust-user-id").value = userId;
    dom.document.querySelector("#adjust-delta").value = "1";
    dom.document.querySelector("#adjust-reason").value = promptResponse || "Justificativa de teste";
    await submit(dom.document.querySelector("#credit-adjust-form"));
    confirmResponse = true;
    failures = [["/api/admin/reconcile", 503]];
    dom.document.querySelector("#reconcile-button").click();
    await settle();
    expect(dom.document.querySelector("#admin-status").className).toContain("admin-danger");

    failures = [["/api/admin/export.csv", 500]];
    dom.document.querySelector('[data-export="users"]').click();
    await settle();
    expect(dom.document.querySelector("#admin-status").textContent).toContain("Falha sintética");
    failures = [["/api/auth/logout", 500]];
    await dom.document.querySelector("#admin-logout").click();
    expect(dom.document.querySelector("#admin-status").textContent)
      .toContain("Não foi possível encerrar a sessão");
  });

  it("preserva o status HTTP quando a resposta não contém JSON válido", async () => {
    failures = [["/api/admin/export.csv", "invalid-json"]];
    dom.document.querySelector('[data-export="users"]').click();
    await settle();
    expect(dom.document.querySelector("#admin-status").textContent)
      .toContain("Exportação falhou (500)");
  });

  it("reporta falhas das buscas e recargas sem deixar a tela em estado de sucesso", async () => {
    failures = [["/api/admin/users", 503]];
    dom.document.querySelector('[data-view="users"]').click();
    await settle();
    await submit(dom.document.querySelector("#users-search"));
    expect(dom.document.querySelector("#admin-status").textContent)
      .toContain("Falha sintética de autorização");

    failures = [["/api/admin/orders", 503], ["/api/admin/payments", 503]];
    dom.document.querySelector('[data-view="orders"]').click();
    await settle();
    await submit(dom.document.querySelector("#orders-search"));
    dom.document.querySelector("#orders-mode").click();
    await settle();
    dom.document.querySelector("#orders-mode").click();
    await settle();

    failures = [["/api/admin/credits", 503]];
    dom.document.querySelector('[data-view="credits"]').click();
    await settle();
    await submit(dom.document.querySelector("#credits-search"));
    expect(dom.document.querySelector("#admin-status").className).toContain("admin-danger");
  });
});
