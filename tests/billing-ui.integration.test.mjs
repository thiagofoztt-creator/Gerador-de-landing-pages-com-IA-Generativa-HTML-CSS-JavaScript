import { afterEach, describe, expect, it, vi } from "vitest";

class Element {
  constructor(dataset = {}) {
    this.dataset = dataset;
    this.attributes = {};
    this.listeners = {};
    this.disabled = false;
    this.hidden = false;
    this.clientWidth = 0;
    this.textContent = "";
    this.value = "";
    this.href = "";
    this.children = [];
    this.reset = vi.fn();
  }

  addEventListener(name, callback) {
    this.listeners[name] = callback;
  }

  setAttribute(name, value) {
    this.attributes[name] = value;
  }

  appendChild(child) {
    this.children.push(child);
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  async fire(name, event = {}) {
    return this.listeners[name]?.({ preventDefault: vi.fn(), currentTarget: this, ...event });
  }
}

function installDom({
  ids = [],
  buttons = [],
  widgets = [],
  search = "",
  hostname = "example.test",
  modeLink = null
} = {}) {
  const planIds = ["inicial", "profissional", "agencia"].flatMap(id => [
    `plano-${id}`, `plan-${id}-price`, `plan-${id}-billing`,
    `plan-${id}-credits`, `plan-${id}-validity`
  ]);
  const elements = new Map([...new Set([...ids, ...planIds])].map(id => [id, new Element()]));
  const head = new Element();
  const document = {
    head,
    getElementById: id => elements.get(id) ?? null,
    querySelectorAll: selector => selector === "[data-plan-id]" ? buttons :
      selector === ".cf-turnstile" ? widgets : [],
    querySelector: selector => selector === "[data-account-mode-link]" ? modeLink : null,
    createElement: () => new Element()
  };
  const location = { hostname, search, assign: vi.fn() };
  const turnstile = { getResponse: vi.fn(() => "captcha-token"), reset: vi.fn() };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", {
    location,
    turnstile,
    thiagoTurnstileErrorMessage: ""
  });
  return { elements, document, head, location, turnstile };
}

