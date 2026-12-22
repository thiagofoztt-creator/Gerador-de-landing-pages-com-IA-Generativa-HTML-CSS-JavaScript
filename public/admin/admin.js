const status = document.querySelector("#admin-status");
const app = document.querySelector("#admin-app");
const denied = document.querySelector("#admin-denied");
const permissions = new Set();
const views = new Map();

function message(text, isError = false) {
  status.textContent = text || "";
  status.classList.toggle("admin-danger", isError);
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(path, {
    ...options,
    headers,
    credentials: "same-origin",
    cache: "no-store"
  });
  let payload = {};
  try { payload = await response.json(); } catch { /* O erro abaixo preserva o status HTTP. */ }
  if (!response.ok) throw new Error(payload.erro || `Solicitação falhou (${response.status}).`);
  return payload;
}

function addCell(row, value, options = {}) {
  const cell = document.createElement("td");
  cell.textContent = value == null ? "—" : String(value);
  if (options.className) cell.className = options.className;
  row.append(cell);
  return cell;
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("pt-BR");
}

function formatMoney(cents) {
  return (Number(cents || 0) / 100).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL"
  });
}

function metricCard(label, value) {
  const card = document.createElement("article");
  card.className = "admin-metric";
  const title = document.createElement("span");
  title.textContent = label;
  const number = document.createElement("strong");
  number.textContent = value == null ? "—" : String(value);
  card.append(title, number);
  return card;
}

function setRows(target, rows, renderRow) {
  const body = document.querySelector(target);
  body.replaceChildren();
  for (const data of rows || []) {
    const row = document.createElement("tr");
    renderRow(row, data);
    body.append(row);
  }
}

function paramsFromFields(fields) {
  const params = new URLSearchParams();
  for (const [key, selector] of Object.entries(fields)) {
    const value = document.querySelector(selector).value.trim();
    if (value) params.set(key, value);
  }
  return params.toString();
}

async function loadDashboard() {
  const query = paramsFromFields({ from: "#dashboard-from", to: "#dashboard-to" });
  const data = await api(`/api/admin/dashboard${query ? `?${query}` : ""}`);
  const orders = data.orders || {};
  const users = data.users || {};
  const credits = data.credits || {};
  document.querySelector("#dashboard-cards").replaceChildren(
    metricCard("Pedidos", orders.total || 0),
    metricCard("Aprovados", orders.approved || 0),
    metricCard("Pendentes", orders.pending || 0),
    metricCard("Recusados", orders.rejected || 0),
    metricCard("Cancelados", orders.cancelled || 0),
    metricCard("Estornos / chargebacks", orders.refundedOrDisputed || 0),
    metricCard("Contestações em mediação", orders.contested || 0),
    metricCard("Receita líquida", formatMoney(orders.netRevenueCents)),
    metricCard("Total de usuários", users.total || 0),
    metricCard("Usuários ativos", users.active || 0),
    metricCard("Usuários bloqueados", users.blocked || 0),
    metricCard("Créditos disponíveis", credits.available || 0),
    metricCard("Créditos utilizados", credits.consumed || 0),
    metricCard("Créditos expirados", credits.expired || 0),
    metricCard("Créditos revogados", credits.revoked || 0)
  );
}

async function loadUsers() {
  const query = paramsFromFields({ q: "#users-query" });
  const data = await api(`/api/admin/users${query ? `?${query}` : ""}`);
  setRows("#users-rows", data.users, (row, user) => {
    addCell(row, user.email);
    addCell(row, user.name || "—");
    addCell(row, user.status);
    addCell(row, formatDate(user.createdAt));
    const actions = document.createElement("td");
    const detail = document.createElement("button");
    detail.type = "button";
    detail.className = "button button-secondary";
    detail.dataset.userDetail = user.id;
    detail.textContent = "Ver conta";
    actions.append(detail);
    if (permissions.has("users:manage")) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "button button-secondary";
      toggle.dataset.userStatus = user.id;
      toggle.dataset.blocked = String(user.status !== "blocked");
      toggle.textContent = user.status === "blocked" ? "Desbloquear" : "Bloquear";
      actions.append(toggle);
    }
    if (permissions.has("admin:manage")) {
      const manageRole = document.createElement("button");
      manageRole.type = "button";
      manageRole.className = "button button-secondary";
      manageRole.dataset.roleUser = user.id;
      manageRole.textContent = "Gerenciar papel";
      actions.append(manageRole);
    }
    row.append(actions);
  });
}

