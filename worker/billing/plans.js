// Pacotes avulsos. Creditos sao liberados somente apos confirmacao do provedor.
export const PLANOS = Object.freeze([
  Object.freeze({ id: "inicial", name: "Inicial", priceCents: 3000, credits: 10, creditValidityDays: 30, billingType: "one_time" }),
  Object.freeze({ id: "profissional", name: "Profissional", priceCents: 6000, credits: 40, creditValidityDays: 30, billingType: "one_time" }),
  Object.freeze({ id: "agencia", name: "Agencia", priceCents: 16000, credits: 100, creditValidityDays: 30, billingType: "one_time" })
]);

export function consultarPlano(id) {
  if (typeof id !== "string") return null;
  return PLANOS.find(plano => plano.id === id) ?? null;
}

function normalizePlan(row) {
  return {
    id: row.plan_id,
    name: row.name,
    priceCents: Number(row.price_cents),
    credits: Number(row.credits),
    creditValidityDays: Number(row.credit_validity_days),
    billingType: "one_time"
  };
}

function isUnmigratedCatalog(error) {
  return /no such table:\s*(?:main\.)?billing_plans/i.test(
    String(error?.message || "")
  );
}

export async function listarPlanos(db) {
  if (!db || typeof db.prepare !== "function") return [...PLANOS];
  try {
    const { results = [] } = await db.prepare(`
      SELECT plan_id, name, price_cents, credits, credit_validity_days
      FROM billing_plans
      WHERE active = 1
      ORDER BY CASE plan_id
        WHEN 'inicial' THEN 1 WHEN 'profissional' THEN 2 WHEN 'agencia' THEN 3 ELSE 4
      END, name
    `).all();
    return results.map(normalizePlan);
  } catch (error) {
    if (!isUnmigratedCatalog(error)) throw error;
    console.error("Catálogo D1 ainda não migrado; usando catálogo comercial local.");
    return [...PLANOS];
  }
}

export async function consultarPlanoD1(db, id) {
  if (typeof id !== "string") return null;
  if (!db || typeof db.prepare !== "function") return consultarPlano(id);
  try {
    const row = await db.prepare(`
      SELECT plan_id, name, price_cents, credits, credit_validity_days
      FROM billing_plans WHERE plan_id = ? AND active = 1 LIMIT 1
    `).bind(id).first();
    return row ? normalizePlan(row) : null;
  } catch (error) {
    if (!isUnmigratedCatalog(error)) throw error;
    console.error("Catálogo D1 ainda não migrado; usando catálogo comercial local.");
    return consultarPlano(id);
  }
}
