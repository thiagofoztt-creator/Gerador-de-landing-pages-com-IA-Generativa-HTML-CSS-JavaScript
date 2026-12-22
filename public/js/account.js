(() => {
  const form = document.getElementById("account-form");
  const status = document.getElementById("status");
  const submit = document.getElementById("account-submit");
  const loginPanel = document.getElementById("account-login");
  const dashboard = document.getElementById("account-dashboard");
  if (!form || !status || !submit) return;
  const requestedPlanId = new URLSearchParams(window.location.search).get("checkout");
  const planId = ["inicial", "profissional", "agencia"].includes(requestedPlanId) ? requestedPlanId : null;
  if (planId) {
    const modeLink = document.querySelector("[data-account-mode-link]");
    if (modeLink) modeLink.href += `?checkout=${encodeURIComponent(planId)}`;
  }

  async function parseResponse(response) {
    const type = response.headers.get("content-type") || "";
    if (!type.toLowerCase().includes("application/json")) {
      throw new Error("O servidor retornou uma resposta inesperada.");
    }
    return response.json();
  }

  function formatDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? "Data indisponível"
      : new Intl.DateTimeFormat("pt-BR", { dateStyle: "short", timeStyle: "short" }).format(date);
  }

  function formatPrice(cents) {
    if (!Number.isInteger(cents)) return "—";
    return new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" })
      .format(cents / 100);
  }

  function paymentStatusLabel(status) {
    const labels = {
      pending: "Pendente",
      in_process: "Em processamento",
      authorized: "Autorizado",
      in_mediation: "Em contestação",
      approved: "Aprovado",
      rejected: "Recusado",
      cancelled: "Cancelado",
      refunded: "Estornado",
      charged_back: "Contestado — revisão",
      partial_refund_review: "Reembolso parcial — revisão"
    };
    return labels[status] || "Em análise";
  }

  function addCell(row, value, statusValue = null) {
    const cell = document.createElement("td");
    cell.textContent = value;
    if (statusValue) cell.dataset.paymentStatus = statusValue;
    row.appendChild(cell);
  }

  function renderOrders(orders = []) {
    const body = document.getElementById("order-history");
    const empty = document.getElementById("empty-orders");
    if (!body || !empty) return;
    body.replaceChildren();
    empty.hidden = orders.length > 0;
    for (const order of orders) {
      const row = document.createElement("tr");
      addCell(row, `#${order.id}`);
      addCell(row, order.planName || order.planId || "Pacote");
      addCell(row, formatPrice(order.amountCents));
      addCell(row, formatDate(order.createdAt));
      const label = paymentStatusLabel(order.status);
      addCell(row, order.reviewRequired ? `${label} · revisão necessária` : label, order.status);
      addCell(row, String(order.credits ?? 0));
      body.appendChild(row);
    }
  }

  function renderMovements(movements = []) {
    const list = document.getElementById("credit-movements");
    const empty = document.getElementById("empty-movements");
    if (!list || !empty) return;
    list.replaceChildren();
    empty.hidden = movements.length > 0;
    const labels = { granted: "Crédito concedido", consumed: "Crédito utilizado", revoked: "Crédito revogado" };
    for (const movement of movements) {
      const item = document.createElement("li");
      const kind = document.createElement("strong");
      kind.textContent = labels[movement.type] || "Movimentação";
      const quantity = document.createElement("span");
      quantity.textContent = movement.type === "granted" ? "+1 crédito" : "-1 crédito";
      const date = document.createElement("span");
      date.textContent = formatDate(movement.occurredAt);
      const expiry = document.createElement("span");
      expiry.textContent = movement.expiresAt
        ? `Validade: ${formatDate(movement.expiresAt)}`
        : "Validade indisponível";
      item.append(kind, quantity, date, expiry);
      list.appendChild(item);
    }
  }

  async function loadDashboard(user) {
    if (!dashboard) return;
    const identity = document.getElementById("account-identity");
    const balance = document.getElementById("credit-balance");
    const dashboardStatus = document.getElementById("billing-status");
    if (identity) identity.textContent = user?.name || user?.email || "";
    if (loginPanel) loginPanel.hidden = true;
    dashboard.hidden = false;
    try {
      const response = await fetch("/api/billing/account", {
        credentials: "same-origin",
        headers: { Accept: "application/json" }
      });
      const data = await parseResponse(response);
      if (!response.ok) throw new Error(data?.erro || "Não foi possível carregar sua conta.");
      if (!Number.isInteger(data?.creditsAvailable) || !Array.isArray(data?.orders) ||
          !Array.isArray(data?.creditMovements)) {
        throw new Error("O servidor retornou dados incompletos da conta.");
      }
      if (balance) balance.textContent = String(data.creditsAvailable);
      renderOrders(data.orders);
      renderMovements(data.creditMovements);
      if (dashboardStatus) dashboardStatus.textContent = "";
    } catch (error) {
      if (dashboardStatus) {
        dashboardStatus.textContent = error.message || "Não foi possível carregar sua conta.";
      }
    }
  }

  async function startCheckout(planId) {
    const response = await fetch("/api/billing/checkout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ planId })
    });
    const data = await parseResponse(response);
    if (!response.ok || typeof data?.checkoutUrl !== "string") {
      throw new Error(data?.erro || "Não foi possível iniciar o pagamento.");
    }
    window.location.assign(data.checkoutUrl);
  }

  if (dashboard && !planId) {
    fetch("/api/auth/me", {
      credentials: "same-origin",
      headers: { Accept: "application/json" }
    }).then(async response => {
      if (response.status === 401) return;
      const data = await parseResponse(response);
      if (!response.ok || data?.autenticado !== true) {
        throw new Error(data?.erro || "Não foi possível validar sua sessão.");
      }
      await loadDashboard(data.usuario);
    }).catch(error => {
      console.error("Falha ao validar sessão da conta:", error?.message || "erro");
    });
  }

  document.getElementById("account-logout")?.addEventListener("click", async event => {
    const button = event.currentTarget;
    button.disabled = true;
    const dashboardStatus = document.getElementById("billing-status");
    try {
      const response = await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json" }
      });
      const data = await parseResponse(response);
      if (!response.ok) throw new Error(data?.erro || "Não foi possível encerrar a sessão.");
      window.location.assign("/conta.html");
    } catch (error) {
      if (dashboardStatus) {
        dashboardStatus.textContent = error.message || "Não foi possível encerrar a sessão.";
      }
    } finally {
      button.disabled = false;
    }
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    const turnstile = window.turnstile;
    if (typeof turnstile?.getResponse !== "function") {
      status.textContent = "A verificação de segurança não carregou. Atualize a página.";
      return;
    }
    let token;
    try { token = turnstile.getResponse(); }
    catch { token = ""; }
    if (!token) {
      status.textContent = window.thiagoTurnstileErrorMessage || "Conclua a verificação de segurança.";
      return;
    }

    submit.disabled = true;
    status.textContent = "Validando seus dados...";
    try {
      const mode = form.dataset.mode;
      const payload = {
        email: document.getElementById("account-email").value,
        password: document.getElementById("account-password").value,
        turnstileToken: token
      };
      if (mode === "register") payload.name = document.getElementById("account-name").value;
      const response = await fetch(`/api/auth/${mode}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload)
      });
      const data = await parseResponse(response);
      if (!response.ok) throw new Error(data?.erro || "Não foi possível validar sua conta.");

      if (planId) {
        status.textContent = "Conta validada. Preparando o checkout...";
        await startCheckout(planId);
      } else if (dashboard && data?.usuario) {
        form.reset();
        await loadDashboard(data.usuario);
      } else {
        status.textContent = "Conta conectada. Seus créditos disponíveis aparecem durante a geração.";
        form.reset();
      }
    } catch (error) {
      status.textContent = error.message || "Falha na comunicação com o servidor.";
    } finally {
      submit.disabled = false;
      try { window.turnstile?.reset?.(); }
      catch (error) { console.error("Erro ao reiniciar Turnstile:", error); }
    }
  });
})();
