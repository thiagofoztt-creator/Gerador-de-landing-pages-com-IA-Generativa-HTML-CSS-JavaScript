(() => {
  const status = document.getElementById("checkout-status");
  const buttons = [...document.querySelectorAll("[data-plan-id]")];
  if (!status || !buttons.length) return;

  function showMessage(text) {
    status.textContent = text;
  }

  async function responseJson(response) {
    const type = response.headers.get("content-type") || "";
    if (!type.toLowerCase().includes("application/json")) {
      throw new Error("O servidor retornou uma resposta inesperada.");
    }
    return response.json();
  }

  function renderPlan(plan) {
    if (!plan || !["inicial", "profissional", "agencia"].includes(plan.id) ||
        typeof plan.name !== "string" || !plan.name.trim() ||
        !Number.isSafeInteger(plan.priceCents) || plan.priceCents < 100 || plan.priceCents > 10000000 ||
        !Number.isSafeInteger(plan.credits) || plan.credits < 1 || plan.credits > 100000 ||
        !Number.isSafeInteger(plan.creditValidityDays) ||
        plan.creditValidityDays < 1 || plan.creditValidityDays > 3650 ||
        plan.billingType !== "one_time") {
      throw new Error("O catálogo de pacotes está incompleto.");
    }

    const price = new Intl.NumberFormat("pt-BR", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(plan.priceCents / 100);
    document.getElementById(`plano-${plan.id}`).textContent = plan.name;
    document.getElementById(`plan-${plan.id}-price`).textContent = price;
    document.getElementById(`plan-${plan.id}-billing`).textContent = "compra única";
    document.getElementById(`plan-${plan.id}-credits`).textContent = String(plan.credits);
    document.getElementById(`plan-${plan.id}-validity`).textContent = String(plan.creditValidityDays);
  }

  fetch("/api/plans", { headers: { Accept: "application/json" } })
    .then(response => {
      if (!response.ok) throw new Error("Não foi possível carregar o catálogo de pacotes.");
      return responseJson(response);
    })
    .then(data => {
      if (!Array.isArray(data?.planos)) throw new Error("O catálogo de pacotes está indisponível.");
      const plansById = new Map(data.planos.map(plan => [plan.id, plan]));
      for (const button of buttons) {
        const plan = plansById.get(button.dataset.planId);
        if (!plan) throw new Error("Um pacote não foi encontrado no catálogo.");
        renderPlan(plan);
      }
      if (data?.checkoutDisponivel !== true) {
        showMessage("Os pacotes estão preparados, mas o checkout ainda não foi habilitado.");
        return;
      }
      for (const button of buttons) {
        button.disabled = false;
        button.textContent = "Comprar pacote";
      }
    })
    .catch(error => {
      for (const button of buttons) button.disabled = true;
      for (const id of ["inicial", "profissional", "agencia"]) {
        const price = document.getElementById(`plan-${id}-price`);
        if (price) price.textContent = "indisponível";
      }
      showMessage("Não foi possível verificar a disponibilidade de compra. Tente novamente mais tarde.");
      console.error("Falha ao consultar pacotes:", error?.message || "erro");
    });

  for (const button of buttons) {
    button.addEventListener("click", async () => {
      if (button.disabled) return;
      const planId = button.dataset.planId;
      button.disabled = true;
      showMessage("Preparando o checkout seguro...");
      try {
        const response = await fetch("/api/billing/checkout", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ planId })
        });
        if (response.status === 401) {
          window.location.assign(`/conta.html?checkout=${encodeURIComponent(planId)}`);
          return;
        }
        const data = await responseJson(response);
        if (!response.ok || typeof data?.checkoutUrl !== "string") {
          throw new Error(data?.erro || "Não foi possível iniciar o pagamento.");
        }
        window.location.assign(data.checkoutUrl);
      } catch (error) {
        button.disabled = false;
        showMessage(error.message || "Não foi possível iniciar o pagamento.");
      }
    });
  }
})();