async function flushPromises() {
  for (let index = 0; index < 8; index++) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("Fluxos de interface de pacotes, conta, pagamento e Turnstile", () => {
  const plans = [{
    id: "inicial",
    name: "Inicial",
    priceCents: 3000,
    credits: 10,
    creditValidityDays: 30,
    billingType: "one_time"
  }, {
    id: "profissional",
    name: "Profissional",
    priceCents: 6000,
    credits: 40,
    creditValidityDays: 30,
    billingType: "one_time"
  }, {
    id: "agencia",
    name: "Agência",
    priceCents: 16000,
    credits: 100,
    creditValidityDays: 30,
    billingType: "one_time"
  }];

  it("habilita pacotes e navega para o checkout Mercado Pago", async () => {
    const button = new Element({ planId: "inicial" });
    button.disabled = true;
    const ui = installDom({ ids: ["checkout-status"], buttons: [button] });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ checkoutDisponivel: true, planos: plans }))
      .mockResolvedValueOnce(Response.json({ checkoutUrl: "https://www.mercadopago.com.br/checkout" }));
    vi.stubGlobal("fetch", fetchMock);

    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    expect(button.textContent).toBe("Comprar pacote");

    await button.fire("click");
    expect(fetchMock.mock.calls[1][1].body).toBe(JSON.stringify({ planId: "inicial" }));
    expect(ui.location.assign).toHaveBeenCalledWith("https://www.mercadopago.com.br/checkout");
  });

  it("mantém checkout indisponível e botões desativados quando a API informa pré-lançamento", async () => {
    const button = new Element({ planId: "agencia" });
    button.disabled = true;
    const status = new Element();
    const ui = installDom({ ids: ["checkout-status"], buttons: [button] });
    ui.elements.set("checkout-status", status);
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({
      checkoutDisponivel: false,
      planos: plans
    }));
    vi.stubGlobal("fetch", fetchMock);

    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(status.textContent).toContain("ainda não foi habilitado"));
    expect(button.disabled).toBe(true);
    await button.fire("click");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("restaura botão e informa erro quando a tentativa de checkout falha", async () => {
    const button = new Element({ planId: "agencia" });
    const status = new Element();
    const ui = installDom({ ids: ["checkout-status"], buttons: [button] });
    ui.elements.set("checkout-status", status);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ checkoutDisponivel: true, planos: plans }))
      .mockResolvedValueOnce(Response.json({ erro: "Pagamento indisponível." }, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    await button.fire("click");
    expect(status.textContent).toBe("Pagamento indisponível.");
    expect(button.disabled).toBe(false);
  });

  it("mantém planos bloqueados em catálogo malformado, incompleto ou com valores inválidos", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const payload of [
      { planos: "inválido" },
      { planos: [] },
      { planos: [{ ...plans[0], priceCents: 30.5 }] },
      { planos: [{ ...plans[0], priceCents: 0 }] },
      { planos: [{ ...plans[0], priceCents: 10000001 }] },
      { planos: [{ ...plans[0], credits: -1 }] },
      { planos: [{ ...plans[0], credits: 100001 }] },
      { planos: [{ ...plans[0], creditValidityDays: 0 }] },
      { planos: [{ ...plans[0], creditValidityDays: 3651 }] },
      { planos: [{ ...plans[0], name: "" }] },
      { planos: [{ ...plans[0], billingType: "recurring" }] }
    ]) {
      vi.resetModules();
      const button = new Element({ planId: "inicial" });
      button.disabled = true;
      const ui = installDom({ ids: ["checkout-status"], buttons: [button] });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(payload)));

      await import("../public/js/plans.js");
      await vi.waitFor(() => expect(button.disabled).toBe(true));
      await vi.waitFor(() => expect(ui.elements.get("checkout-status").textContent)
        .toContain("Não foi possível verificar"));
      expect(button.disabled).toBe(true);
      expect(ui.elements.get("plan-inicial-price").textContent).toBe("indisponível");
      vi.unstubAllGlobals();
    }
    expect(errors).toHaveBeenCalled();
  });

  it("recusa identificadores de plano fora do catálogo permitido", async () => {
    const button = new Element({ planId: "outro" });
    const status = new Element();
    const ui = installDom({ ids: ["checkout-status"], buttons: [button] });
    ui.elements.set("checkout-status", status);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      checkoutDisponivel: true,
      planos: [{ ...plans[0], id: "outro" }]
    })));

    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(status.textContent).toContain("Não foi possível verificar"));
    expect(button.disabled).toBe(true);
    expect(ui.elements.get("plan-inicial-price").textContent).toBe("indisponível");
  });

  it("trata indisponibilidade de rede e respostas não JSON do catálogo", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const response of [
      new Response("HTML"),
      new Response("{", { headers: { "content-type": "application/json" } })
    ]) {
      vi.resetModules();
      const button = new Element({ planId: "inicial" });
      const ui = installDom({ ids: ["checkout-status"], buttons: [button] });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      await import("../public/js/plans.js");
      await vi.waitFor(() => expect(ui.elements.get("checkout-status").textContent)
        .toContain("Não foi possível verificar"));
      expect(button.disabled).toBe(true);
      vi.unstubAllGlobals();
    }

    vi.resetModules();
    const ui = installDom({ ids: ["checkout-status"], buttons: [new Element({ planId: "inicial" })] });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("rede indisponível")));
    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(ui.elements.get("checkout-status").textContent)
      .toContain("Não foi possível verificar"));
    expect(error).toHaveBeenCalled();
  });

  it("falha fechado se o catálogo não tiver status ou botões", async () => {
    const fetchMock = vi.fn();
    const button = new Element({ planId: "inicial" });
    installDom({ buttons: [button] });
    vi.stubGlobal("fetch", fetchMock);
    await import("../public/js/plans.js");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(button.listeners.click).toBeUndefined();

    vi.resetModules();
    const status = new Element();
    installDom({ ids: ["checkout-status"] }).elements.set("checkout-status", status);
    await import("../public/js/plans.js");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("trata cabeçalho JSON ausente e elementos incompletos sem habilitar checkout", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const button = new Element({ planId: "inicial" });
    const firstUi = installDom({ ids: ["checkout-status"], buttons: [button] });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers(),
      json: async () => ({ checkoutDisponivel: false, planos: plans })
    });
    vi.stubGlobal("fetch", fetchMock);
    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(button.disabled).toBe(true));
    expect(firstUi.elements.get("checkout-status").textContent)
      .toContain("Não foi possível verificar");
    expect(errors).toHaveBeenCalledWith(
      "Falha ao consultar pacotes:",
      "O servidor retornou uma resposta inesperada."
    );

    vi.resetModules();
    const secondButton = new Element({ planId: "inicial" });
    const secondUi = installDom({ ids: ["checkout-status"], buttons: [secondButton] });
    secondUi.elements.delete("plan-inicial-price");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({
      checkoutDisponivel: false,
      planos: plans
    })));
    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(secondButton.disabled).toBe(true));
    expect(errors).toHaveBeenCalledWith(
      "Falha ao consultar pacotes:",
      expect.stringContaining("textContent")
    );
    expect(secondUi.elements.get("plan-profissional-price").textContent).toBe("indisponível");
  });

  it("usa mensagem genérica quando a consulta do catálogo rejeita sem erro", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const ui = installDom({
      ids: ["checkout-status"],
      buttons: [new Element({ planId: "inicial" })]
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(null));
    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(ui.elements.get("checkout-status").textContent)
      .toContain("Não foi possível verificar"));
    expect(errors).toHaveBeenCalledWith("Falha ao consultar pacotes:", "erro");
  });

  it("trata HTTP recusado e respostas de checkout sem URL confirmada", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const unavailableButton = new Element({ planId: "inicial" });
    const unavailableUi = installDom({
      ids: ["checkout-status"],
      buttons: [unavailableButton]
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      Response.json({ erro: "Catálogo indisponível." }, { status: 503 })
    ));
    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(unavailableUi.elements.get("checkout-status").textContent)
      .toContain("Não foi possível verificar"));
    expect(errors).toHaveBeenCalledWith(
      "Falha ao consultar pacotes:",
      "Não foi possível carregar o catálogo de pacotes."
    );

    vi.resetModules();
    const button = new Element({ planId: "inicial" });
    const ui = installDom({ ids: ["checkout-status"], buttons: [button] });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ checkoutDisponivel: true, planos: plans }))
      .mockResolvedValueOnce(Response.json({ unexpected: true }))
      .mockRejectedValueOnce("network failure"));
    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    await button.fire("click");
    expect(ui.elements.get("checkout-status").textContent)
      .toBe("Não foi possível iniciar o pagamento.");
    expect(button.disabled).toBe(false);
    await button.fire("click");
    expect(ui.elements.get("checkout-status").textContent)
      .toBe("Não foi possível iniciar o pagamento.");
    expect(button.disabled).toBe(false);
  });

  it("valida checkout sem URL e exibe erro de conexão sem deixar o botão travado", async () => {
    const button = new Element({ planId: "inicial" });
    const status = new Element();
    const ui = installDom({ ids: ["checkout-status"], buttons: [button] });
    ui.elements.set("checkout-status", status);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ checkoutDisponivel: true, planos: plans }))
      .mockResolvedValueOnce(Response.json({})));

    await import("../public/js/plans.js");
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    await button.fire("click");
    expect(button.disabled).toBe(false);
    expect(status.textContent).toContain("Não foi possível iniciar o pagamento.");
  });

  it("redireciona usuário sem sessão ao iniciar uma compra", async () => {
    const button = new Element({ planId: "profissional" });
    const ui = installDom({ ids: ["checkout-status"], buttons: [button] });
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ checkoutDisponivel: true, planos: plans }))
      .mockResolvedValueOnce(Response.json({ erro: "Entre na sua conta." }, { status: 401 })));

    await import("../public/js/plans.js");
    await flushPromises();
    await button.fire("click");
    expect(ui.location.assign).toHaveBeenCalledWith("/conta.html?checkout=profissional");
  });

  it("autentica conta com Turnstile válido", async () => {
    const ui = installDom({ ids: [
      "account-form", "status", "account-submit", "account-email", "account-password", "account-name"
    ] });
    ui.elements.get("account-form").dataset.mode = "login";
    ui.elements.get("account-email").value = "pessoa@example.test";
    ui.elements.get("account-password").value = "senha-de-teste";
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await import("../public/js/account.js");
    await ui.elements.get("account-form").fire("submit");
    const payload = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/auth/login");
    expect(payload).toEqual({
      email: "pessoa@example.test",
      password: "senha-de-teste",
      turnstileToken: "captcha-token"
    });
    expect(ui.elements.get("account-form").reset).toHaveBeenCalledOnce();
    expect(ui.turnstile.reset).toHaveBeenCalledOnce();
  });

  it("falha com segurança quando o Turnstile está ausente, lança erro ou falha ao reiniciar", async () => {
    const ui = installDom({ ids: [
      "account-form", "status", "account-submit", "account-email", "account-password"
    ] });
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json(
      { erro: "Credenciais inválidas." }, { status: 401 }
    ));
    vi.stubGlobal("fetch", fetchMock);
    await import("../public/js/account.js");
    const form = ui.elements.get("account-form");

    window.turnstile = undefined;
    await form.fire("submit");
    expect(ui.elements.get("status").textContent).toContain("não carregou");
    expect(fetchMock).not.toHaveBeenCalled();

    window.turnstile = { getResponse: vi.fn(() => { throw new Error("widget erro"); }) };
    window.thiagoTurnstileErrorMessage = "Refaça o CAPTCHA.";
    await form.fire("submit");
    expect(ui.elements.get("status").textContent).toBe("Refaça o CAPTCHA.");
    expect(fetchMock).not.toHaveBeenCalled();

    window.turnstile = {
      getResponse: vi.fn(() => "token-valido"),
      reset: vi.fn(() => { throw new Error("reset falhou"); })
    };
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    await form.fire("submit");
    expect(ui.elements.get("status").textContent).toBe("Credenciais inválidas.");
    expect(ui.elements.get("account-submit").disabled).toBe(false);
    expect(logger).toHaveBeenCalledWith("Erro ao reiniciar Turnstile:", expect.any(Error));
  });

  it("mantém formulário de cadastro funcional sem dashboard e trata sessão não autenticada", async () => {
    const ui = installDom({ ids: [
      "account-form", "status", "account-submit", "account-email", "account-password", "account-name"
    ] });
    ui.elements.get("account-form").dataset.mode = "register";
    ui.elements.get("account-email").value = "nova@example.test";
    ui.elements.get("account-password").value = "senha-de-teste";
    ui.elements.get("account-name").value = "Nova pessoa";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ ok: true })));
    await import("../public/js/account.js");
    await ui.elements.get("account-form").fire("submit");
    expect(ui.elements.get("status").textContent).toContain("Conta conectada.");
    expect(ui.elements.get("account-form").reset).toHaveBeenCalledOnce();

    vi.resetModules();
    const invalidSession = installDom({ ids: [
      "account-form", "status", "account-submit", "account-dashboard"
    ] });
    invalidSession.elements.get("account-dashboard").hidden = true;
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ autenticado: false })));
    await import("../public/js/account.js");
    await vi.waitFor(() => expect(logger).toHaveBeenCalled());
    expect(invalidSession.elements.get("account-dashboard").hidden).toBe(true);
  });

  it("não consulta sessão quando a tela de conta não possui o formulário necessário", async () => {
    const fetchMock = vi.fn();
    installDom();
    vi.stubGlobal("fetch", fetchMock);
    await import("../public/js/account.js");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("não carrega dados de conta quando a sessão está ausente e propaga falhas de validação", async () => {
    const unauthorized = installDom({ ids: [
      "account-form", "status", "account-submit", "account-login", "account-dashboard"
    ] });
    unauthorized.elements.get("account-dashboard").hidden = true;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("", { status: 401 })));
    await import("../public/js/account.js");
    await flushPromises();
    expect(unauthorized.elements.get("account-login").hidden).toBe(false);
    expect(unauthorized.elements.get("account-dashboard").hidden).toBe(true);

    vi.resetModules();
    const invalidSession = installDom({ ids: [
      "account-form", "status", "account-submit", "account-dashboard"
    ] });
    invalidSession.elements.get("account-dashboard").hidden = true;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json(
      { erro: "Sessão indisponível." }, { status: 503 }
    )));
    await import("../public/js/account.js");
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(error).toHaveBeenCalledWith(
      "Falha ao validar sessão da conta:",
      "Sessão indisponível."
    );
    expect(invalidSession.elements.get("account-dashboard").hidden).toBe(true);
  });

  it("trata erro HTTP e corpo não JSON ao carregar saldo da conta", async () => {
    for (const billingResponse of [
      Response.json({ erro: "Saldo indisponível." }, { status: 503 }),
      new Response("HTML", { headers: { "Content-Type": "text/html" } })
    ]) {
      vi.resetModules();
      const ui = installDom({ ids: [
        "account-form", "status", "account-submit", "account-dashboard",
        "billing-status", "account-login"
      ] });
      ui.elements.get("account-dashboard").hidden = true;
      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(Response.json({
          autenticado: true,
          usuario: { email: "pessoa@example.test" }
        }))
        .mockResolvedValueOnce(billingResponse));
      await import("../public/js/account.js");
      const expected = billingResponse.status === 503
        ? "Saldo indisponível."
        : "O servidor retornou uma resposta inesperada.";
      await vi.waitFor(() => expect(ui.elements.get("billing-status").textContent).toBe(expected));
      expect(ui.elements.get("account-dashboard").hidden).toBe(false);
    }
  });

  it("exibe estados vazios do histórico e reabilita logout após erro do servidor", async () => {
    const ui = installDom({ ids: [
      "account-form", "status", "account-submit", "account-dashboard",
      "order-history", "empty-orders", "credit-movements", "empty-movements",
      "account-logout", "billing-status"
    ] });
    ui.elements.get("account-dashboard").hidden = true;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({
        autenticado: true,
        usuario: { email: "pessoa@example.test" }
      }))
      .mockResolvedValueOnce(Response.json({
        creditsAvailable: 0,
        orders: [],
        creditMovements: []
      }))
      .mockResolvedValueOnce(Response.json(
        { erro: "Não foi possível encerrar a sessão." }, { status: 500 }
      ));
    vi.stubGlobal("fetch", fetchMock);
    await import("../public/js/account.js");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await flushPromises();
    expect(ui.elements.get("empty-orders").hidden).toBe(false);
    expect(ui.elements.get("empty-movements").hidden).toBe(false);

    await ui.elements.get("account-logout").fire("click");
    expect(ui.elements.get("billing-status").textContent)
      .toBe("Não foi possível encerrar a sessão.");
    expect(ui.elements.get("account-logout").disabled).toBe(false);
  });

  it("mostra mensagens de cada status e mantém texto do usuário em elementos inertes", async () => {
    const statuses = [
      ["pending", "Pendente"],
      ["in_process", "Em processamento"],
      ["authorized", "Autorizado"],
      ["in_mediation", "Em contestação"],
      ["approved", "Aprovado"],
      ["rejected", "Recusado"],
      ["cancelled", "Cancelado"],
      ["refunded", "Estornado"],
      ["charged_back", "Contestado — revisão"],
      ["partial_refund_review", "Reembolso parcial — revisão"],
      ["unknown", "Em análise"]
    ];
    const ui = installDom({ ids: [
      "account-form", "status", "account-submit", "account-dashboard",
      "account-identity", "order-history", "empty-orders", "credit-movements",
      "empty-movements", "billing-status"
    ] });
    const orders = statuses.map(([status], index) => ({
      id: `pedido-${index}`,
      planName: index === 0 ? "" : "Inicial",
      planId: index === 0 ? null : "inicial",
      amountCents: index === 1 ? 3000.5 : 3000,
      createdAt: index === 2 ? "data inválida" : "2027-01-02T03:04:00.000Z",
      status,
      reviewRequired: index === 3,
      credits: index === 4 ? null : 10
    }));
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ autenticado: true, usuario: { email: "e2e@example.test" } }))
      .mockResolvedValueOnce(Response.json({
        creditsAvailable: 0,
        orders,
        creditMovements: [
          { type: "consumed", occurredAt: "data inválida", expiresAt: null },
          { type: "revoked", occurredAt: "2027-01-02T03:04:00.000Z", expiresAt: "data inválida" },
          { type: "unknown", occurredAt: "2027-01-02T03:04:00.000Z" }
        ]
      })));

    await import("../public/js/account.js");
    await vi.waitFor(() => expect(ui.elements.get("order-history").children).toHaveLength(statuses.length));
    const cells = ui.elements.get("order-history").children.map(row => row.children.map(cell => cell.textContent));
    expect(cells.map(row => row[4])).toEqual(statuses.map(([, label], index) =>
      index === 3 ? `${label} · revisão necessária` : label
    ));
    expect(cells[0][1]).toBe("Pacote");
    expect(cells[1][2]).toBe("—");
    expect(cells[2][3]).toBe("Data indisponível");
    expect(cells[4][5]).toBe("0");
    expect(ui.elements.get("credit-movements").children.map(item =>
      item.children.map(node => node.textContent)
    )).toEqual([
      ["Crédito utilizado", "-1 crédito", "Data indisponível", "Validade indisponível"],
      ["Crédito revogado", "-1 crédito", expect.any(String), "Validade: Data indisponível"],
      ["Movimentação", "-1 crédito", expect.any(String), "Validade indisponível"]
    ]);
  });

  it("mantém erros explícitos de conta e checkout e restaura controles", async () => {
    const link = new Element();
    const linkUi = installDom({
      ids: ["account-form", "status", "account-submit", "account-email", "account-password",
        "account-name", "account-dashboard", "billing-status"],
      search: "?checkout=profissional",
      modeLink: link
    });
    linkUi.elements.get("account-form").dataset.mode = "register";
    linkUi.elements.get("account-email").value = "pessoa@example.test";
    linkUi.elements.get("account-password").value = "senha";
    linkUi.elements.get("account-name").value = "Pessoa";
    link.href = "/conta.html";
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({}, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await import("../public/js/account.js");
    expect(link.href).toBe("/conta.html?checkout=profissional");
    await linkUi.elements.get("account-form").fire("submit");
    expect(linkUi.elements.get("status").textContent)
      .toContain("Não foi possível iniciar o pagamento.");
    expect(linkUi.elements.get("account-submit").disabled).toBe(false);
    expect(linkUi.location.assign).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it("carrega saldo, histórico e movimentações da conta autenticada sem interpretar HTML", async () => {
    const ui = installDom({ ids: [
      "account-form", "status", "account-submit", "account-email", "account-password",
      "account-login", "account-dashboard", "account-identity", "credit-balance",
      "billing-status", "order-history", "empty-orders", "credit-movements", "empty-movements"
    ] });
    ui.elements.get("account-form").dataset.mode = "login";
    ui.elements.get("account-dashboard").hidden = true;
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({
        autenticado: true,
        usuario: { name: "<img src=x onerror=alert(1)>", email: "pessoa@example.test" }
      }))
      .mockResolvedValueOnce(Response.json({
        creditsAvailable: 4,
        orders: [{
          id: "pedido-123",
          planName: "Inicial",
          amountCents: 3000,
          createdAt: "2027-01-02T03:04:00.000Z",
          status: "pending",
          credits: 10
        }],
        creditMovements: [{
          type: "granted",
          occurredAt: "2027-01-02T03:04:00.000Z",
          expiresAt: "2027-02-01T03:04:00.000Z"
        }]
      }));
    vi.stubGlobal("fetch", fetchMock);

    await import("../public/js/account.js");
    await vi.waitFor(() => expect(ui.elements.get("credit-balance").textContent).toBe("4"));

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/auth/me", "/api/billing/account"
    ]);
    expect(ui.elements.get("account-login").hidden).toBe(true);
    expect(ui.elements.get("account-dashboard").hidden).toBe(false);
    expect(ui.elements.get("account-identity").textContent).toBe("<img src=x onerror=alert(1)>");
    const orderCells = ui.elements.get("order-history").children[0].children.map(cell => cell.textContent);
    expect(orderCells[0]).toBe("#pedido-123");
    expect(orderCells[1]).toBe("Inicial");
    expect(orderCells[2]).toContain("30,00");
    expect(orderCells[3]).not.toBe("Data indisponível");
    expect(orderCells.slice(4)).toEqual(["Pendente", "10"]);
    expect(ui.elements.get("credit-movements").children[0].children.map(node => node.textContent))
      .toEqual(["Crédito concedido", "+1 crédito", expect.any(String), expect.any(String)]);
  });

  it("mostra erro explícito quando a API da conta retorna dados incompletos", async () => {
    const ui = installDom({ ids: [
      "account-form", "status", "account-submit", "account-login", "account-dashboard",
      "account-identity", "credit-balance", "billing-status"
    ] });
    ui.elements.get("account-form").dataset.mode = "login";
    ui.elements.get("account-dashboard").hidden = true;
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({
        autenticado: true,
        usuario: { email: "pessoa@example.test" }
      }))
      .mockResolvedValueOnce(Response.json({ creditsAvailable: 0, orders: [] })));

    await import("../public/js/account.js");
    await vi.waitFor(() => {
      expect(ui.elements.get("billing-status").textContent)
        .toContain("dados incompletos da conta");
    });
  });

  it("faz logout da sessão atual e mantém a conta exibida ao falhar", async () => {
    const ui = installDom({ ids: [
      "account-form", "status", "account-submit", "account-logout", "billing-status"
    ] });
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await import("../public/js/account.js");

    await ui.elements.get("account-logout").fire("click");

    expect(fetchMock).toHaveBeenCalledWith("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { Accept: "application/json" }
    });
    expect(ui.location.assign).toHaveBeenCalledWith("/conta.html");
  });

  it("preserva o pacote escolhido durante cadastro e inicia checkout", async () => {
    const ui = installDom({
      ids: ["account-form", "status", "account-submit", "account-email", "account-password", "account-name"],
      search: "?checkout=agencia"
    });
    ui.elements.get("account-form").dataset.mode = "register";
    ui.elements.get("account-email").value = "nova@example.test";
    ui.elements.get("account-password").value = "senha-de-teste";
    ui.elements.get("account-name").value = "Nova pessoa";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ checkoutUrl: "https://www.mercadopago.com.br/pagar" }));
    vi.stubGlobal("fetch", fetchMock);

    await import("../public/js/account.js");
    await ui.elements.get("account-form").fire("submit");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      name: "Nova pessoa",
      turnstileToken: "captcha-token"
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ planId: "agencia" });
    expect(ui.location.assign).toHaveBeenCalledWith("https://www.mercadopago.com.br/pagar");
  });

  it("não envia credenciais sem Turnstile nem aceita resposta de servidor não JSON", async () => {
    const ui = installDom({ ids: [
      "account-form", "status", "account-submit", "account-email", "account-password", "account-name"
    ] });
    ui.elements.get("account-form").dataset.mode = "login";
    ui.turnstile.getResponse.mockReturnValue("");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("erro", {
        status: 502,
        headers: { "Content-Type": "text/plain" }
      }));
    vi.stubGlobal("fetch", fetchMock);

    await import("../public/js/account.js");
    await flushPromises();
    await ui.elements.get("account-form").fire("submit");
    expect(ui.elements.get("status").textContent).toContain("Conclua a verificação");
    expect(fetchMock).not.toHaveBeenCalled();

    ui.turnstile.getResponse.mockReturnValue("captcha-token");
    await ui.elements.get("account-form").fire("submit");
    expect(ui.elements.get("status").textContent).toContain("resposta inesperada");
    expect(ui.elements.get("account-submit").disabled).toBe(false);
    expect(ui.turnstile.reset).toHaveBeenCalledOnce();
  });

  it("apresenta o resultado aprovado e os créditos consultados no servidor", async () => {
    const ui = installDom({ ids: ["payment-status", "payment-credits"], search: "?order=order-123" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      creditsAvailable: 7,
      order: { status: "approved", creditExpiresAt: "2027-01-08T00:00:00.000Z" }
    })));

    await import("../public/js/payment-status.js");
    await vi.waitFor(() => expect(ui.elements.get("payment-status").textContent).toContain("Pagamento aprovado"));
    expect(ui.elements.get("payment-credits").textContent).toContain("7");
  });

  it("informa pagamento rejeitado, pedido ausente e erro HTTP", async () => {
    const rejectedUi = installDom({ ids: ["payment-status", "payment-credits"], search: "?order=order-123" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      order: { status: "rejected" }
    })));
    await import("../public/js/payment-status.js");
    await vi.waitFor(() => expect(rejectedUi.elements.get("payment-status").textContent).toContain("não foi aprovado"));

    vi.resetModules();
    const errorUi = installDom({ ids: ["payment-status", "payment-credits"], search: "?order=order-123" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ erro: "Pedido indisponível." }, { status: 500 })));
    await import("../public/js/payment-status.js");
    await vi.waitFor(() => expect(errorUi.elements.get("payment-status").textContent).toBe("Pedido indisponível."));
  });

  it.each([
    ["cancelled", "foi cancelado"],
    ["refunded", "foi estornado"],
    ["charged_back", "foi contestado"],
    ["in_mediation", "em contestação"],
    ["authorized", "foi autorizado"],
    ["partial_refund_review", "reembolso parcial"]
  ])("exibe mensagem específica para pagamento %s", async (paymentState, expectedMessage) => {
    const ui = installDom({ ids: ["payment-status", "payment-credits"], search: "?order=order-123" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
      order: { status: paymentState }
    })));
    vi.stubGlobal("setTimeout", () => 1);

    await import("../public/js/payment-status.js");
    await vi.waitFor(() => expect(ui.elements.get("payment-status").textContent).toContain(expectedMessage));
  });

  it("consulta pagamento pendente até o limite e informa identificador ausente", async () => {
    const ui = installDom({ ids: ["payment-status", "payment-credits"], search: "?order=pending-123" });
    const timers = [];
    const fetchMock = vi.fn(async () => Response.json({
      order: { status: "pending" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("setTimeout", callback => {
      timers.push(callback);
      return timers.length;
    });
    await import("../public/js/payment-status.js");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(timers).toHaveLength(1));
    for (let attempt = 1; attempt < 5; attempt++) {
      timers.shift()();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(attempt + 1));
      if (attempt < 4) await vi.waitFor(() => expect(timers).toHaveLength(1));
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(ui.elements.get("payment-status").textContent).toContain("Pagamento ainda pendente");

    vi.unstubAllGlobals();
    vi.resetModules();
    const missingUi = installDom({ ids: ["payment-status", "payment-credits"] });
    await import("../public/js/payment-status.js");
    expect(missingUi.elements.get("payment-status").textContent).toContain("identificador do pedido");
  });

  it("configura callbacks seguros do Turnstile e adapta o widget local", async () => {
    const widget = new Element();
    widget.clientWidth = 280;
    const ui = installDom({ ids: ["status"], widgets: [widget], hostname: "localhost" });
    await import("../public/js/turnstile.js");

    expect(widget.attributes["data-sitekey"]).toBe("1x00000000000000000000AA");
    expect(widget.attributes["data-size"]).toBe("compact");
    expect(ui.elements.get("status").textContent).toContain("modo de teste local");
    expect(ui.head.children).toHaveLength(1);

    window.thiagoTurnstileError("network");
    expect(ui.elements.get("status").textContent).toContain("conectar ao Cloudflare");
  });

  it("mostra erro Turnstile remoto, expiração e sucesso sem apagar mensagens alheias", async () => {
    const widget = new Element();
    const ui = installDom({ ids: ["status"], widgets: [widget] });
    await import("../public/js/turnstile.js");

    window.thiagoTurnstileError("110200");
    expect(ui.elements.get("status").textContent).toContain("domínio configurado");
    const error = window.thiagoTurnstileErrorMessage;
    ui.elements.get("status").textContent = "Outra mensagem";
    window.thiagoTurnstileSuccess();
    expect(ui.elements.get("status").textContent).toBe("Outra mensagem");
    expect(window.thiagoTurnstileErrorMessage).toBe("");

    window.thiagoTurnstileExpired();
    expect(ui.elements.get("status").textContent).toContain("expirou");
    expect(error).toContain("domínio");
    expect(widget.attributes["data-error-callback"]).toBe("thiagoTurnstileError");
    expect(widget.attributes["data-callback"]).toBe("thiagoTurnstileSuccess");
    expect(widget.attributes["data-expired-callback"]).toBe("thiagoTurnstileExpired");
    ui.head.children[0].onerror();
    expect(ui.elements.get("status").textContent).toContain("conectar ao Cloudflare");
  });
});
