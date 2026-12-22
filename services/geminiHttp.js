const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models/';
const TRANSIENT_HTTP_STATUSES = new Set([500, 502, 503, 504]);
const CONNECTION_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'
]);

function transientConnectionError(error) {
  return error?.name === 'TimeoutError' || error?.name === 'AbortError' ||
    CONNECTION_CODES.has(error?.cause?.code || error?.code) ||
    /fetch failed|network (?:error|connection)|connection (?:lost|reset|closed)/i.test(error?.message || '');
}

function wait(ms, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Faz no máximo uma tentativa principal e uma tentativa em modelo alternativo.
 * Não lê a resposta: validação de JSON/HTML e diagnósticos ficam com o chamador.
 * generationConfig pode ser um objeto ou uma função síncrona do nome do modelo.
 */
export async function generateGeminiContent({
  apiKey,
  model,
  fallbackModel = 'gemini-3.5-flash-lite',
  contents,
  generationConfig,
  fetchImpl = globalThis.fetch,
  sleep = wait,
  totalTimeoutMs = 90_000,
  attemptTimeoutMs = 45_000,
  backoffMs = 750
}) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new TypeError('Chave Gemini não configurada.');
  const validModel = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
  if (!validModel(model) || (fallbackModel && !validModel(fallbackModel))) throw new TypeError('Modelo Gemini inválido.');
  if (!Number.isSafeInteger(totalTimeoutMs) || totalTimeoutMs <= 0 ||
      !Number.isSafeInteger(attemptTimeoutMs) || attemptTimeoutMs <= 0 ||
      !Number.isSafeInteger(backoffMs) || backoffMs < 0) {
    throw new TypeError('Limites de tempo Gemini inválidos.');
  }

  const models = [model];
  if (fallbackModel && fallbackModel !== model) models.push(fallbackModel);
  const started = Date.now();
  const overallSignal = AbortSignal.timeout(totalTimeoutMs);

  for (let index = 0; index < models.length; index++) {
    const selectedModel = models[index];
    const config = typeof generationConfig === 'function' ? generationConfig(selectedModel) : generationConfig;
    const body = JSON.stringify({ contents, generationConfig: config });
    const remaining = totalTimeoutMs - (Date.now() - started);
    if (overallSignal.aborted) throw overallSignal.reason;
    if (remaining <= 0) throw new DOMException('Tempo limite da geração atingido.', 'TimeoutError');
    const signal = AbortSignal.any([
      overallSignal,
      AbortSignal.timeout(Math.min(attemptTimeoutMs, remaining))
    ]);
    let response;
    try {
      response = await fetchImpl(`${GEMINI_MODELS_URL}${selectedModel}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey.trim() },
        body,
        signal
      });
    } catch (error) {
      if (index === models.length - 1 || overallSignal.aborted || !transientConnectionError(error)) throw error;
      await sleep(backoffMs, overallSignal);
      continue;
    }

    if (index === models.length - 1 || !TRANSIENT_HTTP_STATUSES.has(response.status) || overallSignal.aborted) {
      return { response, modelUsed: selectedModel, usedFallback: index > 0 };
    }
    // Descarta o corpo da tentativa falha sem analisar ou registrar dados externos.
    try { await response.body?.cancel(); } catch { /* O erro HTTP já foi identificado. */ }
    await sleep(backoffMs, overallSignal);
  }
}