async function loadRoles() {
  const { roles } = await api("/api/admin/roles");
  setRows("#roles-rows", roles, (row, item) => {
    addCell(row, `${item.email} · ${item.userId}`);
    addCell(row, item.status);
    addCell(row, item.role);
    addCell(row, formatDate(item.assignedAt));
    const actions = document.createElement("td");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "button button-secondary";
    remove.dataset.removeRole = item.userId;
    remove.textContent = "Remover papel";
    actions.append(remove);
    row.append(actions);
  });
}

async function loadPlans() {
  const { plans } = await api("/api/admin/plans");
  const list = document.querySelector("#plans-list");
  list.replaceChildren();
  for (const plan of plans || []) {
    const form = document.createElement("form");
    form.className = "admin-plan";
    form.dataset.plan = plan.id;
    const title = document.createElement("h3");
    title.textContent = plan.name;
    form.append(title);
    const fields = [
      ["Preço em centavos", "priceCents", plan.priceCents, "number", 100, 10000000],
      ["Créditos", "credits", plan.credits, "number", 1, 100000],
      ["Validade (dias)", "creditValidityDays", plan.creditValidityDays, "number", 1, 3650]
    ];
    for (const [labelText, name, value, type, min, max] of fields) {
      const label = document.createElement("label");
      label.textContent = labelText;
      const input = document.createElement("input");
      input.type = type;
      input.name = name;
      input.value = String(value);
      input.min = String(min);
      input.max = String(max);
      input.step = "1";
      input.required = true;
      label.append(input);
      form.append(label);
    }
    const activeLabel = document.createElement("label");
    activeLabel.textContent = "Disponível para compra";
    const active = document.createElement("input");
    active.type = "checkbox";
    active.name = "active";
    active.checked = Boolean(plan.active);
    activeLabel.append(active);
    form.append(activeLabel);
    const save = document.createElement("button");
    save.type = "submit";
    save.className = "button button-primary";
    save.textContent = "Salvar plano";
    form.append(save);
    list.append(form);
  }
}

async function loadOrders(path = "/api/admin/orders") {
  const query = paramsFromFields({
    q: "#orders-query",
    status: "#orders-status",
    from: "#orders-from",
    to: "#orders-to"
  });
  const data = await api(`${path}${query ? `?${query}` : ""}`);
  const orders = data.orders || data.payments || [];
  setRows("#orders-rows", orders, (row, order) => {
    addCell(row, order.id);
    addCell(row, order.email);
    addCell(row, order.planId);
    addCell(row, formatMoney(order.amountCents));
    addCell(row, order.status);
    addCell(row, order.paymentId || "—");
    addCell(row, formatDate(order.createdAt));
    addCell(row, order.credits);
  });
}

async function loadCredits() {
  const query = paramsFromFields({ q: "#credits-query" });
  const data = await api(`/api/admin/credits${query ? `?${query}` : ""}`);
  setRows("#credits-rows", data.users, (row, user) => {
    addCell(row, `${user.email} · ${user.id}`);
    addCell(row, user.available);
    addCell(row, user.consumed);
    addCell(row, user.expired);
    addCell(row, user.revoked);
  });
}

async function loadReviews() {
  const { cases } = await api("/api/admin/reviews?status=open");
  setRows("#reviews-rows", cases, (row, item) => {
    addCell(row, item.id);
    addCell(row, item.orderId);
    addCell(row, item.email);
    addCell(row, item.type);
    addCell(row, item.status);
    addCell(row, item.affectedCredits);
    addCell(row, formatDate(item.createdAt));
    const cell = document.createElement("td");
    if (permissions.has("reviews:manage")) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "button button-secondary";
      button.dataset.resolveReview = item.id;
      button.textContent = "Registrar resolução";
      cell.append(button);
    } else {
      cell.textContent = "Somente consulta";
    }
    row.append(cell);
  });
}

