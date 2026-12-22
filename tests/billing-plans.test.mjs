import test from "node:test";
import assert from "node:assert/strict";
import { PLANOS, consultarPlano } from "../worker/billing/plans.js";

test("catalogo de pacotes avulsos define preco, creditos e validade", () => {
  assert.deepEqual(
    PLANOS.map(({ id, priceCents, credits, creditValidityDays }) => [
      id, priceCents, credits, creditValidityDays
    ]),
    [
      ["inicial", 3000, 10, 30],
      ["profissional", 6000, 40, 30],
      ["agencia", 16000, 100, 30]
    ]
  );
});

test("planos nao permitem mutacao de precos na memoria", () => {
  assert.equal(Object.isFrozen(PLANOS), true);
  for (const p of PLANOS) assert.equal(Object.isFrozen(p), true);
});

test("identificador desconhecido nao recebe pacote", () => {
  assert.equal(consultarPlano("nao-existe"), null);
  assert.equal(consultarPlano(""), null);
});

test("metadados de pagamento nao sao inferidos do cliente", () => {
  const plano = consultarPlano("profissional");
  assert.deepEqual(
    { id: plano.id, priceCents: plano.priceCents, credits: plano.credits },
    { id: "profissional", priceCents: 6000, credits: 40 }
  );
});
