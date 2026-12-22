import { afterEach, describe, expect, it, vi } from "vitest";
import {
  consultarPlanoD1,
  listarPlanos,
  PLANOS
} from "../worker/billing/plans.js";

function database({ rows = [], row = null, allError, firstError } = {}) {
  const statement = {
    bind: vi.fn(() => statement),
    all: vi.fn(async () => {
      if (allError) throw allError;
      return { results: rows };
    }),
    first: vi.fn(async () => {
      if (firstError) throw firstError;
      return row;
    })
  };
  return { prepare: vi.fn(() => statement), statement };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("catálogo de planos D1", () => {
  it("preserva o catálogo oficial em banco ausente ou ainda não migrado", async () => {
    expect(await listarPlanos()).toEqual(PLANOS);
    expect(await listarPlanos({})).toEqual(PLANOS);
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await listarPlanos(database({
      allError: new Error("D1_ERROR: no such table: main.billing_plans")
    }))).toEqual(PLANOS);
    expect(await consultarPlanoD1(null, "profissional")).toEqual(PLANOS[1]);
    expect(await consultarPlanoD1(database({
      firstError: new Error("no such table: billing_plans")
    }), "agencia")).toEqual(PLANOS[2]);
    expect(logger).toHaveBeenCalledTimes(2);
  });

  it("propaga falhas de D1 que não sejam ausência da migration", async () => {
    const queryError = new Error("database is locked");
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(listarPlanos(database({ allError: queryError }))).rejects.toBe(queryError);
    await expect(consultarPlanoD1(database({ firstError: queryError }), "inicial"))
      .rejects.toBe(queryError);
    expect(logger).not.toHaveBeenCalled();
  });

  it("normaliza os dados ativos e mantém preços, créditos e validade esperados", async () => {
    const rows = [
      { plan_id: "inicial", name: "Inicial", price_cents: 3000, credits: 10, credit_validity_days: 30 },
      { plan_id: "profissional", name: "Profissional", price_cents: 6000, credits: 40, credit_validity_days: 30 },
      { plan_id: "agencia", name: "Agência", price_cents: 16000, credits: 100, credit_validity_days: 30 }
    ];
    const db = database({ rows });
    const plans = await listarPlanos(db);

    expect(plans).toEqual([
      { id: "inicial", name: "Inicial", priceCents: 3000, credits: 10, creditValidityDays: 30, billingType: "one_time" },
      { id: "profissional", name: "Profissional", priceCents: 6000, credits: 40, creditValidityDays: 30, billingType: "one_time" },
      { id: "agencia", name: "Agência", priceCents: 16000, credits: 100, creditValidityDays: 30, billingType: "one_time" }
    ]);
    expect(db.statement.all).toHaveBeenCalledOnce();
    expect(db.prepare.mock.calls[0][0]).toContain("WHERE active = 1");
  });

  it("retorna somente planos válidos e habilitados por ID sem aceitar entradas não textuais", async () => {
    const db = database({
      row: {
        plan_id: "inicial",
        name: "Inicial",
        price_cents: "3000",
        credits: "10",
        credit_validity_days: "30"
      }
    });

    expect(await consultarPlanoD1(db, "inicial")).toEqual(PLANOS[0]);
    expect(db.statement.bind).toHaveBeenCalledWith("inicial");
    expect(db.prepare.mock.calls[0][0]).toContain("active = 1");
    db.statement.first.mockResolvedValue(null);
    expect(await consultarPlanoD1(db, "desativado")).toBeNull();
    expect(await consultarPlanoD1(db, null)).toBeNull();
    expect(db.prepare).toHaveBeenCalledTimes(2);
  });
});