async function loadWebhooks() {
  const { events, failed } = await api("/api/admin/webhooks");
  document.querySelector("#webhook-failure-count").textContent =
    `Falhas registradas: ${failed}. IDs do provedor são exibidos somente como fingerprints.`;
  setRows("#webhooks-rows", events, (row, event) => {
    addCell(row, formatDate(event.receivedAt));
    addCell(row, event.topic);
    addCell(row, event.outcome);
    addCell(row, event.status);
    addCell(row, event.requestFingerprint);
  });
}

async function loadUsage() {
  const { totals, models } = await api("/api/admin/usage");
  document.querySelector("#usage-summary").replaceChildren(
    metricCard("Chamadas", totals.requests || 0),
    metricCard("Falhas", totals.failed || 0),
    metricCard("Tokens de entrada", totals.inputTokens || 0),
    metricCard("Tokens de saída", totals.outputTokens || 0),
    metricCard("Custo estimado (USD)", totals.estimatedCostUsd == null
      ? "Taxas não configuradas"
      : totals.estimatedCostUsd.toFixed(6))
  );
  document.querySelector("#usage-cost-note").textContent = totals.costRatesConfigured
    ? "Estimativa calculada com taxas informadas no ambiente; não representa cobrança ou fatura oficial."
    : "Configure GEMINI_INPUT_USD_PER_MILLION e GEMINI_OUTPUT_USD_PER_MILLION com as tarifas atuais do fornecedor para exibir estimativas. Nenhuma tarifa é presumida.";
  setRows("#usage-rows", models, (row, model) => {
    addCell(row, model.model);
    addCell(row, model.requests);
    addCell(row, model.inputTokens || 0);
    addCell(row, model.outputTokens || 0);
    addCell(row, model.estimatedCostUsd == null ? "Não configurado" : model.estimatedCostUsd.toFixed(6));
  });
}

async function loadAudit() {
  const { events } = await api("/api/admin/audit");
  setRows("#audit-rows", events, (row, event) => {
    addCell(row, formatDate(event.createdAt));
    addCell(row, event.actorEmail);
    addCell(row, event.action);
    addCell(row, `${event.targetType}${event.targetId ? ` · ${event.targetId}` : ""}`);
    addCell(row, event.details);
  });
}

const loaders = {
  dashboard: loadDashboard,
  users: loadUsers,
  roles: loadRoles,
  plans: loadPlans,
  orders: () => loadOrders("/api/admin/orders"),
  credits: loadCredits,
  reviews: loadReviews,
  webhooks: loadWebhooks,
  usage: loadUsage,
  audit: loadAudit
};

