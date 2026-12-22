import { describe, expect, it } from "vitest";
import worker from "../worker/index.js";

const BASE = "https://preview.example";

describe("Catalogo publico de pacotes — checkout desativado sem configuracao", () => {
  it("devolve os tres pacotes e seus valores em centavos", async () => {
    const response = await worker.fetch(new Request(BASE + "/api/plans"), {});
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const data = await response.json();
    expect(data).toEqual({
      status: "pre_lancamento",
      checkoutDisponivel: false,
      planos: [
        { id: "inicial", name: "Inicial", priceCents: 3000, credits: 10, creditValidityDays: 30, billingType: "one_time" },
        { id: "profissional", name: "Profissional", priceCents: 6000, credits: 40, creditValidityDays: 30, billingType: "one_time" },
        { id: "agencia", name: "Agencia", priceCents: 16000, credits: 100, creditValidityDays: 30, billingType: "one_time" }
      ]
    });

  });

  it("marca checkout disponível apenas com flag, D1 e os dois secrets", async () => {
    const response = await worker.fetch(new Request(BASE + "/api/plans"), {
      ENABLE_CHECKOUT: "true",
      DB: {},
      MP_ACCESS_TOKEN: "segredo-nao-retornado",
      MP_WEBHOOK_SECRET: "assinatura-nao-retornada"
    });
    const data = await response.json();
    expect(data.status).toBe("disponivel");
    expect(data.checkoutDisponivel).toBe(true);
    expect(data).not.toHaveProperty("MP_ACCESS_TOKEN");
    expect(data).not.toHaveProperty("MP_WEBHOOK_SECRET");
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])(
    "recusa metodo %s para impedir compra ou alteracao de planos",
    async method => {
      const response = await worker.fetch(
        new Request(BASE + "/api/plans", {
          method,
          headers: { "Content-Type": "application/json" },
          body: "{}"
        }),
        {}
      );
      expect(response.status).toBe(405);
      expect(await response.json()).toEqual({ erro: "Método não permitido." });
    }
  );

  it("responde HEAD sem expor dados de usuario", async () => {
    const response = await worker.fetch(new Request(BASE + "/api/plans", { method: "HEAD" }), {});
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });
});
