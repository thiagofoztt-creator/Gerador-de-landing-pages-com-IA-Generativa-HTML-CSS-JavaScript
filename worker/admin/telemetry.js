import { hashBillingRequestId } from "../billing/lifecycle.js";

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export async function recordGeminiUsage(db, {
  userId = null,
  model,
  inputTokens = null,
  outputTokens = null,
  httpStatus
}) {
  if (!db || typeof model !== "string" || !Number.isInteger(httpStatus)) return;
  try {
    await db.prepare(`
      INSERT INTO gemini_usage_events
        (id, user_id, model, input_tokens, output_tokens, http_status)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      userId,
      model.slice(0, 100),
      tokenCount(inputTokens),
      tokenCount(outputTokens),
      httpStatus
    ).run();
  } catch (error) {
    console.error("Falha ao registrar métricas de uso da IA:", error?.name || "erro");
  }
}

export async function recordWebhookDelivery(db, request, status) {
  if (!db) return;
  try {
    const url = new URL(request.url);
    const requestId = request.headers.get("x-request-id") || "missing";
    const dataId = url.searchParams.get("data.id") || "";
    const topic = url.searchParams.get("type") || url.searchParams.get("topic") || "unknown";
    const allowedTopic = ["payment", "topic_chargebacks_wh"].includes(topic) ? topic : "unknown";
    const outcome = status >= 400 ? "failed" : allowedTopic === "unknown" ? "ignored" : "processed";
    await db.prepare(`
      INSERT INTO admin_webhook_events
        (id, request_id_hash, data_id_hash, topic, outcome, http_status)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      await hashBillingRequestId(requestId),
      dataId ? await hashBillingRequestId(dataId) : null,
      allowedTopic,
      outcome,
      status
    ).run();
  } catch (error) {
    console.error("Falha ao registrar resultado do webhook:", error?.name || "erro");
  }
}