async function showView(name) {
  for (const [viewName, section] of views) section.hidden = viewName !== name;
  for (const button of document.querySelectorAll(".admin-nav [data-view]")) {
    if (button.dataset.view === name) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  try {
    await loaders[name]?.();
    message("");
  } catch (error) {
    message(error.message, true);
  }
}

async function submitJson(path, data, method = "POST") {
  return api(path, { method, body: JSON.stringify(data) });
}

async function exportCsv(type) {
  const params = new URLSearchParams({ type });
  if (type === "orders") {
    for (const [key, selector] of Object.entries({
      q: "#orders-query", status: "#orders-status", from: "#orders-from", to: "#orders-to"
    })) {
      const value = document.querySelector(selector).value.trim();
      if (value) params.set(key, value);
    }
  }
  const response = await fetch(`/api/admin/export.csv?${params}`, {
    credentials: "same-origin",
    cache: "no-store"
  });
  if (!response.ok) {
    let payload = {};
    try { payload = await response.json(); } catch { /* Preserve HTTP failure below. */ }
    throw new Error(payload.erro || `Exportação falhou (${response.status}).`);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `thiagoia-${type}.csv`;
  link.click();
  URL.revokeObjectURL(url);
}

async function initialize() {
  try {
    const profile = await api("/api/admin/me");
    permissions.clear();
    for (const permission of profile.permissions) permissions.add(permission);
    document.querySelector("#admin-identity").textContent =
      `${profile.user.name || profile.user.email} · perfil ${profile.role}`;
    document.querySelector("#admin-logout").hidden = false;
    app.hidden = false;
    for (const button of document.querySelectorAll("[data-permission]")) {
      if (!permissions.has(button.dataset.permission)) button.hidden = true;
    }
    for (const button of document.querySelectorAll(".admin-nav [data-view]")) {
      if (!permissions.has(button.dataset.permission)) button.hidden = true;
    }
    document.querySelector("#admin-denied").hidden = true;
    await showView("dashboard");
  } catch (error) {
    app.hidden = true;
    denied.hidden = false;
    message(error.message, true);
  }
}

for (const button of document.querySelectorAll(".admin-nav [data-view]")) {
  button.addEventListener("click", () => void showView(button.dataset.view));
}

document.querySelector("#dashboard-refresh").addEventListener("click", () => void showView("dashboard"));
document.querySelector("#usage-refresh").addEventListener("click", () => void showView("usage"));
document.querySelector("#users-search").addEventListener("submit", event => {
  event.preventDefault();
  void loadUsers().catch(error => message(error.message, true));
});
document.querySelector("#orders-search").addEventListener("submit", event => {
  event.preventDefault();
  void loadOrders().catch(error => message(error.message, true));
});
document.querySelector("#orders-mode").addEventListener("click", event => {
  const button = event.currentTarget;
  const isOrders = button.dataset.mode !== "payments";
  button.dataset.mode = isOrders ? "payments" : "orders";
  button.textContent = isOrders ? "Ver pedidos" : "Ver pagamentos";
  void loadOrders(isOrders ? "/api/admin/payments" : "/api/admin/orders")
    .catch(error => message(error.message, true));
});
document.querySelector("#credits-search").addEventListener("submit", event => {
  event.preventDefault();
  void loadCredits().catch(error => message(error.message, true));
});

document.querySelector("#users-rows").addEventListener("click", async event => {
  const detailButton = event.target.closest("[data-user-detail]");
  const statusButton = event.target.closest("[data-user-status]");
  const roleButton = event.target.closest("[data-role-user]");
  try {
    if (roleButton && permissions.has("admin:manage")) {
      document.querySelector("#role-user-id").value = roleButton.dataset.roleUser;
      await showView("roles");
      return;
    }
    if (detailButton) {
      const data = await api(`/api/admin/users/${encodeURIComponent(detailButton.dataset.userDetail)}`);
      const body = document.querySelector("#user-detail-body");
      body.replaceChildren();
      for (const [label, value] of [
        ["E-mail", data.user.email], ["Nome", data.user.name], ["Status", data.user.status],
        ["ID", data.user.id], ["Criado em", formatDate(data.user.createdAt)],
        ["Créditos disponíveis", data.credits.available], ["Utilizados", data.credits.consumed],
        ["Expirados", data.credits.expired], ["Revogados", data.credits.revoked]
      ]) {
        const paragraph = document.createElement("p");
        paragraph.textContent = `${label}: ${value ?? "—"}`;
        body.append(paragraph);
      }
      document.querySelector("#user-detail").hidden = false;
      document.querySelector("#adjust-user-id").value = data.user.id;
    }
    if (statusButton) {
      const blocked = statusButton.dataset.blocked === "true";
      const reason = window.prompt("Justificativa obrigatória (10 a 500 caracteres):");
      if (reason === null) return;
      await submitJson(`/api/admin/users/${encodeURIComponent(statusButton.dataset.userStatus)}/status`, {
        blocked,
        reason
      });
      message(blocked ? "Conta bloqueada e sessões encerradas." : "Conta desbloqueada.");
      await loadUsers();
    }
  } catch (error) {
    message(error.message, true);
  }
});

document.querySelector("#role-form").addEventListener("submit", async event => {
  event.preventDefault();
  const userId = document.querySelector("#role-user-id").value.trim();
  const role = document.querySelector("#role-value").value;
  try {
    const result = await submitJson(
      `/api/admin/users/${encodeURIComponent(userId)}/role`,
      { role },
      "PUT"
    );
    message(result.updated ? "Papel administrativo atualizado." : "O usuário já possui esse papel.");
    await loadRoles();
  } catch (error) {
    message(error.message, true);
  }
});

document.querySelector("#roles-rows").addEventListener("click", async event => {
  const button = event.target.closest("[data-remove-role]");
  if (!button || !window.confirm("Remover o papel administrativo deste usuário?")) return;
  try {
    const result = await fetch(
      `/api/admin/users/${encodeURIComponent(button.dataset.removeRole)}/role`,
      { method: "DELETE", credentials: "same-origin", cache: "no-store" }
    );
    let payload = {};
    try { payload = await result.json(); } catch { /* Preserve HTTP failure below. */ }
    if (!result.ok) throw new Error(payload.erro || `Solicitação falhou (${result.status}).`);
    message(payload.updated ? "Papel administrativo removido." : "O usuário não tinha um papel.");
    await loadRoles();
  } catch (error) {
    message(error.message, true);
  }
});

document.querySelector("#plans-list").addEventListener("submit", async event => {
  const form = event.target.closest("[data-plan]");
  if (!form) return;
  event.preventDefault();
  const values = new FormData(form);
  try {
    await submitJson(`/api/admin/plans/${encodeURIComponent(form.dataset.plan)}`, {
      priceCents: Number(values.get("priceCents")),
      credits: Number(values.get("credits")),
      creditValidityDays: Number(values.get("creditValidityDays")),
      active: values.get("active") === "on"
    }, "PUT");
    message("Plano atualizado para compras futuras.");
    await loadPlans();
  } catch (error) {
    message(error.message, true);
  }
});

document.querySelector("#credit-adjust-form").addEventListener("submit", async event => {
  event.preventDefault();
  try {
    const result = await submitJson("/api/admin/credits/adjust", {
      userId: document.querySelector("#adjust-user-id").value.trim(),
      delta: Number(document.querySelector("#adjust-delta").value),
      reason: document.querySelector("#adjust-reason").value.trim()
    });
    message(`Ajuste ${result.adjustmentId} registrado. Créditos adicionados expiram: ${result.expiresAt || "n/a"}.`);
    event.target.reset();
    await loadCredits();
  } catch (error) {
    message(error.message, true);
  }
});

document.querySelector("#reviews-rows").addEventListener("click", async event => {
  const button = event.target.closest("[data-resolve-review]");
  if (!button) return;
  const reason = window.prompt("Descreva a resolução manual (10 a 500 caracteres). Nenhum reembolso será enviado:");
  if (reason === null) return;
  try {
    await submitJson(`/api/admin/reviews/${encodeURIComponent(button.dataset.resolveReview)}/resolve`, { reason });
    message("Caso marcado como resolvido; nenhuma operação financeira foi iniciada.");
    await loadReviews();
  } catch (error) {
    message(error.message, true);
  }
});

document.querySelector("#reconcile-button").addEventListener("click", async () => {
  if (!window.confirm("Executar consulta de reconciliação autorizada para os pagamentos pendentes?")) return;
  try {
    const result = await submitJson("/api/admin/reconcile", {});
    message(`Reconciliação concluída: ${result.checked} consultados, ${result.updated} atualizados, ${result.failed} falhas.`);
    await loadDashboard();
  } catch (error) {
    message(error.message, true);
  }
});

document.querySelectorAll("[data-export]").forEach(button => {
  button.addEventListener("click", () => {
    void exportCsv(button.dataset.export)
      .then(() => message("Relatório CSV gerado."))
      .catch(error => message(error.message, true));
  });
});

document.querySelector("#admin-logout").addEventListener("click", async () => {
  try {
    const response = await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { Origin: window.location.origin }
    });
    if (!response.ok) throw new Error("Não foi possível encerrar a sessão.");
    window.location.assign("/conta.html");
  } catch (error) {
    message(error.message, true);
  }
});

for (const [name, section] of document.querySelectorAll(".admin-view").entries()) {
  views.set(section.id.replace("view-", ""), section);
}
void initialize();
