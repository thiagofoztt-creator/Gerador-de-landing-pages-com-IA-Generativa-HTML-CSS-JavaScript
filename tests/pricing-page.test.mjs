import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PLANOS } from "../worker/billing/plans.js";

const pricing = readFileSync(new URL("../public/planos/index.html", import.meta.url), "utf8");
const homepage = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

test("reserva campos para renderizar os tres planos a partir do catalogo do servidor", () => {
  for (const plan of PLANOS) {
    const pretty = (plan.priceCents / 100).toFixed(2).replace(".", ",");
    assert.match(pricing, new RegExp(`id="plano-${plan.id}"`));
    assert.match(pricing, new RegExp(`id="plan-${plan.id}-price"`));
    assert.match(pricing, new RegExp(`id="plan-${plan.id}-credits"`));
    assert.doesNotMatch(pricing, new RegExp(pretty.replace(",", "\\,")));
  }
});

test("explica compra unica, prazo de creditos e checkout protegido", () => {
  assert.match(pricing, /compra única/i);
  assert.match(pricing, /30 dias/i);
  assert.match(pricing, /data-plan-id="inicial"/);
  assert.match(pricing, /data-plan-id="profissional"/);
  assert.match(pricing, /data-plan-id="agencia"/);
  assert.match(pricing, /<script src="\/js\/plans\.js"><\/script>/);
});

test("site principal aponta para planos e nenhum link possui rastreamento chatgpt", () => {
  assert.match(homepage, /href="\/planos\/"/);
  assert.doesNotMatch(pricing + homepage, /utm_source=chatgpt\.com/i);
});

test("pagina nao e indexada antes da integracao comercial", () => {
  assert.match(pricing, /name="robots" content="noindex, follow"/);
});
