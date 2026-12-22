import { afterEach, describe, expect, it, vi } from "vitest";

async function openPaymentStatus(order, fetchImpl) {
  const nodes = new Map([
    ["payment-status", { textContent: "" }],
    ["payment-credits", { textContent: "" }]
  ]);
  const document = { getElementById: id => nodes.get(id) || null };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", { location: { search: order ? `?order=${order}` : "" } });
  vi.stubGlobal("fetch", fetchImpl);
  vi.stubGlobal("setTimeout", callback => {
    callback();
    return 0;
  });
  vi.resetModules();
  await import("../public/js/payment-status.js");
  return nodes;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("retorno de status de pagamento", () => {
  it("trata elementos ausentes e identificador de pedido ausente", async () => {
    vi.stubGlobal("document", { getElementById: () => null });
    vi.stubGlobal("window", { location: { search: "?order=x" } });
    const fetchImpl = vi.fn();
    vi.stubGlobal("fetch", fetchImpl);
    await import("../public/js/payment-status.js");
    expect(fetchImpl).not.toHaveBeenCalled();

    vi.resetModules();
    const nodes = await openPaymentStatus("", vi.fn());
    expect(nodes.get("payment-status").textContent).toContain("identificador do pedido");
  });

  it.each([
    ["approved", "Pagamento aprovado", "Créditos disponíveis:", true],
    ["approved", "Pagamento aprovado", "análise administrativa", true, true],
    ["rejected", "não foi aprovado", "", true],
    ["cancelled", "foi cancelado", "", true],
    ["refunded", "foi estornado", "", true],
    ["refunded", "foi estornado", "créditos utilizados", true, true],
    ["charged_back", "foi contestado", "", true],
    ["partial_refund_review", "reembolso parcial", "", true],
    ["in_mediation", "em contestação no Mercado Pago", "", false],
    ["authorized", "foi autorizado", "", false],
    ["pending", "Pagamento ainda pendente", "", false]
  ])("exibe estado %s sem liberar créditos prematuramente", async (
    state, expectedStatus, expectedCredits, done, reviewRequired = false
  ) => {
    const fetchImpl = vi.fn(async () => Response.json({
      order: {
        status: state,
        creditExpiresAt: "2026-12-01T00:00:00.000Z",
        reviewRequired
      },
      creditsAvailable: 4
    }));
    const nodes = await openPaymentStatus("order/with space", fetchImpl);
    await vi.waitFor(() => expect(nodes.get("payment-status").textContent).toContain(expectedStatus));
    if (expectedCredits) {
      expect(nodes.get("payment-credits").textContent).toContain(expectedCredits);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(done ? 1 : 5);
    if (state === "approved") {
      expect(fetchImpl.mock.calls[0][0]).toContain("order=order%2Fwith%20space");
      expect(fetchImpl.mock.calls[0][1]).toMatchObject({
        credentials: "same-origin",
        headers: { Accept: "application/json" }
      });
    }
  });

  it("apresenta erros de conteúdo, HTTP, JSON, pedido e conexão", async () => {
    const cases = [
      [async () => new Response("<html>", {
        headers: { "content-type": "text/html" }
      }), "Resposta inesperada"],
      [async () => Response.json({ erro: "Sessão expirada." }, { status: 401 }), "Sessão expirada."],
      [async () => ({
        ok: true,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => { throw new Error("JSON corrompido"); }
      }), "JSON corrompido"],
      [async () => Response.json({ order: null }), "Pedido não encontrado"],
      [async () => { throw new Error("Conexão indisponível"); }, "Conexão indisponível"]
    ];
    for (const [response, expected] of cases) {
      const nodes = await openPaymentStatus("pedido", vi.fn(response));
      await vi.waitFor(() => expect(nodes.get("payment-status").textContent).toContain(expected));
    }
  });
});
